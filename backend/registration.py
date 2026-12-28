"""Registration review with a bounded, auditable resubmission process."""

import json, uuid
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Literal
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator
from fastapi import Depends, HTTPException
from auth import get_current_user
from database import db, UserORM, ContactInfoORM, AuditLogORM, NotificationORM
from domain_models import RegistrationORM, ParticipationORM, MembershipORM
from models import User
from api_contract import Page
from domain_contract import RegistrationApplication as ApplicationOut
from bot_models import BotLinkORM
import bot_link
import contact_rules
import access
from registration_fields import PatronymicChoice
from former_profiles import FORMER_STATES


class Fields(PatronymicChoice):
    model_config = ConfigDict(extra="forbid")
    surname: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    group_number: str = Field(min_length=1, max_length=30)
    phone: str = Field(min_length=1, max_length=40)
    email: EmailStr
    tg: str = Field(min_length=1, max_length=200)
    vk: str = Field(min_length=1, max_length=300)
    gender: contact_rules.GenderChoice
    funding: contact_rules.Funding
    residence: str = Field(min_length=1, max_length=500)

    @field_validator("tg", "vk", mode="before")
    @classmethod
    def normalize_contact(cls, value, info):
        return contact_rules.telegram(value) if info.field_name == "tg" else contact_rules.vk(value)

    @field_validator("group_number", mode="before")
    @classmethod
    def check_group(cls, value):
        return contact_rules.group_number(value)

    @field_validator(
        "surname",
        "name",
        "phone",
        "tg",
        "vk",
        "residence",
        mode="before",
    )
    @classmethod
    def trim(cls, v):
        return v.strip() if isinstance(v, str) else v


class Revision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=1)


class Update(Revision):
    fields: Fields


class Decision(Revision):
    reason: str | None = None


def now():
    return datetime.now(timezone.utc).isoformat()


def fail(status, message, code=None):
    """An HTTP error; `code` names a case the client words on its own (FIX_PLAN 2.13)."""
    raise HTTPException(status, {"code": code, "message": message} if code else message)


def audit(s, kind, id, uid, reason, old, new):
    s.add(
        AuditLogORM(
            target_kind=kind,
            target_id=str(id),
            changed_by_user_id=uid,
            reason=reason,
            old_values_json=json.dumps(old, ensure_ascii=False),
            new_values_json=json.dumps(new, ensure_ascii=False),
            created_at=now(),
        )
    )


ATTEMPT_LIMIT = 5


def can_resubmit(r):
    """A rejected application may be sent again until the limit (A-ROL-18)."""
    return r.status == "rejected" and r.attempts_used < ATTEMPT_LIMIT


def complete(r):
    """Whether the application holds every field an approval needs."""
    try:
        Fields.model_validate(json.loads(r.fields_json))
        return True
    except ValueError:
        return False


def ready(r, state):
    """Approvable: every field and, with the bot integration on, a working VK link (the
    applicant's users.bot_link_state, BOT_API.md stage 2)."""
    return complete(r) and (state == "ok" or not bot_link.enabled())


LINK_REQUIRED = "The applicant has no working VK link through the bot"


def link_changed(s, user, old_state):
    """bot_api.save_link changed an account's link state: a pending application that became
    ready reaches the reviewers (the event key keeps one notice per submission)."""
    if user.account_state != "pending":
        return
    r = ensure_application(s, user.user_id, persist=False)
    if r.status == "pending" and not ready(r, old_state) and ready(r, user.bot_link_state):
        from notifications import registration_submitted

        registration_submitted(s, r)


def link_state(s, uid):
    """users.bot_link_state of the applicant; not read while the integration is off."""
    return s.get(UserORM, uid).bot_link_state if bot_link.enabled() else None


def link_of(s, uid):
    """The applicant's VK link; nothing is read while the integration is off."""
    return s.get(BotLinkORM, uid) if bot_link.enabled() else None


def links_of(s, uids):
    """The links of a page of applications in one read."""
    if not bot_link.enabled() or not uids:
        return {}
    return {l.user_id: l for l in s.query(BotLinkORM).filter(BotLinkORM.user_id.in_(sorted(set(uids))))}


def saved_decision(r):
    """Only the decision of the current submission; legacy gaps stay unknown."""
    if r.status not in ("approved", "rejected"):
        return None
    try:
        history = json.loads(r.history_json or "[]")
    except (TypeError, ValueError, RecursionError):
        history = []
    action = "approve" if r.status == "approved" else "reject"
    entry = next((entry for entry in reversed(history) if isinstance(entry, dict)
                  and entry.get("action") == action), {}) if isinstance(history, list) else {}
    actor = entry.get("actor")
    actor = actor if type(actor) is int and 0 < actor <= 2**63 - 1 else None
    at = entry.get("at")
    try:
        # A naive old timestamp is not a proven instant: do not invent its timezone.
        if not isinstance(at, str) or datetime.fromisoformat(at).tzinfo is None:
            at = None
    except ValueError:
        at = None
    return dict(outcome=r.status, actor_id=actor, at=at)


def decision_actors(s, registrations):
    """Batch names using the existing anonymization policy, without avatar storage I/O."""
    from sqlalchemy.orm import joinedload
    from database import _user_ref_with_avatar
    ids = {entry["actor_id"] for r in registrations if (entry := saved_decision(r))
           and entry["actor_id"] is not None}
    return {
        user.user_id: asdict(_user_ref_with_avatar(user, None))
        for user in s.query(UserORM).options(joinedload(UserORM.contact)).filter(UserORM.user_id.in_(ids))
    } if ids else {}


def _email_conflicts(s, registrations):
    """Check all pending applications in one query, using Database.email_taken semantics."""
    from sqlalchemy import func

    addresses = {}
    for r in registrations:
        if r.status == "pending":
            email = json.loads(r.fields_json).get("email")
            if isinstance(email, str) and email.strip():
                addresses.setdefault(email.strip().lower(), set()).add(r.user_id)
    if not addresses:
        return set()
    normalized = func.lower(ContactInfoORM.email)
    conflicts = set()
    for email, owner in s.query(normalized, ContactInfoORM.user_id).filter(normalized.in_(list(addresses))):
        conflicts.update(addresses[email] - {owner})
    return conflicts


def dto(s, r, uid, link=None, actors=None, conflicts=None):
    """`link` is the applicant's bot_links row (link_of/links_of): it fills `bot_link` and,
    with the integration on, approval is offered only for a ready application."""
    on, state = bot_link.enabled(), bot_link.state_of(link)
    caps = []
    if r.user_id == uid and can_resubmit(r):
        caps.append("resubmit_registration")
    if access.allowed(uid, "registration.review"):
        if r.status == "pending":
            if conflicts is None:
                conflicts = _email_conflicts(s, [r])
            if r.user_id not in conflicts and ready(r, state):
                caps.append("approve_registration")
            caps.append("reject_registration")
        if r.status != "approved":
            caps += ["reset_registration_limit"]
    decision = saved_decision(r)
    if decision:
        actors = decision_actors(s, [r]) if actors is None else actors
        decision["actor"] = actors.get(decision.pop("actor_id"))
    return dict(
        user_id=r.user_id,
        status=r.status,
        attempts_used=r.attempts_used,
        attempt_limit=ATTEMPT_LIMIT,
        total_submissions=r.total_submissions,
        rejection_reason=r.rejection_reason,
        fields=json.loads(r.fields_json),
        revision=r.revision,
        capabilities=caps,
        bot_link=dict(state=state or "none", vk_user_id=link.vk_user_id if link else None) if on else None,
        decision=decision,
    )


def registration_status(uid):
    with db._session() as s:
        return ensure_application(s, uid, persist=False).status


def version(r, expected):
    if r.revision != expected:
        fail(409, "Revision conflict", "revision_conflict")


def append_history(r, action, uid, reason=None, **extra):
    h = json.loads(r.history_json)
    h.append(dict(action=action, actor=uid, at=now(), reason=reason, **extra))
    r.history_json = json.dumps(h, ensure_ascii=False)
    r.revision += 1


def register_routes(router):
    @router.get("/registrations/me", response_model=ApplicationOut)
    def own(cur: User = Depends(get_current_user)):
        with db._session() as s:
            r = ensure_application(s, cur.user_id, persist=False)
            return dto(s, r, cur.user_id, link_of(s, cur.user_id))

    @router.patch("/registrations/me", response_model=ApplicationOut)
    def update(payload: Update, cur: User = Depends(get_current_user)):
        if cur.is_service:
            fail(409, "Use your contact profile")  # like an approved account; no application row
        with db._session() as s:
            r = ensure_application(s, cur.user_id)
            version(r, payload.expected_revision)
            if r.status == "approved":
                fail(409, "Use your contact profile")
            fields = payload.fields.model_dump(mode="json")
            old = json.loads(r.fields_json)
            if db.email_taken(fields["email"], cur.user_id):
                fail(409, "Email already registered", "email_taken")
            state = link_state(s, cur.user_id)
            was_ready = ready(r, state)
            r.fields_json = json.dumps(fields, ensure_ascii=False)
            append_history(r, "edit_fields", cur.user_id)
            if r.status == "pending" and not was_ready and ready(r, state):
                # An application reaches the reviewers once it can be decided (A-ROL-20)
                from notifications import registration_submitted

                registration_submitted(s, r)
            audit(
                s,
                "registration",
                cur.user_id,
                cur.user_id,
                "Registration fields updated",
                old,
                fields,
            )
            s.commit()
            return dto(s, r, cur.user_id, link_of(s, cur.user_id))

    @router.post("/registrations/me/resubmit", response_model=ApplicationOut)
    def resubmit(payload: Revision, cur: User = Depends(get_current_user)):
        if cur.is_service:
            fail(409, "Only rejected registrations can be resubmitted")
        with db._session() as s:
            r = ensure_application(s, cur.user_id)
            version(r, payload.expected_revision)
            if r.status != "rejected":
                fail(409, "Only rejected registrations can be resubmitted")
            if r.attempts_used >= ATTEMPT_LIMIT:
                fail(
                    409,
                    dict(
                        code="registration_attempt_limit",
                        message="Submission limit reached",
                    ),
                )
            if not complete(r):
                fail(422, "Complete all required registration fields")
            if not ready(r, link_state(s, cur.user_id)):
                fail(409, LINK_REQUIRED, "bot_link_required")
            # Editing the application does not reserve a new login address.
            if db.email_taken(json.loads(r.fields_json)["email"], cur.user_id):
                fail(409, "Email already registered", "email_taken")
            r.attempts_used += 1
            r.total_submissions += 1
            r.status = "pending"
            r.rejection_reason = None
            append_history(r, "resubmit", cur.user_id)
            from notifications import registration_submitted

            registration_submitted(s, r)
            audit(
                s,
                "registration",
                cur.user_id,
                cur.user_id,
                "Resubmission",
                {},
                dict(total_submissions=r.total_submissions),
            )
            s.commit()
            return dto(s, r, cur.user_id, link_of(s, cur.user_id))

    @router.get("/registrations", response_model=Page[ApplicationOut])
    def queue(
        status: Literal["pending", "rejected", "approved"] | None = None,
        cur: User = Depends(get_current_user),
    ):
        """Waiting applications first, then rejected, then the latest approvals."""
        if not access.allowed(cur.user_id, "registration.review"):
            fail(403, "Registration review required")
        order = {"pending": 0, "rejected": 1, "approved": 2}

        def sort_key(item):
            decision = item["decision"]
            at = decision["at"] if item["status"] == "approved" and decision else None
            # Legacy approvals without a known decision time follow dated approvals.
            recent_first = -datetime.fromisoformat(at).timestamp() if at else float("inf")
            return order.get(item["status"], 3), recent_first, item["user_id"]

        from service_account import visible
        with db._session() as s:
            # Applications contain the original private contact fields. Hide
            # them for the whole archive period, including from reviewers.
            rows = (s.query(RegistrationORM)
                    .join(UserORM, UserORM.user_id == RegistrationORM.user_id)
                    .filter(visible(), UserORM.account_state.not_in(FORMER_STATES)))
            if status:
                rows = rows.filter(RegistrationORM.status == status)
            rows = rows.all()
            links = links_of(s, [r.user_id for r in rows])
            actors = decision_actors(s, rows)
            conflicts = _email_conflicts(s, rows)
            items = [dto(s, r, cur.user_id, links.get(r.user_id), actors, conflicts) for r in rows]
            return Page(items=sorted(items, key=sort_key))

    @router.post("/registrations/{user_id}/{command}", response_model=ApplicationOut)
    def decide(
        user_id: int,
        command: Literal["approve", "reject", "reset-attempts"],
        payload: Decision,
        cur: User = Depends(get_current_user),
    ):
        if not access.allowed(cur.user_id, "registration.review"):
            fail(403, "Registration review required")
        with db._session() as s:
            applicant = s.get(UserORM, user_id)
            if not applicant or applicant.is_service or applicant.account_state in FORMER_STATES:
                fail(404, "Registration not found")
            r = ensure_application(s, user_id)
            version(r, payload.expected_revision)
            reason = (payload.reason or "").strip()
            if command in ("reject", "reset-attempts") and not reason:
                fail(422, "Reason is required")
            old = dict(status=r.status, attempts_used=r.attempts_used)
            if command == "reset-attempts":
                if r.status == "approved":
                    fail(409, "Approved registrations do not need a reset")
                r.attempts_used = 0
            else:
                if r.status != "pending":
                    fail(409, "Application is not pending")
                if command == "approve":
                    try:
                        fields = Fields.model_validate(json.loads(r.fields_json))
                    except ValueError:
                        fail(422, "Complete all required registration fields")
                    u = s.get(UserORM, user_id)
                    c = s.get(ContactInfoORM, user_id)
                    if not ready(r, u.bot_link_state):
                        fail(409, LINK_REQUIRED, "bot_link_required")
                    if db.email_taken(str(fields.email), user_id):
                        fail(409, "Email already registered", "email_taken")
                    for k in (
                        "surname",
                        "name",
                        "patronymic",
                        "group_number",
                        "phone",
                        "tg",
                        "vk",
                    ):
                        setattr(c, k, getattr(fields, k) or "")
                    c.email = str(fields.email)
                    c.gender = fields.gender
                    c.budget = fields.funding == "budget"
                    c.location = fields.residence
                    c.in_profcom = True
                    c.kkr_name = f"{fields.name} {fields.surname}"
                    u.group_number = fields.group_number
                    if u.account_state == "pending":
                        r.site_tour_pending = True
                    u.account_state = "active"
                    if (
                        not s.query(ParticipationORM)
                        .filter_by(user_id=user_id, ended_at=None)
                        .first()
                    ):
                        s.add(
                            ParticipationORM(
                                interval_id=str(uuid.uuid4()),
                                participant_id=f"participant-{user_id}",
                                user_id=user_id,
                                started_at=now(),
                            )
                        )
                    # A roster row of the old site is observed from the approval (A-DIR-18).
                    for member in s.query(MembershipORM).filter_by(
                        user_id=user_id, left_at=None, joined_at=None, observed_since=None
                    ):
                        member.observed_since = now()
                    r.status = "approved"
                    r.rejection_reason = None
                else:
                    r.status = "rejected"
                    r.rejection_reason = reason
            append_history(r, command, cur.user_id, reason)
            audit(
                s,
                "registration",
                user_id,
                cur.user_id,
                reason,
                old,
                dict(status=r.status, attempts_used=r.attempts_used),
            )
            event_key = f"registration:{user_id}:decision:{r.revision}"
            s.add(
                NotificationORM(
                    notification_id=str(uuid.uuid4()),
                    user_id=user_id,
                    kind="registration_" + command,
                    payload_json="{}",
                    event_key=event_key,
                    is_read=False,
                    created_at=now(),
                )
            )
            from profile_features import collect_delivery_event
            collect_delivery_event(s, user_id, "registration_" + command, {"registration_user_id": user_id},
                                   event_key)
            s.commit()
            return dto(s, r, cur.user_id, link_of(s, user_id))


from domain_seed import ensure_application
