"""Approved directory, independent former-contact cards and owned avatars."""

import json
import uuid
from urllib.parse import urlsplit
from pydantic import Field, field_validator, model_validator
from pydantic.networks import validate_email
from fastapi import Depends
from database import db, UserORM, FileRecordORM, _note_user
from read_context import orm_get
from domain_models import ProfileMetadataORM, FormerContactORM
from auth import get_current_user
from former_profiles import FORMER_STATES, FormerProfile, profile as former_profile, public_fields
from models import User
from api_contract import Page
from validation import Command
from registration import audit, now, fail, version
import access

PRESETS = {
    "default": "По умолчанию",
    "leaf": "Лист",
    "moon": "Луна",
    "mountain": "Горы",
    "star": "Звезда",
    "sun": "Солнце",
    "wave": "Волна",
}


class Period(Command):
    from_year: int = Field(ge=1900, le=2200)
    to_year: int = Field(ge=1900, le=2200)

    @model_validator(mode="after")
    def ordered(self):
        if self.from_year > self.to_year:
            raise ValueError("Participation period is reversed")
        return self


class FormerFields(Command):
    surname: str = Field(min_length=1)
    name: str = Field(min_length=1)
    patronymic: str | None = None
    phone: str = ""
    email: str = ""
    tg: str = ""
    vk: str = ""
    participation_periods: list[Period] = []


class Former(FormerFields):
    @field_validator("email")
    @classmethod
    def email_or_empty(cls, value):
        """A saved card has no address or a valid one; earlier cards are still read as stored."""
        value = value.strip()
        # The bare address only: "Имя <a@b>" also passes validate_email, then links as mailto:Имя <...>.
        if value and validate_email(value)[1].lower() != value.lower():
            raise ValueError("Enter a bare email address without a display name")
        return value


class FormerPatch(Former):
    expected_revision: int


class FormerOut(FormerFields):
    profile_user_id: int | None = None
    contact_id: str
    revision: int
    capabilities: list[str]


class Avatar(Command):
    preset_id: str | None = None
    file_id: str | None = None

    @model_validator(mode="after")
    def exactly_one(self):
        if len(self.model_fields_set) != 1 or bool(self.preset_id) == bool(
            self.file_id
        ):
            raise ValueError("Choose exactly one preset_id or file_id")
        return self


def metadata(s, uid):
    m = s.get(ProfileMetadataORM, uid)
    if not m:
        m = ProfileMetadataORM(
            user_id=uid, participation_periods_json="[]", preset_id="default"
        )
        s.add(m)
        s.flush()
    return m


def is_vk_photo(url):
    host = (urlsplit(url or "").hostname or "").lower()
    return any(
        host == h or host.endswith("." + h)
        for h in (
            "vk.com",
            "vk.ru",
            "vkuserphoto.ru",
            "userapi.com",
            "vk-cdn.net",
            "vkuser.net",
        )
    )


def avatar_url(uid):
    """No storage call: a list of people costs no request to the bucket (A-MAT-9)."""
    with db._session() as s:
        _note_user(uid)
        u = s.get(UserORM, uid)
        if not u:
            return "/avatars/default.svg"
        # A clean read UOW also remembers absent metadata/files (orm_get).
        m = orm_get(s, ProfileMetadataORM, uid)
        fr = orm_get(s, FileRecordORM, m.avatar_file_id) if m and m.avatar_file_id else None
        return _avatar_from_rows(u, m, fr)


def _avatar_from_rows(user, metadata, file):
    """One policy for single reads and an explicitly materialized projection."""
    if not user:
        return "/avatars/default.svg"
    if metadata and metadata.avatar_file_id and file and file.state == "completed":
        from file_access import content_url
        return content_url(file.file_id)
    if metadata and metadata.preset_id:
        return "/avatars/" + metadata.preset_id + ".svg"
    if user.photo_url and not is_vk_photo(user.photo_url):
        from legacy_files import read_url
        return read_url(user.photo_url)
    return "/avatars/default.svg"


def avatar_urls(session, users):
    """Current avatar policy for these users, without retaining a permission cache.

    The caller owns the session and the users. Missing metadata/files are explicit
    negatives in this invocation only; no lazy metadata is created or persisted.
    """
    users=list(users)
    identifiers=list(dict.fromkeys(user.user_id for user in users))
    metadata={}
    for index in range(0,len(identifiers),500):
        metadata.update((row.user_id,row) for row in session.query(ProfileMetadataORM).filter(ProfileMetadataORM.user_id.in_(identifiers[index:index+500])))
    file_ids=list({row.avatar_file_id for row in metadata.values() if row.avatar_file_id})
    files={}
    for index in range(0,len(file_ids),500):
        files.update((row.file_id,row) for row in session.query(FileRecordORM).filter(FileRecordORM.file_id.in_(file_ids[index:index+500])))
    result={}
    for user in users:
        saved=metadata.get(user.user_id)
        result[user.user_id]=_avatar_from_rows(user,saved,files.get(saved.avatar_file_id) if saved else None)
    return result


def current_avatars(data):
    """A saved snapshot shows today's avatars: the stored one may be gone or, from
    before decision 23, a signed link that has expired (A-MAT-16)."""
    if isinstance(data, list):
        return [current_avatars(x) for x in data]
    if not isinstance(data, dict):
        return data
    data = {k: current_avatars(v) for k, v in data.items()}
    if "avatar_url" in data and "user_id" in data:
        with db._session() as s:
            u = s.get(UserORM, data["user_id"]) if data["user_id"] else None
            data["avatar_url"] = (
                avatar_url(u.user_id) if u and u.account_state != "purged" else None
            )
    return data


def contact_data(c):
    with db._session() as s:
        _note_user(c.user_id)
        m = orm_get(s, ProfileMetadataORM, c.user_id)
        return {
            **c.__dict__,
            "blocks": ",".join(name for name in c.blocks.split(",") if name and name not in __import__("block_lifecycle").archived_identities(s)),
            "photo_url": avatar_url(c.user_id),
            "participation_periods": (
                json.loads(m.participation_periods_json or "[]") if m else []
            ),
        }


def _normalized(value):
    return value.casefold().replace("ё", "е")


def _digits(value):
    return "".join(char for char in value if char.isdecimal())


def _matches_contact(contact, terms, phone):
    """Match words in any order, including a handle with or without the leading @."""
    if phone and phone in _digits(contact.phone):
        return True
    searchable = _normalized(" ".join((
        contact.surname, contact.name, contact.patronymic, contact.group_number,
        contact.phone, contact.email, contact.tg, contact.vk,
    )))
    return all(term in searchable for term in terms)


def _active_contacts(session):
    from database import ContactInfoORM
    from service_account import visible
    return (session.query(ContactInfoORM).join(ContactInfoORM.user)
            .filter(visible(), UserORM.account_state == "active", UserORM.banned.is_(False)))


def visible_contacts(session):
    from database import ContactInfoORM
    return _active_contacts(session).filter(ContactInfoORM.in_profcom.is_(True))


class Candidate(Command):
    user_id: int
    surname: str
    name: str
    photo_url: str | None


def contacts(
    q=None, group_number=None, blocks=None, in_profcom=None, budget=None,
    user_id=None, *, summary=False, gender=None,
):
    """Apply one visibility policy to the directory, profile, and explicit email export.

    The list loads avatars in batches. A plain list does not even read contact
    channels. When searching, only the server uses them to select matching rows.
    """
    from sqlalchemy.orm import contains_eager, load_only
    from block_lifecycle import archived_identities
    from database import BlockORM, ContactInfoORM, _contact_orm_to_dc, _parse_blocks
    from domain_models import BlockMetaORM

    search = _normalized((q or "").strip())
    terms = [word.removeprefix("@") for word in search.split()]
    phone = _digits(search) if all(char.isdecimal() or char in "+()- " for char in search) else ""
    wanted = [x.strip() for x in (blocks or "").split(",") if x.strip()]

    with db._session() as s:
        archived = archived_identities(s)
        blocks_led = {}
        if wanted:
            aliases = {m.block_id: m.legacy_name for m in s.query(BlockMetaORM)}
            wanted = {aliases.get(x, x) for x in wanted}
            found = set()
            for name, master in s.query(BlockORM.name, BlockORM.master_user_id).filter(BlockORM.name.in_(wanted)):
                if name not in archived:
                    found.add(name)
                    blocks_led.setdefault(master, set()).add(name)
            if found != wanted:
                return []

        query = (
            visible_contacts(s)
            .options(contains_eager(ContactInfoORM.user).load_only(UserORM.user_id, UserORM.photo_url))
            .order_by(ContactInfoORM.user_id)
        )
        if user_id is not None:
            query = query.filter(ContactInfoORM.user_id == user_id)
        if group_number is not None:
            query = query.filter(ContactInfoORM.group_number == str(group_number))
        if in_profcom is not None:
            query = query.filter(ContactInfoORM.in_profcom == in_profcom)
        if gender is not None:
            query = query.filter(ContactInfoORM.gender == gender)
        if budget is not None:
            query = query.filter(ContactInfoORM.budget == budget)
        if summary:
            columns = [
                ContactInfoORM.user_id, ContactInfoORM.surname, ContactInfoORM.name,
                ContactInfoORM.patronymic, ContactInfoORM.group_number, ContactInfoORM.blocks,
                ContactInfoORM.in_profcom,
            ]
            if terms:
                columns.extend([ContactInfoORM.phone, ContactInfoORM.email, ContactInfoORM.tg, ContactInfoORM.vk])
            query = query.options(load_only(*columns))

        rows = [
            c for c in query
            if (not terms or _matches_contact(c, terms, phone))
            and (not wanted or wanted <= set(_parse_blocks(c.blocks)) | blocks_led.get(c.user_id, set()))
        ]
        if not summary:
            return [contact_data(_contact_orm_to_dc(c)) for c in rows]

        avatars = avatar_urls(s, (c.user for c in rows))
        return [
            dict(
                user_id=c.user_id, surname=c.surname, name=c.name, patronymic=c.patronymic,
                group_number=c.group_number, in_profcom=c.in_profcom, photo_url=avatars[c.user_id],
                blocks=",".join(name for name in c.blocks.split(",") if name and name not in archived),
            )
            for c in rows
        ]


def register_routes(router):
    from contact_export import register_routes as register_export
    register_export(router)
    from category_projection import register_routes as register_categories
    register_categories(router)

    @router.get("/accounts/candidates", response_model=list[Candidate])
    def candidates(cur: User = Depends(get_current_user)):
        """Assignment pickers never expose contact channels, even to administrators."""
        from database import ContactInfoORM as Contact
        from sqlalchemy.orm import contains_eager, load_only

        with db._session() as session:
            query = (_active_contacts(session) if access.allowed(cur.user_id, "account.pick_nonmembers")
                     else visible_contacts(session))
            rows = query.options(
                contains_eager(Contact.user).load_only(UserORM.user_id, UserORM.photo_url),
                load_only(Contact.user_id, Contact.surname, Contact.name),
            ).order_by(Contact.user_id).all()
            avatars = avatar_urls(session, (row.user for row in rows))
            return [
                Candidate(user_id=row.user_id, surname=row.surname, name=row.name,
                          photo_url=avatars[row.user_id])
                for row in rows
            ]

    @router.get("/contacts/emails")
    def emails(
        q: str | None = None,
        group_number: str | None = None,
        blocks: str | None = None,
        in_profcom: bool | None = None,
        budget: bool | None = None,
        cur: User = Depends(get_current_user),
    ):
        return dict(
            emails=sorted(
                {
                    c["email"].strip()
                    for c in contacts(q, group_number, blocks, in_profcom, budget)
                    if c["email"].strip()
                }
            )
        )

    @router.get("/profiles/{user_id}/former", response_model=FormerProfile)
    def read_former_profile(user_id: int, cur: User = Depends(get_current_user)):
        with db._session() as s:
            result = former_profile(s, user_id)
            if result is None:
                fail(404, "Profile is unavailable")
            return result

    @router.get("/contacts/archive", response_model=Page[FormerOut], response_model_exclude_unset=True)
    def former(q: str | None = None, cur: User = Depends(get_current_user)):
        with db._session() as s:
            # A restored account must disappear from this list immediately.
            rows = s.query(FormerContactORM).outerjoin(
                UserORM, UserORM.user_id == FormerContactORM.source_user_id
            ).filter(
                FormerContactORM.source_user_id.is_(None)
                | (UserORM.account_state.in_(FORMER_STATES) & UserORM.is_service.is_(False))
            ).order_by(FormerContactORM.created_at).all()
            editor = access.allowed(cur.user_id, "former_contact.edit")
            cards = []
            for card in rows:
                raw = json.loads(card.fields_json)
                fields = public_fields(raw)
                if card.source_user_id is None:
                    # Independent directory records have no associated account.
                    fields["participation_periods"] = raw.get("participation_periods", [])
                    if editor:
                        fields.update(phone=raw.get("phone", ""), email=raw.get("email", ""))
                if q and q.casefold() not in " ".join(str(v) for v in fields.values()).casefold():
                    continue
                cards.append(FormerOut(
                    contact_id=card.contact_id, revision=card.revision, profile_user_id=card.source_user_id,
                    capabilities=["edit_former_contact"] if editor else [], **fields,
                ))
            return Page(items=cards)

    def save(payload, uid, cid=None):
        if not access.allowed(uid, "former_contact.edit"):
            fail(403, "Former-contact editor required")
        with db._session() as s:
            c = s.get(FormerContactORM, cid) if cid else None
            if cid and not c:
                fail(404, "Former contact not found")
            if c and c.source_user_id is not None:
                owner = s.get(UserORM, c.source_user_id)
                if not owner or owner.is_service or owner.account_state not in FORMER_STATES:
                    fail(404, "Former contact not found")
            if c:
                version(c, payload.expected_revision)
            old = json.loads(c.fields_json) if c else {}
            if not c:
                c = FormerContactORM(contact_id=str(uuid.uuid4()), created_at=now(), revision=1)
                s.add(c)
            else:
                c.revision += 1
            fields = payload.model_dump(exclude={"expected_revision"})
            if c.source_user_id is not None:
                if payload.phone or payload.email or payload.participation_periods:
                    fail(422, "A former profile only accepts names, Telegram and VK")
                old, fields = public_fields(old), public_fields(fields)
            c.fields_json = json.dumps(fields, ensure_ascii=False)
            c.updated_at = now()
            audit(
                s,
                "former_contact",
                c.contact_id,
                uid,
                "Former contact saved",
                old,
                fields,
            )
            s.commit()
            return dict(contact_id=c.contact_id, revision=c.revision, profile_user_id=c.source_user_id, capabilities=["edit_former_contact"], **fields)

    @router.post("/contacts/archive", response_model=FormerOut)
    def create(payload: Former, cur: User = Depends(get_current_user)):
        return save(payload, cur.user_id)

    @router.patch("/contacts/archive/{contact_id}", response_model=FormerOut, response_model_exclude_unset=True)
    def patch(contact_id: str, payload: FormerPatch, cur: User = Depends(get_current_user)):
        return save(payload, cur.user_id, contact_id)

    @router.get("/avatars")
    def presets(cur: User = Depends(get_current_user)):
        return dict(
            items=[
                dict(preset_id=id, title=title, image_url="/avatars/" + id + ".svg")
                for id, title in PRESETS.items()
            ],
            default_preset_id="default",
        )

    @router.put("/profile/me/avatar")
    def avatar(payload: Avatar, cur: User = Depends(get_current_user)):
        with db._session() as s:
            if payload.preset_id and payload.preset_id not in PRESETS:
                fail(422, "Unknown avatar preset")
            if payload.file_id:
                fr = s.get(FileRecordORM, payload.file_id)
                if (
                    not fr
                    or fr.owner_kind != "avatar"
                    or fr.owner_id != str(cur.user_id)
                    or fr.uploaded_by_user_id != cur.user_id
                    or fr.state != "completed"
                ):
                    fail(422, "Completed own avatar file required")
            m = metadata(s, cur.user_id)
            m.preset_id = payload.preset_id
            m.avatar_file_id = payload.file_id
            s.get(UserORM, cur.user_id).photo_url = None
            audit(
                s,
                "avatar",
                str(cur.user_id),
                cur.user_id,
                "Avatar changed",
                {},
                dict(preset_id=m.preset_id, file_id=m.avatar_file_id),
            )
            s.commit()
        return contact_data(db.get_contact(cur.user_id))
