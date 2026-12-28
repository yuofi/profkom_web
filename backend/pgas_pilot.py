"""PGAS collection, team review and signed documents. Legacy pilot URLs are kept for compatibility."""

import json
from datetime import date, datetime, timedelta, timezone
from io import BytesIO
from typing import Literal, Annotated
from uuid import uuid4
from urllib.parse import quote, unquote

from fastapi import Header, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import desc
from auth import get_current_user
from database import db, SeasonORM, UserORM, NotificationORM, BlockORM
from domain_models import BlockMetaORM
from domain_seed import meta_for
from leadership_bonuses import role_holders
from models import User
import service_account
from pgas_pilot_models import PilotDocument, PilotSettings, PilotFile
from pgas_collection import (
    GROUPS,
    PROJECTS,
    check,
    choices,
    check_formats,
    directory,
    snapshot,
    order,
    limit,
)

DEFAULTS = [
    ["Заместитель декана факультета ВМК по учебной работе", "Федотов М. В."],
    ["Председатель студенческой комиссии Профкома факультета ВМК", "Беппиев Г. И."],
]
Text = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=240, pattern=r"^[^\x00-\x1f]+$"
    ),
]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Start(Input):
    # Clients that still display the rehearsal must never send real requests.
    confirm_live: Literal[True]
    season: Text
    keys: list[Text] = Field(min_length=1, max_length=100)


class Signers(Input):
    revision: int
    signers: list[tuple[Text, Text]] = Field(min_length=1, max_length=10)


class Selection(Input):
    documents: dict[str, int] = Field(min_length=1, max_length=100)


class FinishReviews(Selection):
    batch: Text


class Details(Input):
    title: Text = Field(max_length=128)
    day: date | None = None
    attendance: int | None = Field(default=None, ge=1)
    annual: int | None = Field(default=None, ge=0)
    term: int | None = Field(default=None, ge=0)
    posts: int | None = Field(default=None, ge=0)
    event: Text | None = None
    start: date | None = None
    end: date | None = None
    semester: Literal["autumn", "spring"] | None = None
    year: int | None = Field(default=None, ge=1900, le=2199)
    team: str = Field(default="", max_length=128, pattern=r"^[^\x00-\x1f]*$")
    days: dict[str, Annotated[int, Field(ge=1)]] = {}


class SocialHeader(Input):
    team: Text = Field(max_length=128)
    posts: int = Field(ge=0, strict=True)


class Action(Input):
    revision: int
    documents: dict[str, Annotated[int, Field(strict=True, ge=1)]] | None = Field(
        default=None, max_length=100
    )
    action: Literal[
        "role",
        "add",
        "guest",
        "rep",
        "remove",
        "restore",
        "details",
        "social",
        "approve",
        "sign",
        "return",
        "review",
        "publish",
        "unpublish",
        "discard",
    ]
    person: str | None = None
    uid: int | None = None
    role: Literal[0, 1, 2] | None = None
    name: Text | None = None
    group: Text | None = None
    course: Literal[1, 2, 3] | None = None
    details: Details | None = None
    social: SocialHeader | None = None


def actor(cur: User = Depends(get_current_user)):
    check(cur.is_service or cur.pgas_admin, "Нет доступа к управлению сбором", 403)
    return cur


def score_reader(s):
    """Only for the internal KKR projections, never the recipient of a review."""
    root = (
        s.query(UserORM)
        .filter_by(is_service=True, account_state="active", banned=False)
        .one_or_none()
    )
    check(
        root and service_account.enabled() and root.hashed_password,
        "Сервис чтения ККР недоступен",
        409,
    )
    return root.user_id


def config(s):
    row = s.get(PilotSettings, 1)
    return (
        dict(revision=row.revision, signers=json.loads(row.signers))
        if row
        else dict(revision=0, signers=DEFAULTS)
    )


def manager(user):
    return user.is_service or user.pgas_admin


def team_role(kind):
    if kind in GROUPS:
        return "мастер блока"
    return "главорг мероприятия" if kind == "combined" else "ответственный за подмероприятие"


def reviewers(s, d):
    """Resolve current leaders by team identity, independent of the editable roster."""
    if not d.get("live") or d["kind"] == "main":
        return set()
    scope = d["scope"]
    if d["kind"] in GROUPS:
        meta = s.get(BlockMetaORM, scope)
        block = s.get(BlockORM, meta.legacy_name if meta else d["name"])
        if not block:
            return set()
        meta = meta or meta_for(s, block.name, persist=False)
        if meta.archived_at or meta.block_id != scope:
            return set()
        ids = {block.master_user_id}
    else:
        area, role = (("event", "event_leader") if d["kind"] == "combined"
                      else ("subevent", "subevent_leader"))
        ids = role_holders(s, area, [scope], [role])[scope, role]
    return {uid for uid, in s.query(UserORM.user_id).filter(
        UserORM.user_id.in_(ids), UserORM.account_state == "active",
        UserORM.banned.is_(False), UserORM.is_service.is_(False)
    )}


def can_review(s, d, uid):
    return active(d) and uid in reviewers(s, d)


def social_review(d):
    return d["status"] == "review" and d["kind"] == "support" and "posts" in d["meta"]


def published_for(d, uid):
    return (d.get("live") and d["status"] == "published" and d["file"]
            and any(p.get("uid") == uid for p in d["people"]))


def log(d, cur, text):
    d["history"].append(
        dict(
            at=datetime.now(timezone.utc).isoformat(),
            actor=("root" if cur.is_service else "Администратор ПГАС" if cur.pgas_admin
                   else team_role(d["kind"]).capitalize()),
            uid=cur.user_id,
            text=text,
        )
    )


def notice(s, doc, d, review=True):
    if review:
        recipients = reviewers(s, d)
        check(recipients, f'Не назначен {team_role(d["kind"])} · {d["title"]}', 409)
    else:
        owner = s.get(UserORM, doc.owner)
        if not owner or not manager(owner) or owner.banned or owner.account_state != "active":
            return
        recipients = {doc.owner}
    title = ("Проверьте список" if review else "Список согласован") + " · " + d["title"]
    if d["kind"] in ("project2", "sub"):
        title += " · " + d["section"]
    for uid in sorted(recipients):
        s.add(NotificationORM(
            notification_id=str(uuid4()), user_id=uid,
            kind="pgas_pilot." + ("review" if review else "approved"),
            event_key=f'pilot:{doc.id}:{len(d["history"])}:{uid}',
            created_at=datetime.now(timezone.utc).isoformat(),
            payload_json=json.dumps(dict(title="ПГАС · " + title, pilot_id=doc.id)),
        ))


def read(s, document_id, revision=None):
    doc = s.get(PilotDocument, document_id)
    check(doc, "Документ не найден", 404)
    check(
        revision is None or revision == doc.revision,
        "Документ изменился. Обновите страницу.",
        409,
    )
    data = json.loads(doc.data)
    check(data.get("live"), "Документ не найден", 404)
    return doc, data


def save(s, doc, d):
    d["people"].sort(key=order)
    doc.data = json.dumps(d, ensure_ascii=False)
    s.flush()
    s.commit()
    return dict(id=doc.id, revision=doc.revision)


def active(d):
    return d.get("status") in ("review", "approved")


def validate(d):
    people = d["people"]
    k = d["kind"]
    check(people, "Добавьте участника")
    if k == "reps":
        check(len(people) > 1, "Добавьте профоргов групп")
    if k in ("main", "combined"):
        check(sum(p["role"] == 0 for p in people) <= 3, "Можно выбрать до трёх главоргов")
    if k == "sub":
        check(
            sum(p["role"] == 0 for p in people) == min(3, len(people)),
            "Проверьте число главоргов",
        )
    if k in PROJECTS | {"sub", "combined"}:
        check(
            sum(p["role"] == 1 for p in people) <= limit(len(people)),
            "Превышен лимит организаторов",
        )


def set_details(d, f):
    check(f, "Заполните реквизиты")
    k = d["kind"]
    if k not in GROUPS and k != "combined":
        check(f.day and f.attendance, "Укажите дату и число участников")
        d.update(day=f.day.isoformat(), attendance=f.attendance)
    else:
        values = f.model_dump(mode="json")
        meta = {key: values[key] for key in d["meta"]}
        check(None not in meta.values(), "Заполните реквизиты")
        if "posts" in meta:
            meta["team"] = meta["team"].strip()
            check(meta["team"], "Укажите название группы")
        if k == "combined":
            check(f.attendance, "Укажите число участников")
            d.update(day=meta["start"], attendance=f.attendance)
        if k in ("project2", "combined"):
            duration = (f.end - f.start).days + 1
            check(duration >= 1, "Проверьте период подготовки")
            for p in d["people"]:
                p["days"] = f.days.get(p["id"], p["days"])
                check(p["days"] <= duration, "Дни участия превышают период подготовки")
        d["meta"] = meta
    d["title"] = f.title


def spec(d):
    validate(d)
    if d["kind"] not in GROUPS:
        check(d.get("day") and d["attendance"], "Заполните дату и число участников")
    check(
        None not in d["meta"].values()
        and (d["kind"] not in ("project2", "combined") or all(d["meta"].values())),
        "Заполните реквизиты документа",
    )
    return d


def roster_identity(person):
    return tuple(" ".join(person[field].split()).casefold() for field in ("name", "group"))


def roster(d, a, cur, s):
    k = d["kind"]
    rows = d["people"]
    if k == "reps":
        check(d["status"] == "review" and cur.user_id in reviewers(s, d), status=403)
    pool = d["removed"] if a.action == "restore" else rows
    p = next((x for x in pool if x["id"] == a.person), None)
    if a.action in ("add", "guest"):
        check(k != "reps", status=403)
        guest = a.action == "guest"
        existing = rows + d["removed"]
        if guest:
            check(a.uid is None and a.name and a.group, "Укажите ФИО и группу")
            check(len(a.name.split()) >= 2, "Укажите фамилию и имя")
            ref = dict(name=" ".join(a.name.split()), group=" ".join(a.group.split()))
            if a.person is not None:
                check(p and p.get("uid") is None, "Нельзя менять данные аккаунта", 403)
        else:
            check(a.uid is not None and a.person is None, "Выберите участника")
            ref = directory(s).get(a.uid)
            check(
                ref and not any(x.get("uid") == a.uid for x in existing),
                "Участник уже в списке, удалён или недоступен",
            )
        for other in existing:
            if other is p or (not guest and other.get("uid") is not None):
                continue
            check(roster_identity(other) != roster_identity(ref),
                  "Участник уже есть в списке или среди убранных из документа")
        if guest and p:
            text = f"Исправлены данные · {p['name']}, гр. {p['group']} → {ref['name']}, гр. {ref['group']}"
            p.update(ref)
            return text
        rows.append(
            dict(
                **ref,
                id=uuid4().hex if guest else str(a.uid),
                score=None,
                days=1,
                role=0 if k == "main" else 2,
                initial=None,
                source="Без аккаунта" if guest else "Добавлен вручную",
            )
        )
        if guest:
            return f"Добавлен участник без аккаунта · {ref['name']}, гр. {ref['group']}"
        return "Добавлен участник · " + ref["name"]
    if a.action == "rep":
        check(
            k == "reps" and a.name and a.course and a.group,
            "Укажите ФИО, курс и группу",
        )
        check(
            not any(
                x is not p
                and x["name"].casefold() == a.name.casefold()
                and x["group"] == a.group
                for x in rows
            ),
            "Профорг уже добавлен",
        )
        if not a.person:
            p = dict(
                id=uuid4().hex,
                role=2,
                initial=None,
                score=None,
                source="Профорг группы",
            )
            rows.append(p)
        check(p and not p.get("uid"), status=403)
        p.update(name=a.name, course=a.course, group=a.group)
        return f"Профорг · {a.name}, {a.course} курс, группа {a.group}"
    check(p and (k != "reps" or p.get("course")), "Участник недоступен")
    if a.action == "role":
        check(k in PROJECTS | {"sub", "combined"} and a.role is not None)
        labels = [
            "Руководитель" if k in PROJECTS else "Главорг",
            "Организатор",
            "Волонтёр",
        ]
        text = f"{p['name']} · {labels[p['role']]} → {labels[a.role]}"
        p["role"] = a.role
        return text
    if a.action == "restore":
        pool.remove(p)
        rows.append(p)
        return "Возвращён участник · " + p["name"]
    check(a.action == "remove")
    rows.remove(p)
    d["removed"].append(p)
    text = "Исключён из документа · " + p["name"]
    if k in PROJECTS | {"sub", "combined"}:
        for x in sorted([x for x in rows if x["role"] == 1], key=order)[
            limit(len(rows)) :
        ]:
            x["role"] = 2
            text += " · В волонтёры по лимиту — " + x["name"]
    return text


def change(s, cur, doc, d, a):
    k = d["kind"]
    status = d["status"]
    if a.action == "approve":
        check(status == "review", status=409)
        if k != "main":
            check(cur.user_id in reviewers(s, d), "Нет права согласования", 403)
        else:
            actor(cur)
        validate(d)
        d["status"] = "approved"
        log(
            d,
            cur,
            "Утверждено · "
            + (
                "администратор ПГАС"
                if k == "main"
                else team_role(k)
            ),
        )
        if k != "main":
            notice(s, doc, d, False)
        return
    if a.action == "sign":
        check(status == "approved", status=409)
        spec(d)
        d["status"] = "signing"
        text = "Передано на подписание"
    elif a.action in ("return", "unpublish"):
        unpublish = a.action == "unpublish"
        check(status == ("published" if unpublish else "signing"), status=409)
        if d["file"]:
            s.delete(s.get(PilotFile, doc.id))
            d["file"] = None
        d["status"] = "signing" if unpublish else "approved"
        text = (
            "Снято с публикации · Возвращено на подписание"
            if unpublish
            else "Возвращено в сбор"
        )
    elif a.action == "review":
        check(status == "approved" and k != "main", status=409)
        d["status"] = "review"
        text = "Повторная проверка · " + team_role(k)
        d["due"] = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
        notice(s, doc, d)
    elif a.action == "publish":
        check(
            status == "signing" and d["file"],
            "Сначала загрузите подписанный документ",
            409,
        )
        d["status"] = "published"
        text = "Подписанный документ опубликован"
    elif a.action == "social":
        check(social_review(d) and cur.user_id in reviewers(s, d), status=403)
        check(a.social, "Укажите группу и количество постов")
        d["meta"].update(team=a.social.team, posts=a.social.posts)
        text = f"Группа «{a.social.team}» · опубликовано постов — {a.social.posts}"
    elif a.action == "details":
        check(active(d), status=409)
        set_details(d, a.details)
        text = "Изменены реквизиты · " + d["title"]
    else:
        check(active(d), status=409)
        text = roster(d, a, cur, s)
    log(d, cur, text)


def download(data, name, mime="application/octet-stream"):
    return Response(
        content=data,
        media_type=mime,
        headers={
            "Content-Disposition": "attachment; filename*=UTF-8''"
            + quote(name, safe=""),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
        },
    )


def register_routes(router):
    @router.get("/pgas-pilot")
    def registry(season: str | None = None, cur: User = Depends(actor)):
        with db._session() as s:
            seasons = (
                s.query(SeasonORM)
                .order_by(desc(SeasonORM.is_current), desc(SeasonORM.sequence_number))
                .all()
            )
            chosen = next(
                (x for x in seasons if not season or x.season_id == season), None
            )
            docs = []
            for doc in s.query(PilotDocument):
                d = json.loads(doc.data)
                if not d.get("live"):
                    continue
                docs.append(
                    dict(
                        id=doc.id,
                        revision=doc.revision,
                        batch=doc.batch,
                        count=len(d["people"]),
                        changes=len(d["removed"])
                        + sum(p["initial"] != p["role"] for p in d["people"]),
                        **{
                            key: d[key]
                            for key in (
                                "key",
                                "kind",
                                "name",
                                "section",
                                "title",
                                "status",
                                "season",
                                "started",
                                "due",
                                "file",
                            )
                        },
                    )
                )
            return dict(
                documents=sorted(docs, key=lambda d: d["started"], reverse=True),
                settings=config(s),
                seasons=[dict(id=x.season_id, title=x.title) for x in seasons],
                options=list(choices(s, chosen)) if chosen else [],
            )

    @router.post("/pgas-pilot")
    def start(body: Start, cur: User = Depends(actor)):
        with db._session() as s:
            season = s.get(SeasonORM, body.season)
            check(season, "Выберите сезон")
            available = {o["key"]: o for o in choices(s, season)}
            check(
                len(set(body.keys)) == len(body.keys)
                and set(body.keys) <= available.keys(),
                "Состав сбора изменился",
                409,
            )
            check_formats(available.values(), set(body.keys))
            root = (
                score_reader(s)
                if any(available[key]["kind"] != "main" for key in body.keys)
                else None
            )
            users = directory(s)
            batch = uuid4().hex
            now = datetime.now(timezone.utc)
            for key in body.keys:
                d = snapshot(s, available[key], season, root, users)
                d.update(
                    live=True,
                    started=now.isoformat(),
                    due=(
                        (now + timedelta(days=2)).isoformat()
                        if d["kind"] != "main"
                        else None
                    ),
                    signers=config(s)["signers"],
                )
                doc = PilotDocument(id=uuid4().hex, batch=batch, owner=cur.user_id)
                log(
                    d,
                    cur,
                    (
                        "Список главоргов · проверка администратором"
                        if d["kind"] == "main"
                        else "Отправлено на проверку · " + team_role(d["kind"])
                    ),
                )
                doc.data = json.dumps(d, ensure_ascii=False)
                s.add(doc)
                if d["kind"] != "main":
                    notice(s, doc, d)
            s.commit()
            return dict(batch=batch)

    @router.post("/pgas-pilot/finish-reviews")
    def finish_reviews(body: FinishReviews, cur: User = Depends(actor)):
        with db._session() as s:
            pending = []
            for doc in s.query(PilotDocument).filter_by(batch=body.batch):
                d = json.loads(doc.data)
                if d.get("live") and d.get("status") == "review" and d["kind"] != "main":
                    pending.append((doc, d))
            check(
                {doc.id: doc.revision for doc, _ in pending} == body.documents,
                "Списки изменились. Обновите страницу и проверьте документы ещё раз.",
                409,
            )
            for doc, d in pending:
                try:
                    validate(d)
                except HTTPException as error:
                    raise HTTPException(
                        error.status_code, f"{d['title']} · {d['section']}. {error.detail}"
                    ) from error
                d["status"] = "approved"
                log(d, cur, "Согласование завершено администратором ПГАС без ответа команды")
                doc.data = json.dumps(d, ensure_ascii=False)
            s.commit()
            return dict(count=len(pending))

    @router.post("/pgas-pilot/sign")
    def sign_batch(body: Selection, cur: User = Depends(actor)):
        with db._session() as s:
            selected = [read(s, doc_id, rev) for doc_id, rev in body.documents.items()]
            check(
                len({doc.batch for doc, _ in selected}) == 1,
                "Выберите документы одного сбора",
            )
            for doc, d in selected:
                change(s, cur, doc, d, Action(action="sign", revision=doc.revision))
                doc.data = json.dumps(d, ensure_ascii=False)
            s.commit()
            return dict(count=len(selected))

    @router.put("/pgas-pilot/signers")
    def signers(body: Signers, cur: User = Depends(actor)):
        with db._session() as s:
            check(
                body.revision == config(s)["revision"],
                "Подписи изменились. Обновите страницу.",
                409,
            )
            row = s.get(PilotSettings, 1) or PilotSettings(id=1)
            row.signers = json.dumps(body.signers)
            s.add(row)
            for doc in s.query(PilotDocument):
                d = json.loads(doc.data)
                if not d.get("live") or d["status"] == "published":
                    continue
                d["signers"] = body.signers
                log(d, cur, "Обновлены подписи")
                doc.data = json.dumps(d, ensure_ascii=False)
            s.commit()
            return dict(ok=True)

    @router.get("/pgas-pilot/personal")
    def personal(cur: User = Depends(get_current_user)):
        with db._session() as s:
            docs, reviews = [], []
            for row in s.query(PilotDocument):
                d = json.loads(row.data)
                if not d.get("live"):
                    continue
                summary = dict(id=row.id, title=d["title"], season=d["season"],
                               section=d["section"], kind=d["kind"], started=d["started"])
                if published_for(d, cur.user_id):
                    docs.append(dict(**summary, file=d["file"]))
                elif can_review(s, d, cur.user_id):
                    reviews.append(dict(**summary, scope=d["scope"], due=d["due"], status=d["status"]))
            docs.sort(key=lambda d: d["started"], reverse=True)
            reviews.sort(key=lambda d: (d["status"] != "review", d["due"]))
            return dict(documents=docs, reviews=reviews)

    @router.get("/pgas-pilot/{document_id}")
    def detail(document_id: str, cur: User = Depends(get_current_user)):
        with db._session() as s:
            doc, d = read(s, document_id)
            reviewer = can_review(s, d, cur.user_id)
            check(manager(cur) or reviewer, status=403)
            from pgas_forms import wording

            try:
                description = wording(spec(d))
            except HTTPException:
                description = None
            return dict(
                **d,
                id=doc.id,
                batch=doc.batch,
                revision=doc.revision,
                description=description,
                can_edit_social=reviewer and social_review(d),
                directory=(
                    list(directory(s).values())
                    if d["kind"] != "reps" and active(d) and (manager(cur) or d["status"] == "review")
                    else []
                ),
            )

    @router.post("/pgas-pilot/{document_id}")
    def update(document_id: str, body: Action, cur: User = Depends(get_current_user)):
        with db._session() as s:
            doc, d = read(s, document_id)
            if not manager(cur):
                check(d["status"] == "review" and cur.user_id in reviewers(s, d)
                      and body.action in {"role", "add", "guest", "rep", "remove", "restore", "social", "approve"},
                      status=403)
            check(body.revision == doc.revision, "Документ изменился. Обновите страницу.", 409)
            if body.action == "discard":
                batch = s.query(PilotDocument).filter_by(batch=doc.batch).all()
                check(
                    body.documents == {entry.id: entry.revision for entry in batch},
                    "Сбор изменился. Проверьте документы и подтвердите удаление заново.",
                    409,
                )
                check(all(json.loads(entry.data)["status"] != "published" for entry in batch),
                      "Сначала снимите документы с публикации", 409)
                for entry in batch:
                    s.query(NotificationORM).filter(
                        NotificationORM.event_key.startswith("pilot:" + entry.id + ":")
                    ).delete(synchronize_session=False)
                    s.query(PilotFile).filter_by(id=entry.id).delete()
                    s.delete(entry)
                s.commit()
                return dict(ok=True)
            change(s, cur, doc, d, body)
            return save(s, doc, d)

    @router.get("/pgas-pilot/{document_id}/docx")
    def word(document_id: str, cur: User = Depends(actor)):
        with db._session() as s:
            _, d = read(s, document_id)
            check(d["status"] == "signing", status=409)
            from pgas_forms import fill

            stream = BytesIO()
            fill(spec(d)).save(stream)
            return download(
                stream.getvalue(),
                "ПГАС — " + d["title"] + ".docx",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            )

    @router.put("/pgas-pilot/{document_id}/file")
    async def upload(
        document_id: str,
        revision: int,
        request: Request,
        x_file_name: Annotated[str, Header(max_length=2800)],
        publish: bool = False,
        cur: User = Depends(actor),
    ):
        name = unquote(x_file_name).strip()
        check(0 < len(name) <= 240 and name.isprintable(), "Проверьте имя файла")
        check(
            "/" not in name and "\\" not in name and name not in (".", ".."),
            "Проверьте имя файла",
        )
        with db._session() as s:
            doc, d = read(s, document_id, revision)
            check(d["status"] == "signing", status=409)
            data = bytearray()
            async for chunk in request.stream():
                check(
                    len(data) + len(chunk) <= 20 * 1024 * 1024,
                    "Максимальный размер файла — 20 МБ",
                    413,
                )
                data.extend(chunk)
            check(data, "Файл пуст")
            s.merge(PilotFile(id=doc.id, content=bytes(data)))
            d["file"] = name
            log(d, cur, "Загружен файл · " + name)
            if publish:
                change(s, cur, doc, d, Action(action="publish", revision=revision))
            return save(s, doc, d)

    @router.get("/pgas-pilot/{document_id}/file")
    def original(document_id: str, cur: User = Depends(get_current_user)):
        with db._session() as s:
            doc, d = read(s, document_id)
            check(manager(cur) or published_for(d, cur.user_id), status=403)
            check(d["file"], "Нет файла", 404)
            return download(s.get(PilotFile, doc.id).content, d["file"])
