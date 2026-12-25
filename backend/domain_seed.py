"""Shared migration seeds. Unknown historical dates remain unknown."""

import json, uuid
from datetime import datetime, timezone
from fastapi import HTTPException
from database import db, UserORM, ContactInfoORM, BlockORM
from domain_models import RegistrationORM, BlockMetaORM, MembershipORM, MigrationORM


def now():
    return datetime.now(timezone.utc).isoformat()


def fail(code, message):
    raise HTTPException(code, message)


DERIVED = object()


def ensure_application(s, uid, funding=DERIVED, persist=True):
    """The account's application; a missing one is created from the contact. `funding`
    overrides the study basis of a new one: None for a VK account, which chooses it.
    `persist=False` (GET) returns the same default unsaved: a read never writes (GL-05)."""
    r = s.get(RegistrationORM, uid)
    if r:
        return r
    u = s.get(UserORM, uid)
    c = s.get(ContactInfoORM, uid)
    if not u or not c:
        fail(404, "Account not found")
    fields = dict(
        surname=c.surname,
        name=c.name,
        patronymic=c.patronymic or None,
        no_patronymic=False,
        gender=c.gender,
        group_number=c.group_number,
        phone=c.phone,
        email=c.email,
        tg=c.tg,
        vk=c.vk,
        funding=("budget" if c.budget else "contract") if funding is DERIVED else funding,
        residence=c.location,
    )
    r = RegistrationORM(
        user_id=uid,
        status="approved" if u.account_state == "active" else "pending",
        fields_json=json.dumps(fields, ensure_ascii=False),
        attempts_used=1,
        total_submissions=1,
        revision=1,
        history_json=json.dumps(
            [dict(action="initial_submission", at=now(), actor=uid)]
        ),
    )
    if not persist:
        return r
    s.add(r)
    s.flush()
    return r


def meta_for(s, name, persist=True):
    """The block's identity; a missing one is created. `persist=False` (GET) returns the
    same identity unsaved: a read never writes (GL-05)."""
    m = s.query(BlockMetaORM).filter_by(legacy_name=name).first()
    if not m:
        if not s.get(BlockORM, name):
            fail(404, "Block not found")
        derived_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "profkom:block:" + name))
        # A renamed block keeps its stable identity. Reusing its former name
        # creates a distinct block rather than reclaiming that identity.
        identity = derived_id if s.get(BlockMetaORM, derived_id) is None else str(uuid.uuid4())
        m = BlockMetaORM(
            block_id=identity,
            legacy_name=name,
            description="",
            revision=1,
        )
        if not persist:
            return m
        s.add(m)
        s.flush()
    return m


def seed_members(s, b, m, migrated=False):
    """Rows for the legacy roster of a block, with an explicitly unknown start date. The
    migration gives a confirmed roster the category «участник» (decision 36); a row added
    after it is observed from now on if the account is approved (A-DIR-18)."""
    if m.archived_at: return  # a frozen historical roster must never seed current membership
    observed = s.get(MigrationORM, "v13-observed-participation") is not None
    for uid in json.loads(b.arr_of_human or "[]"):
        u = s.get(UserORM, uid)
        if (
            u
            and not s.query(MembershipORM)
            .filter_by(user_id=uid, block_id=m.block_id, left_at=None)
            .first()
        ):
            approved = u.account_state == "active" and not u.banned
            s.add(
                MembershipORM(
                    membership_id=str(uuid.uuid4()),
                    user_id=uid,
                    participant_id=f"participant-{uid}",
                    block_id=m.block_id,
                    category="member" if migrated and approved else "junior",
                    joined_at=None,
                    observed_since=now() if observed and approved else None,
                )
            )
    s.flush()
