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

BLOCKS = {
    "project1": "бднс зачет zachеt zachet матьпомощь матпомощь профорги профоргиблок",
    "project2": "фото фотоблок декораторы дизайн техники склад видео видеолаба сценаристы закупки p2b блокит ит it блокit itблок итблок креативнаягруппа кг",
    "support": "инстаграм instagram инфоблок инстаграмблок",
}
PROJECTS = {"project1", "project2"}
GROUPS = PROJECTS | {"support", "reps"}
PARENTS = {
    "деньматематика": "День математика",
    "посвят": "Посвят",
    "посвящение": "Посвят",
    "деньфакультета": "День факультета",
    "деньфаку": "День факультета",
}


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
    for b in s.query(BlockORM).order_by(BlockORM.name):
        meta = meta_for(s, b.name, persist=False)
        if meta.archived_at:
            continue
        name = normalized(b.name)
        for kind, names in BLOCKS.items():
            if name not in names.split():
                continue
            yield dict(
                key=kind + ":" + meta.block_id,
                scope=meta.block_id,
                kind=kind,
                section="Блоки",
                name=b.name,
                title="Спонсоры" if name == "p2b" else b.name,
            )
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
        parent = next((v for k, v in PARENTS.items() if k in normalized(e.title)), None)
        if not parent:
            continue
        yield dict(
            key="main:" + e.event_id,
            scope=e.event_id,
            kind="main",
            section=e.title,
            name=e.title,
            title=e.title,
            parent=parent,
            day=day(e.starts_at),
        )
        for child in (
            s.query(SubeventORM)
            .filter_by(event_id=e.event_id)
            .order_by(SubeventORM.title)
        ):
            meta = s.get(EventWorkspaceMetaORM, ("subevent", child.subevent_id))
            yield dict(
                key="sub:" + child.subevent_id,
                scope=child.subevent_id,
                kind="sub",
                section=e.title,
                name=child.title,
                title=child.title,
                parent=parent,
                day=day(meta.starts_at if meta else None),
            )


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
    heads = [p for p in ranked if p["tier"] < 2]
    if kind == "sub":
        heads = [p for p in ranked if p["tier"] < 2 or p["score"] > 0][:3]
    slots = limit(len(people))
    for p in ranked:
        p["role"] = 0 if p in heads else 2
    if kind in PROJECTS | {"sub"}:
        for p in sorted(people, key=order):
            if p["role"] != 0 and slots and p["score"] > 0:
                p["role"] = 1
                slots -= 1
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
    if k == "project1":
        meta = dict(annual=None, term=None)
    if k == "project2":
        meta = dict(event="", start="", end="")
    if k not in GROUPS:
        meta = {}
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
