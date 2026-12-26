"""Isolated PGAS rehearsal. There is deliberately no production mode parameter."""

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
from database import db, SeasonORM, UserORM, NotificationORM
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
    season: Text
    keys: list[Text] = Field(min_length=1, max_length=100)


class Signers(Input):
    revision: int
    signers: list[tuple[Text, Text]] = Field(min_length=1, max_length=10)


class Selection(Input):
    documents: dict[str, int] = Field(min_length=1, max_length=100)


class Details(Input):
    title: Text = Field(max_length=128)
    day: date | None = None
    attendance: int | None = Field(default=None, ge=1)
    annual: int | None = Field(default=None, ge=0)
    term: int | None = Field(default=None, ge=0)
    event: Text | None = None
    start: date | None = None
    end: date | None = None
    semester: Literal["autumn", "spring"] | None = None
    year: int | None = Field(default=None, ge=1900, le=2199)
    team: str = Field(default="", max_length=128, pattern=r"^[^\x00-\x1f]*$")
    days: dict[str, Annotated[int, Field(ge=1)]] = {}


class Action(Input):
    revision: int
    action: Literal[
        "role",
        "add",
        "rep",
        "remove",
        "restore",
        "details",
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


def actor(cur: User = Depends(get_current_user)):
    check(cur.is_service or cur.pgas_admin, "Нет доступа к тестовому сбору", 403)
    return cur


def root_id(s):
    root = (
        s.query(UserORM)
        .filter_by(is_service=True, account_state="active", banned=False)
        .one_or_none()
    )
    check(
        root and service_account.enabled() and root.hashed_password,
        "Для проверки нужен включённый аккаунт root",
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


def log(d, cur, text):
    d["history"].append(
        dict(
            at=datetime.now(timezone.utc).isoformat(),
            actor="root" if cur.is_service else "Администратор ПГАС",
            uid=cur.user_id,
            text=text,
        )
    )


def notice(s, doc, d, review=True):
    uid = root_id(s) if review else doc.owner
    target = s.get(UserORM, uid)
    if not target or not (target.is_service or target.pgas_admin):
        return
    title = ("Проверьте список" if review else "Список согласован") + " · " + d["title"]
    if d["kind"] == "project2" and d.get("event_id"):
        title += " · " + d["section"]
    # Local bell only, never enqueue delivery to external channels.
    s.add(
        NotificationORM(
            notification_id=str(uuid4()),
            user_id=uid,
            kind="pgas_pilot." + ("review" if review else "approved"),
            event_key=f'pilot:{doc.id}:{len(d["history"])}',
            created_at=datetime.now(timezone.utc).isoformat(),
            payload_json=json.dumps(
                dict(title="Тест ПГАС · " + title, pilot_id=doc.id)
            ),
        )
    )


def read(s, document_id, revision=None):
    doc = s.get(PilotDocument, document_id)
    check(doc, "Документ не найден", 404)
    check(
        revision is None or revision == doc.revision,
        "Документ изменился. Обновите страницу.",
        409,
    )
    return doc, json.loads(doc.data)


def save(s, doc, d):
    d["people"].sort(key=order)
    doc.data = json.dumps(d, ensure_ascii=False)
    s.flush()
    s.commit()
    return dict(id=doc.id, revision=doc.revision)


def active(d):
    return d["status"] in ("review", "approved")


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


def roster(d, a, cur, s):
    k = d["kind"]
    rows = d["people"]
    if k == "reps":
        check(cur.is_service and d["status"] == "review", status=403)
    pool = d["removed"] if a.action == "restore" else rows
    p = next((x for x in pool if x["id"] == a.person), None)
    if a.action == "add":
        check(k != "reps", status=403)
        ref = directory(s).get(a.uid)
        check(
            ref and not any(x.get("uid") == a.uid for x in rows + d["removed"]),
            "Участник уже в списке, удалён или недоступен",
        )
        rows.append(
            dict(
                **ref,
                id=str(a.uid),
                score=None,
                days=1,
                role=0 if k == "main" else 2,
                initial=None,
                source="Добавлен вручную",
            )
        )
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
            check(cur.is_service, "Согласование доступно только root", 403)
        validate(d)
        d["status"] = "approved"
        log(
            d,
            cur,
            "Утверждено · "
            + (
                "администратор ПГАС"
                if k == "main"
                else "мастер блока" if k in GROUPS else "ответственный"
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
        text = "Повторная проверка · root"
        d["due"] = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
        notice(s, doc, d)
    elif a.action == "publish":
        check(
            status == "signing" and d["file"],
            "Сначала загрузите подписанный документ",
            409,
        )
        d["status"] = "published"
        text = "Тестовая публикация"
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
                root_id(s)
                if any(available[key]["kind"] != "main" for key in body.keys)
                else None
            )
            users = directory(s)
            batch = uuid4().hex
            now = datetime.now(timezone.utc)
            for key in body.keys:
                d = snapshot(s, available[key], season, root, users)
                d.update(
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
                        else "Отправлено на проверку · root"
                    ),
                )
                doc.data = json.dumps(d, ensure_ascii=False)
                s.add(doc)
                if d["kind"] != "main":
                    notice(s, doc, d)
            s.commit()
            return dict(batch=batch)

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
                if d["status"] == "published":
                    continue
                d["signers"] = body.signers
                log(d, cur, "Обновлены подписи")
                doc.data = json.dumps(d, ensure_ascii=False)
            s.commit()
            return dict(ok=True)

    @router.get("/pgas-pilot/personal")
    def personal(uid: int | None = None, cur: User = Depends(actor)):
        check(cur.is_service, status=403)
        with db._session() as s:
            people = directory(s)
            docs = []
            if uid in people:
                for row in s.query(PilotDocument):
                    d = json.loads(row.data)
                    if d["status"] == "published" and any(
                        p.get("uid") == uid for p in d["people"]
                    ):
                        docs.append(dict(id=row.id, title=d["title"], file=d["file"]))
            return dict(
                people=sorted(people.values(), key=lambda x: x["name"]), documents=docs
            )

    @router.get("/pgas-pilot/{document_id}")
    def detail(document_id: str, cur: User = Depends(actor)):
        with db._session() as s:
            doc, d = read(s, document_id)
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
                directory=(
                    list(directory(s).values())
                    if active(d) and d["kind"] != "reps"
                    else []
                ),
            )

    @router.post("/pgas-pilot/{document_id}")
    def update(document_id: str, body: Action, cur: User = Depends(actor)):
        with db._session() as s:
            doc, d = read(s, document_id, body.revision)
            if body.action == "discard":
                batch = s.query(PilotDocument).filter_by(batch=doc.batch).all()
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
    def original(document_id: str, cur: User = Depends(actor)):
        with db._session() as s:
            doc, d = read(s, document_id)
            check(d["file"], "Нет файла", 404)
            return download(s.get(PilotFile, doc.id).content, d["file"])
