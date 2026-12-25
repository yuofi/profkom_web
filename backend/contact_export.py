"""Explicit contact export, scoped to a snapshot of the directory selection."""
from typing import Annotated, Literal

from fastapi import Depends, Response
from fastapi.responses import JSONResponse
from pydantic import Field, model_validator
from sqlalchemy.orm import load_only

import contact_rules
from auth import get_current_user
from block_lifecycle import archived_identities
from database import BlockORM, ContactInfoORM as Contact, db, generate_xlsx
from directory import visible_contacts
from errors import Conflict
from models import User
from validation import Command

Column = Literal["name", "group_number", "blocks", "email", "tg", "vk"]
COLUMNS = {
    "name": ("ФИО", 38, [Contact.surname, Contact.name, Contact.patronymic]),
    "group_number": ("Группа", 12, [Contact.group_number]),
    "blocks": ("Блоки", 42, [Contact.blocks]),
    "email": ("Почта", 36, [Contact.email]),
    "tg": ("Telegram", 26, [Contact.tg]),
    "vk": ("VK", 36, [Contact.vk]),
}


class Export(Command):
    user_ids: list[Annotated[int, Field(strict=True, gt=0, le=2**53 - 1)]] = Field(min_length=1, max_length=5000)
    fields: list[Column] = Field(min_length=1, max_length=len(COLUMNS))
    format: Literal["copy", "xlsx"]

    @model_validator(mode="after")
    def check_selection(self):
        if len(set(self.user_ids)) != len(self.user_ids) or len(set(self.fields)) != len(self.fields):
            raise ValueError("Select each row and column only once")
        if self.format == "copy" and len(self.fields) != 1:
            raise ValueError("Choose one column to copy")
        return self


def value(person, column, masters, archived):
    if column == "name":
        return " ".join(part.strip() for part in (person.surname, person.name, person.patronymic) if part.strip())
    if column == "blocks":
        names = {name.strip() for name in person.blocks.split(",")} | masters.get(person.user_id, set())
        return ", ".join(sorted(names - archived - {"", "[]"}, key=str.casefold))
    raw = getattr(person, column).strip()
    if column == "tg" and raw:
        url = contact_rules.TELEGRAM_URL.fullmatch(raw)
        return "@" + (url[1] if url else raw.lstrip("@"))
    if column == "vk" and raw:
        match = contact_rules.VK_URL.fullmatch(raw) or contact_rules.VK_NAME.fullmatch(raw)
        if match:
            name = match[1]
            return "https://vk.ru/" + ("id" if name.isdecimal() else "") + name
    return raw


def selected_rows(session, payload):
    columns = [attr for key in payload.fields for attr in COLUMNS[key][2]]
    rows = (visible_contacts(session).filter(Contact.in_profcom.is_(True), Contact.user_id.in_(payload.user_ids))
            .options(load_only(Contact.user_id, *columns)))
    people = {row.user_id: row for row in rows}
    if len(people) != len(payload.user_ids):
        raise Conflict("Refresh the directory before exporting", "contact_selection_changed")
    masters, archived = {}, set()
    if "blocks" in payload.fields:
        archived = set(archived_identities(session))
        for uid, name in session.query(BlockORM.master_user_id, BlockORM.name).filter(BlockORM.master_user_id.in_(payload.user_ids)):
            masters.setdefault(uid, set()).add(name)
    return [[value(people[uid], key, masters, archived) for key in payload.fields] for uid in payload.user_ids]


def register_routes(router):
    @router.post("/contacts/export")
    def export(payload: Export, cur: User = Depends(get_current_user)):
        with db._session() as session:
            rows = selected_rows(session, payload)
        headers = {"Cache-Control": "private, no-store"}
        if payload.format == "copy":
            return JSONResponse({"values": [row[0] for row in rows if row[0]]}, headers=headers)
        titles = [COLUMNS[key][0] for key in payload.fields]
        widths = [COLUMNS[key][1] for key in payload.fields]
        headers["Content-Disposition"] = 'attachment; filename="contacts.xlsx"'
        return Response(generate_xlsx({"Контакты": [titles, *rows]}, widths=widths), headers=headers,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
