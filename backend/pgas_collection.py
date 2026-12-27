"""Create independent test rosters from one season's existing KKR projections."""

import re
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy.orm import joinedload
import block_kkr, event_kkr
from database import BlockORM, EventORM, SubeventORM, UserORM
from domain_models import MembershipORM
from event_workspace_models import EventWorkspaceMetaORM
from leadership_bonuses import role_holders
from membership import meta_for
from service_account import visible

INSTAGRAM_BLOCKS = ("инстаграм", "instagram", "инстаграмблок")
BLOCKS = {
    "project1": "бднс зачет zachеt zachet матьпомощь матпомощь профорги профоргиблок".split(),
    "project2": "фото фотоблок декораторы дизайн техники склад видео видеолаба сценаристы закупки спонсоры p2b блокит ит it блокit itблок итблок креативнаягруппа кг".split(),
    "support": (*INSTAGRAM_BLOCKS, "инфоблок"),
}
BLOCK_DOCUMENT_TITLES = {
    **dict.fromkeys(INSTAGRAM_BLOCKS, "Ведения социальных сетей"),
    "видеолаба": "Видео",
    "матпомощь": "Материальная помощь",
    "кг": "Креативная группа",
    "it": "ИТ",
    "p2b": "Спонсоры",
}
PROJECTS = {"project1", "project2"}
GROUPS = PROJECTS | {"support", "reps"}


def check(condition, message="Действие недоступно", status=422):
    if not condition:
        raise HTTPException(status, message)


def normalized(t):
    return re.sub(r"[\W_]+", "", t.casefold().replace("ё", "е"))


def day(value):
    if not value:
        return ""
    dt = datetime.fromisoformat(value)
    return (
        (dt.astimezone(ZoneInfo("Europe/Moscow")) if dt.tzinfo else dt)
        .date()
        .isoformat()
    )


def choices(s, season):
    event_blocks = []
    for b in s.query(BlockORM).order_by(BlockORM.name):
        meta = meta_for(s, b.name, persist=False)
        if meta.archived_at:
            continue
        name = normalized(b.name)
        for kind, names in BLOCKS.items():
            if name not in names:
                continue
            option = dict(
                key=kind + ":" + meta.block_id,
                scope=meta.block_id,
                kind=kind,
                section="Блоки",
                name=b.name,
                title=BLOCK_DOCUMENT_TITLES.get(name, b.name),
            )
            if kind == "project2":
                event_blocks.append(option)
            else:
                yield option
            if name.startswith("профорги"):
                yield dict(
                    key="reps:" + meta.block_id,
                    scope=meta.block_id,
                    kind="reps",
                    section="Блоки",
                    name=b.name,
                    title="Профорги групп",
                )
    for e in (
        s.query(EventORM).filter_by(season_id=season.season_id).order_by(EventORM.title)
    ):
        children = (
            s.query(SubeventORM).filter_by(event_id=e.event_id)
            .order_by(SubeventORM.title, SubeventORM.subevent_id).all()
        )
        common = dict(event_id=e.event_id, section=e.title)
        dates = dict(start=day(e.starts_at), end=day(e.ends_at or e.starts_at))
        for kind in ("combined", "main"):
            yield dict(
                **common, key=kind + ":" + e.event_id, scope=e.event_id,
                kind=kind, name=e.title, title=e.title, day=dates["start"],
                **(dict(**dates, subevents=[child.title for child in children])
                   if kind == "combined" else {}),
            )
        for block in event_blocks:
            yield dict(block, **common, **dates, key=block["key"] + ":" + e.event_id)
        for child in children:
            meta = s.get(EventWorkspaceMetaORM, ("subevent", child.subevent_id))
            yield dict(
                **common, key="sub:" + child.subevent_id, scope=child.subevent_id,
                kind="sub", name=child.title, title=child.title,
                day=day(meta.starts_at if meta else None),
            )


def check_formats(options, selected):
    packages = {}
    for option in options:
        if option.get("event_id"):
            packages.setdefault(option["event_id"], []).append(option)
    for package in packages.values():
        keys = {o["key"] for o in package}
        single = {o["key"] for o in package if o["kind"] == "combined"}
        check(keys & selected in (set(), single, keys - single),
              "Выберите один документ или полный комплект мероприятия", 409)


def directory(s):
    people = (
        s.query(UserORM)
        .options(joinedload(UserORM.contact))
        .filter_by(account_state="active", banned=False)
        .filter(visible())
    )

    def ref(u):
        c = u.contact
        name = " ".join(filter(None, [c.surname, c.name, c.patronymic])) if c else ""
        return dict(
            uid=u.user_id,
            name=name or f"Участник №{u.user_id}",
            group=u.group_number or "",
        )

    return {u.user_id: ref(u) for u in people}


def order(p):
    return (p["role"], -(p["score"] or 0), p["name"].casefold(), p["id"])


def limit(n):
    return (2 * n + 4) // 5


def rank(people, kind):
    ranked = sorted(
        people,
        key=lambda p: (p["tier"], -(p["score"] or 0), p["name"].casefold(), p["id"]),
    )
    # Reserve the required heads before filling the organizer quota by score.
    for i, p in enumerate(ranked):
        head = i < 3 if kind == "sub" else p["tier"] < 2
        if kind == "combined":
            head = head and i < 3
        p["role"] = 0 if head else 2
    if kind in PROJECTS | {"sub", "combined"}:
        candidates = sorted((p for p in people if p["role"] != 0), key=order)
        for p in candidates[: limit(len(people))]:
            p["role"] = 1
    for p in people:
        p["initial"] = p["role"]
        del p["tier"]
    return sorted(people, key=order)


def snapshot(s, option, season, root, users):
    k = option["kind"]
    scope = option["scope"]
    team = {}
    scores = {}
    if k in GROUPS:
        block = s.get(BlockORM, option["name"])
        holders = role_holders(
            s, "block", [block.name, scope], ["master", "deputy_master"]
        )
        for bid in (block.name, scope):
            for uid in holders[bid, "deputy_master"]:
                team[uid] = (1, "Зам. мастера")
        for bid in (block.name, scope):
            for uid in holders[bid, "master"]:
                team[uid] = (0, "Мастер блока")
        if block.master_user_id:
            team[block.master_user_id] = (0, "Мастер блока")
        if k == "reps":
            team = {u: t for u, t in team.items() if t[0] == 0}
            check(any(u in users for u in team), "Сначала назначьте мастера профоргов")
        else:
            for row in s.query(MembershipORM).filter_by(block_id=scope, left_at=None):
                if row.category in ("member", "junior"):
                    team.setdefault(row.user_id, (2, "Участник блока"))
            for row in block_kkr.summary(scope, season.season_id, root)["people"]:
                uid = row["user"].user_id
                scores[uid] = row["total_score"]
                if row["volunteer_score"] > 0:
                    team.setdefault(uid, (2, "Волонтёр с ККР"))
    elif k == "combined":
        # The event projection already consolidates all child scopes by participant.
        for row in event_kkr.summary("event", scope, root)["people"]:
            uid = row["user"].user_id
            scores[uid] = row["total_score"]
            if "event_leader" in row["roles"]:
                team[uid] = (0, "Главорг мероприятия")
            else:
                team[uid] = (2, "Участник мероприятия")
    elif k == "main":
        for uid in role_holders(s, "event", [scope], ["event_leader"])[
            scope, "event_leader"
        ]:
            team[uid] = (0, "Главорг мероприятия")
    else:
        for row in event_kkr.summary("subevent", scope, root)["people"]:
            uid = row["user"].user_id
            r = row["roles"]
            scores[uid] = row["total_score"]
            if "subevent_leader" in r:
                team[uid] = (0, "Ответственный")
            elif "subevent_deputy" in r:
                team[uid] = (1, "Зам. ответственного")
            elif "organizer" in r:
                team[uid] = (2, "Организатор в команде")
            elif (row["volunteer_score"] or 0) > 0:
                team[uid] = (2, "Волонтёр с ККР")
    people = [
        dict(
            **users[u],
            id=str(u),
            tier=t,
            source=label,
            score=scores.get(u, 0) if k not in ("reps", "main") else None,
            days=1,
        )
        for u, (t, label) in team.items()
        if u in users
    ]
    start = day(season.starts_at)
    year = int(start[:4]) if start else datetime.now().year
    autumn = season.type in ("summer_autumn", "autumn_winter")
    meta = dict(
        semester="autumn" if autumn else "spring",
        year=year if autumn else year - 1,
        team="",
    )
    if k == "support" and normalized(option["name"]) in INSTAGRAM_BLOCKS:
        meta.update(team="pk.cmc.msu", posts=40)
    if k == "project1":
        meta = dict(annual=None, term=None)
    if k == "project2":
        meta = dict(event=option["section"], start=option["start"], end=option["end"])
    if k not in GROUPS:
        meta = {}
    if k == "combined":
        meta = dict(start=option["start"], end=option["end"])
    return dict(
        **option,
        season=season.title,
        people=rank(people, k),
        meta=meta,
        attendance=None,
        status="review",
        history=[],
        removed=[],
        file=None,
    )
