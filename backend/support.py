"""Private intake for website feedback and achievement ideas."""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
import secrets
import struct
import uuid

from fastapi import Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.orm import defer
from typing import Annotated, Literal

import access
from database import db, UserORM, BlockORM, RoleAssignmentORM, TaskORM, TaskTrackerORM, TaskQueueORM
from domain_models import BlockMetaORM
from support_models import SupportConfigORM, SupportStaffORM, FeedbackORM, FeedbackImageORM, SupportNoteORM, FeedbackRateORM
from errors import Forbidden, InvalidInput, NotFound, Conflict
from registration import audit, version
from validation import Command
from read_context import cached
from settings import settings

WEB_CONFIG = 1
IDEAS_CONFIG = 2
IDEA_KIND = "achievement"
IDEAS_KEY = "ACHIEVEMENTS"
IDEA_TITLE_LIMIT = 100
IDEA_BODY_LIMIT = 2000


def now():
    return datetime.now(timezone.utc)


def anonymize(session, uid, old_pid, new_pid):
    """Erase owned identity fields without rewriting free text or ledger facts."""
    for report in session.query(FeedbackORM).filter_by(user_id=uid):
        report.user_id = None
        report.contact = None
        report.diagnostics_json = None
        report.screenshot = None
        session.query(FeedbackImageORM).filter_by(report_id=report.report_id).delete(synchronize_session=False)
    for note in session.query(SupportNoteORM).filter_by(author_user_id=uid):
        note.author_user_id = None
    session.query(SupportStaffORM).filter_by(user_id=uid).delete(synchronize_session=False)
    for staff in session.query(SupportStaffORM).filter_by(granted_by=uid):
        staff.granted_by = None
    for config in session.query(SupportConfigORM).filter_by(system_user_id=uid):
        config.system_user_id = None


def _active(session, uid):
    user = session.get(UserORM, uid) if uid is not None else None
    return bool(user and not user.banned and user.account_state == "active")


def _config(session, config_id=WEB_CONFIG):
    return session.get(SupportConfigORM, config_id)


def _leaders(session, current_only=False):
    config = _config(session)
    meta = session.get(BlockMetaORM, config.block_id) if config and config.block_id else None
    block = session.get(BlockORM, meta.legacy_name) if meta else None
    if not block or not block.master_user_id or (current_only and meta.archived_at):
        return set()
    result = {block.master_user_id}
    master = session.query(RoleAssignmentORM).filter_by(scope_kind="block", scope_id=block.name, role="master", user_id=block.master_user_id).first()
    if master:
        result.update(
            row.user_id
            for row in session.query(RoleAssignmentORM).filter_by(
                scope_kind="block",
                scope_id=block.name,
                role="deputy_master",
                principal_assignment_id=master.role_assignment_id,
            )
        )
    return {uid for uid in result if _active(session, uid)}


def _system_editor(uid):
    """The chair and deputies configure support; the service account holds every right."""
    import service_account
    return db.is_chair(uid) or db.is_deputy_chair(uid) or service_account.is_service_id(uid)


def staff_leaders(session):
    """The inbox owner needs ticket access but does not choose the support team."""
    from queue_ownership import support_owner
    leaders = _leaders(session)
    if support_queue_ids(session):
        owner = support_owner(session)
        if owner:
            leaders.add(owner[0])
    return leaders


def is_staff(session, uid):
    if not _active(session, uid):
        return False
    if session.get(UserORM, uid).is_service:
        return True
    assignment = session.get(SupportStaffORM, uid)
    return uid in staff_leaders(session) or bool(assignment and assignment.active)


def support_queue_ids(session):
    def load():
        rows = session.query(SupportConfigORM.queue_id).filter(
            SupportConfigORM.config_id.in_((WEB_CONFIG, IDEAS_CONFIG)))
        return frozenset(qid for (qid,) in rows if qid)
    return cached(session, "support.queue_ids", None, load, copy_result=False)


def is_support_queue(session, queue):
    return bool(queue and queue.queue_id in support_queue_ids(session))


def owns_task(session, task_id, uid):
    # This ACL needs existence only; diagnostics and screenshot blobs never need
    # to be materialized just to decide access to a tracker reference.
    return cached(
        session,
        "support.owns_task",
        (task_id, uid),
        lambda: bool(
            _active(session, uid)
            and session.query(FeedbackORM.report_id).filter_by(task_id=task_id, user_id=uid).first()
        ),
        copy_result=False,
    )


def is_support_task(session, task):
    return bool(task and session.query(FeedbackORM.report_id).filter_by(task_id=task.task_id).first())


def is_support_reference(session, task, other, kind):
    """A plain link to a report does not affect either task's season."""
    return kind == "related" and (is_support_task(session, task) or is_support_task(session, other))


def context(uid):
    with db._session() as session:
        config = _config(session)
        system_editor = _system_editor(uid)
        manager = uid in _leaders(session,current_only=True) or system_editor
        staff = is_staff(session, uid)
        ideas = _config(session, IDEAS_CONFIG) if staff else None
        return dict(configured=bool(config and config.queue_id), revision=config.revision if config else 1,
                    block_id=config.block_id if config else None, queue_id=config.queue_id if config else None,
                    ideas_queue_id=ideas.queue_id if ideas else None,
                    can_configure=system_editor, can_manage_staff=manager, can_triage=staff,
                    staff_user_ids=[row.user_id for row in session.query(SupportStaffORM).filter_by(active=True)] if manager else [])


class Versioned(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(..., strict=True, ge=1)


class Configure(Versioned):
    block_id: str


class Staff(Versioned):
    user_ids: list[int] = Field(default_factory=list, max_length=100)


class PendingUpdate(Versioned):
    title: str | None = Field(default=None, min_length=1, max_length=240)
    body: str | None = Field(default=None, min_length=1, max_length=16000)
    withdraw: bool = False


class DiagnosticEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["navigation", "action", "api", "error"]
    at: int = Field(ge=0)
    code: str = Field(default="", max_length=120, pattern=r"^[A-Za-z0-9_.:\-]*$")
    route: str = Field(default="", max_length=240, pattern=r"^[/A-Za-z0-9_:\-]*$")
    method: Literal["", "GET", "POST", "PUT", "PATCH", "DELETE"] = ""
    status: int | None = Field(default=None, ge=0, le=599)


class ScreenState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    active_tab: Literal["", "analytics", "history", "comments", "attachments", "tasks", "summary", "participants", "sources"] = ""
    open_layers: list[Literal["dialog", "popover", "menu"]] = Field(default_factory=list, max_length=10)
    filters: list[Literal["status", "priority", "task_type", "mine", "queue", "block", "event", "search", "season", "type"]] = Field(default_factory=list, max_length=10)


class Diagnostics(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = Field(default="local", max_length=80, pattern=r"^[A-Za-z0-9_.:\-]*$")
    route: str = Field(default="/", max_length=240, pattern=r"^[/A-Za-z0-9_:\-]*$")
    width: int = Field(default=0, ge=0, le=20000)
    height: int = Field(default=0, ge=0, le=20000)
    events: list[DiagnosticEvent] = Field(default_factory=list, max_length=100)
    screen: ScreenState = Field(default_factory=ScreenState)


class FeedbackIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["bug", "feature"]
    title: str = Field(min_length=1, max_length=240)
    body: str = Field(min_length=1, max_length=16000)
    contact: str | None = Field(default=None, max_length=300)
    idempotency_key: str
    diagnostics: Diagnostics | None = None
    screenshot: str | None = Field(default=None, max_length=2800000)
    screenshots: list[Annotated[str, Field(min_length=1, max_length=2800000)]] = Field(default_factory=list, max_length=4)

    @field_validator("idempotency_key")
    @classmethod
    def uuid_key(cls, value):
        try:
            return str(uuid.UUID(value))
        except (ValueError, TypeError, AttributeError):
            raise ValueError("A UUID idempotency key is required")

    @field_validator("screenshot")
    @classmethod
    def screenshot_png(cls, value):
        if not value:
            return None
        if value.startswith("data:image/png;base64,"):
            value = value.split(",", 1)[1]
        try:
            raw = base64.b64decode(value, validate=True)
        except Exception:
            raise ValueError("Invalid PNG screenshot")
        if len(raw) < 24 or len(raw) > 2 * 1024 * 1024 or raw[:8] != b"\x89PNG\r\n\x1a\n" or raw[12:16] != b"IHDR":
            raise ValueError("PNG screenshot up to 2 MiB required")
        width, height = struct.unpack(">II", raw[16:24])
        if not 0 < width <= 8000 or not 0 < height <= 8000:
            raise ValueError("Screenshot dimensions must not exceed 8000 pixels")
        import zlib
        offset, image_data, seen_header, ended = 8, bytearray(), False, False
        while offset < len(raw):
            if offset + 12 > len(raw):
                raise ValueError("Truncated PNG chunk")
            length = struct.unpack(">I", raw[offset:offset + 4])[0]
            kind = raw[offset + 4:offset + 8]
            end = offset + 12 + length
            if end > len(raw) or not kind.isalpha():
                raise ValueError("Invalid PNG chunk")
            data = raw[offset + 8:end - 4]
            checksum = struct.unpack(">I", raw[end - 4:end])[0]
            if zlib.crc32(kind + data) & 0xffffffff != checksum:
                raise ValueError("Invalid PNG checksum")
            if not seen_header:
                if kind != b"IHDR" or length != 13:
                    raise ValueError("PNG header required")
                seen_header = True
            elif kind == b"IHDR":
                raise ValueError("Duplicate PNG header")
            if kind == b"IDAT":
                image_data.extend(data)
            if kind == b"IEND":
                if length or end != len(raw):
                    raise ValueError("Invalid PNG ending")
                ended = True
            offset = end
        if not ended or not image_data:
            raise ValueError("Incomplete PNG image")
        try:
            inflater = zlib.decompressobj()
            pixels = inflater.decompress(image_data, 64 * 1024 * 1024 + 1)
            if len(pixels) > 64 * 1024 * 1024 or not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
                raise ValueError("PNG image is too large or incomplete")
        except zlib.error as error:
            raise ValueError("Invalid PNG image data") from error
        return base64.b64encode(raw).decode("ascii")

    @model_validator(mode="after")
    def screenshot_collection(self):
        if self.screenshot and self.screenshots:
            raise ValueError("Use either screenshot or screenshots")
        # Bound the entire request before inflating the contents of any new image.
        values = [value.removeprefix("data:image/png;base64,") for value in self.screenshots]
        if any(not value for value in values):
            raise ValueError("Empty screenshot")
        if sum(len(value) // 4 * 3 - (len(value) - len(value.rstrip("="))) for value in values) > 2 * 1024 * 1024:
            raise ValueError("All screenshots together must fit within 2 MiB")
        self.screenshots = [self.screenshot_png(value) for value in values]
        return self


class NoteIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    body: str = Field(min_length=1, max_length=8000)


class DeadlineIn(Command):
    expected_revision: int = Field(..., strict=True, ge=1)
    deadline_at: str | None = None


def configure(uid, payload):
    if not _system_editor(uid):
        raise Forbidden("Only the chair and deputies configure website support")
    with db._session() as session:
        meta = session.get(BlockMetaORM, payload.block_id)
        if not meta:
            raise InvalidInput("Choose an existing block by ID")
        from block_lifecycle import require_active
        require_active(session,meta.block_id)
        config = _config(session)
        if not config:
            config = SupportConfigORM(config_id=WEB_CONFIG, revision=1)
            session.add(config)
        version(config, payload.expected_revision)
        if config.block_id != meta.block_id or not config.queue_id:
            queue = session.get(TaskQueueORM, config.queue_id) if config.queue_id else None
            if not queue:
                if session.query(TaskQueueORM).filter_by(key="WEBSUPPORT").first():
                    raise Conflict("WEBSUPPORT key is already in use", "support_queue_key_conflict")
                queue = TaskQueueORM(queue_id="queue-" + str(uuid.uuid4()), name="WEBSUPPORT", key="WEBSUPPORT",
                                     scope_kind="block", scope_id=meta.legacy_name, owner_user_id=None,
                                     is_private=True, is_default=False, next_task_number=1, revision=1, created_at=now().isoformat())
                session.add(queue)
            else:
                queue.scope_kind = "block"
                queue.scope_id = meta.legacy_name
                queue.revision += 1
            before = config.block_id
            config.block_id, config.queue_id = meta.block_id, queue.queue_id
            config.revision += 1
            audit(session, "support", "configuration", uid, "Настройка поддержки сайта", {"block_id": before}, {"block_id": meta.block_id})
        session.flush()
        from queue_ownership import support_owner
        if not support_owner(session):
            raise InvalidInput("Нужен действующий мастер IT или председатель", "support_owner_required")
        session.commit()
    retry_pending()
    return context(uid)


def set_staff(uid, payload):
    with db._session() as session:
        config = _config(session)
        if not config:
            raise InvalidInput("Configure website support first")
        if uid not in _leaders(session,current_only=True) and not _system_editor(uid):
            raise Forbidden("Only support leaders may manage support staff")
        version(config, payload.expected_revision)
        selected = set(payload.user_ids)
        import service_account
        if any(isinstance(value, bool) or not _active(session, value) or service_account.refused(session, value) for value in selected):
            raise InvalidInput("Support staff must have active approved accounts")
        previous = {row.user_id for row in session.query(SupportStaffORM).filter_by(active=True)}
        for row in session.query(SupportStaffORM):
            row.active = row.user_id in selected
        for added in selected - previous:
            row = session.get(SupportStaffORM, added)
            if row:
                row.active = True
            else:
                session.add(SupportStaffORM(user_id=added, active=True, granted_by=uid, granted_at=now().isoformat()))
        if selected != previous:
            config.revision += 1
            audit(session, "support", "staff", uid, "Изменение сотрудников поддержки", {"user_ids": sorted(previous)}, {"user_ids": sorted(selected)})
        session.commit()
    return context(uid)


def provision_ideas_queue(uid):
    """Explicit, idempotent operator command. Never adopt another team's queue by key."""
    from database import TaskQueueKeyAliasORM
    from service_account import is_service_id

    with db.atomic(), db._session() as session:
        if not is_service_id(uid) or not _active(session, uid):
            raise Forbidden("The service account is required")
        existing = _config(session, IDEAS_CONFIG)
        if existing:
            if not _accepts_reports(session, existing):
                raise Conflict("The achievement queue configuration is unavailable")
            return existing.queue_id
        block = session.get(BlockORM, access.IT_BLOCK)
        meta = session.query(BlockMetaORM).filter_by(legacy_name=access.IT_BLOCK).one_or_none()
        if not block or not meta or meta.archived_at:
            raise InvalidInput("An active IT block is required")
        if (session.query(TaskQueueORM).filter_by(key=IDEAS_KEY).first()
                or session.get(TaskQueueKeyAliasORM, IDEAS_KEY)):
            raise Conflict("The achievement queue key is already in use", "queue_key_conflict")
        from queue_ownership import support_owner
        candidate = support_owner(session)
        if not candidate:
            raise InvalidInput("Нужен действующий мастер IT или председатель", "support_owner_required")
        queue = TaskQueueORM(queue_id="queue-" + str(uuid.uuid4()), name="Предложения ачивок",
                             key=IDEAS_KEY, scope_kind="block", scope_id=block.name,
                             owner_user_id=candidate[0], is_private=True, is_default=False,
                             next_task_number=1, revision=1, created_at=now().isoformat())
        session.add(queue)
        session.flush()
        session.add(SupportConfigORM(config_id=IDEAS_CONFIG, block_id=meta.block_id,
                                     queue_id=queue.queue_id, revision=1))
        audit(session, "support", "achievement_ideas", uid, "Создание очереди предложений ачивок",
              {}, {"block_id": meta.block_id, "queue_id": queue.queue_id})
        return queue.queue_id


def _accepts_reports(session, config):
    from queue_ownership import support_owner
    if not config or not config.queue_id or not config.block_id:
        return False
    meta = session.get(BlockMetaORM,config.block_id)
    queue = session.get(TaskQueueORM,config.queue_id)
    return bool(meta and not meta.archived_at and queue and not queue.deleted_at and support_owner(session)
                and (config.config_id != IDEAS_CONFIG or
                     (queue.key == IDEAS_KEY and queue.is_private and queue.scope_kind == "block"
                      and queue.scope_id == meta.legacy_name)))


def _auto_assign_report_task(session, task, meta, *, suggestion=False):
    from database import _user_to_ref_dc
    from task_roster import add_initial_assignee
    from tracker_collaboration import add_mention_comment

    uid = (settings.ACHIEVEMENT_IDEAS_ASSIGNEE_USER_ID if suggestion
           else settings.SUPPORT_DEFAULT_ASSIGNEE_USER_ID)
    if uid is None or not is_staff(session, uid):
        return
    user = session.get(UserORM, uid)
    if user.is_service:
        return
    sender = session.query(UserORM.user_id).filter_by(is_service=True, account_state="active", banned=False).scalar()
    if sender is None:
        return
    assignment_id = add_initial_assignee(session, task.task_id, uid, task.created_at)
    meta.public_statuses_json = json.dumps({assignment_id: "open"})
    meta.public_revisions_json = json.dumps({assignment_id: 1})
    display_name = " ".join(_user_to_ref_dc(user).display_name.split())
    label = re.sub(r"([\[\]\\])", r"\\\1", display_name)
    message = ("посмотри новое предложение ачивки." if suggestion
               else "создан новый запрос в поддержку, обрати внимание.")
    add_mention_comment(session, task, sender, f"[{label}](/contacts/{uid}), {message}", [uid])


def _task_for_report(session, report):
    if report.task_id:
        return
    suggestion = report.kind == IDEA_KIND
    config = _config(session, IDEAS_CONFIG if suggestion else WEB_CONFIG)
    queue = session.get(TaskQueueORM, config.queue_id) if config and config.queue_id else None
    if not queue or not _accepts_reports(session,config):
        return
    creator = report.user_id
    if creator is None:
        if not config.system_user_id or session.get(UserORM, config.system_user_id) is None:
            user = UserORM(hashed_password="!", kkr_score=0, group_number="", blocks="", banned=True,
                           super_user=False, admin=False, pgas_admin=False, account_state="archived")
            session.add(user)
            session.flush()
            config.system_user_id = user.user_id
        name_system_user(session, config.system_user_id)
        creator = config.system_user_id
    task_id = "task-" + str(uuid.uuid4())
    task = TaskORM(task_id=task_id, season_id=None, scope_kind="queue", scope_id=queue.queue_id,
                   title=report.title, description_json=json.dumps({"format": "markdown", "body": report.body}, ensure_ascii=False),
                   deadline_at=None, assigned_at=report.created_at, created_by_user_id=creator,
                   created_at=report.created_at, criteria_json="{}", revision=1)
    session.add(task)
    meta = TaskTrackerORM(task_id=task_id, queue_id=queue.queue_id, queue_number=queue.next_task_number,
                              status="assigned", roster_initialized=True, assessment_revision=1,
                              public_statuses_json="{}", public_revisions_json="{}", files_json="[]",
                              public_updated_at=report.created_at, task_type="task", priority="normal")
    session.add(meta)
    queue.next_task_number += 1
    report.task_id, report.state = task_id, "linked"
    report.attempts += 1
    session.flush()
    _auto_assign_report_task(session, task, meta, suggestion=suggestion)


def _pending_reports(session):
    kinds = []
    if _accepts_reports(session, _config(session)):
        kinds.extend(("bug", "feature"))
    if _accepts_reports(session, _config(session, IDEAS_CONFIG)):
        kinds.append(IDEA_KIND)
    return session.query(FeedbackORM).filter(FeedbackORM.state == "pending", FeedbackORM.kind.in_(kinds))


def _outbox_due(session):
    """Whether retry_pending has anything to change; a read, no write lock."""
    from sqlalchemy import or_
    cutoff = now().isoformat()
    return bool(
        session.query(FeedbackORM.report_id).filter(FeedbackORM.diagnostics_expires_at <= cutoff, or_(
            FeedbackORM.diagnostics_json.isnot(None), FeedbackORM.screenshot.isnot(None), FeedbackORM.contact.isnot(None))).first()
        or _pending_reports(session).with_entities(FeedbackORM.report_id).first()
        or session.query(FeedbackRateORM.key).filter(FeedbackRateORM.window < int(now().timestamp()) // 60 - 1440).first())


def retry_pending():
    """Bounded internal outbox; no remote service, artificial season or deadline."""
    # The worker runs this every 30 s: an idle outbox opens no write transaction.
    with db.atomic(write=False):
        with db._session() as session:
            if not _outbox_due(session):
                return
    with db.atomic():
        with db._session() as session:
            cutoff = now().isoformat()
            expired = session.query(FeedbackORM.report_id).filter(FeedbackORM.diagnostics_expires_at <= cutoff)
            session.query(FeedbackImageORM).filter(FeedbackImageORM.report_id.in_(expired)).delete(synchronize_session=False)
            session.query(FeedbackORM).filter(FeedbackORM.diagnostics_expires_at <= cutoff).update(
                {FeedbackORM.diagnostics_json: None, FeedbackORM.screenshot: None, FeedbackORM.contact: None}, synchronize_session=False)
            pending = _pending_reports(session).order_by(FeedbackORM.attempts, FeedbackORM.created_at).limit(25).all()
            for report in pending:
                # Advance outside the savepoint: a failing report must yield to later reports.
                report.attempts += 1
                session.flush()
                try:
                    with session.begin_nested():
                        _task_for_report(session, report)
                except Exception:
                    # This report stays pending; another report must still be processed.
                    continue
            session.query(FeedbackRateORM).filter(FeedbackRateORM.window < int(now().timestamp()) // 60 - 1440).delete(synchronize_session=False)
            session.commit()


_RATE_SALT = secrets.token_bytes(32)


SYSTEM_USER_NAME = "Обращение без входа"


def name_system_user(session, user_id):
    """The author of anonymous tickets reads as what it is, not «Участник 89» (GL-30). The
    account stays archived and banned: it never signs in or appears in the directory."""
    from database import ContactInfoORM
    if user_id is not None and session.get(ContactInfoORM, user_id) is None:
        session.add(ContactInfoORM(user_id=user_id, kkr_name=SYSTEM_USER_NAME, group_number="", location="", blocks="",
                                   phone="", vk="", tg="", email=f"support-anonymous-{user_id}@system.invalid",
                                   budget=False, in_profcom=False))
        session.flush()


def create_feedback(uid, payload, client_host, *, achievement_idea=False):
    with db._session() as session:
        uid = uid if _active(session, uid) else None
        if achievement_idea and uid is None:
            raise Forbidden("An active account is required to suggest an achievement")
        # Only the collection route can choose this kind. Preserve it across edits and retries.
        kind = IDEA_KIND if achievement_idea else payload.kind
        # Preserve the digest of requests sent by the one-image client.
        digest = hashlib.sha256(payload.model_dump_json(exclude=None if payload.screenshots else {"screenshots"}).encode()).hexdigest()
        previous = session.query(FeedbackORM).filter_by(idempotency_key=payload.idempotency_key).first()
        if previous:
            if previous.user_id != uid or previous.request_hash != digest or previous.kind != kind:
                raise Conflict("Idempotency key has already been used", "feedback_duplicate_key")
            return receipt(session, previous)
        window = int(now().timestamp()) // 60
        key = hashlib.sha256(_RATE_SALT + (str(uid) if uid else client_host).encode()).hexdigest()
        rate = session.get(FeedbackRateORM, key)
        if not rate:
            rate = FeedbackRateORM(key=key, window=window, count=0)
            session.add(rate)
        if rate.window != window:
            rate.window, rate.count = window, 0
        if rate.count >= 10:
            raise HTTPException(429, "Too many feedback reports; try again later", headers={"Retry-After": "60"})
        rate.count += 1
        report = FeedbackORM(report_id="feedback-" + str(uuid.uuid4()), user_id=uid, kind=kind,
                             title=payload.title, body=payload.body, contact=payload.contact,
                             diagnostics_json=payload.diagnostics.model_dump_json() if payload.diagnostics else None,
                             screenshot=payload.screenshots[0] if payload.screenshots else payload.screenshot,
                             idempotency_key=payload.idempotency_key, request_hash=digest,
                             created_at=now().isoformat(), diagnostics_expires_at=(now() + timedelta(days=90)).isoformat(),
                             state="pending", revision=1, attempts=0)
        session.add(report)
        session.flush()
        session.add_all(FeedbackImageORM(report_id=report.report_id, position=index, image=image)
                        for index, image in enumerate(payload.screenshots[1:], 1))
        # A failed ticket creation must not erase the report. Retry uses its stable ID.
        try:
            with session.begin_nested():
                _task_for_report(session, report)
        except Exception:
            report.state = "pending"
            report.task_id = None
        session.commit()
        return receipt(session, report)


def receipt(session, report, known=None):
    """``known`` = (tasks, tracker rows) by task_id that _receipts read for a list."""
    if known is not None:
        task = known[0].get(report.task_id) if report.task_id else None
        meta = known[1].get(report.task_id) if task else None
    else:
        task = session.get(TaskORM, report.task_id) if report.task_id else None
        meta = session.query(TaskTrackerORM).filter_by(task_id=report.task_id).first() if task else None
    prefix = IDEAS_KEY if report.kind == IDEA_KIND else "WEBSUPPORT"
    return dict(report_id=report.report_id, state=report.state, kind=report.kind, revision=report.revision,
                task_id=report.task_id, task_key=f"{prefix}-{meta.queue_number}" if meta else None,
                diagnostics_expires_at=report.diagnostics_expires_at)


def _receipts(session, rows):
    """receipt() of listed reports: their tasks and (unique) tracker rows in two IN reads."""
    ids = list(dict.fromkeys(row.task_id for row in rows if row.task_id))
    tasks, trackers = {}, {}
    for index in range(0, len(ids), 500):
        batch = ids[index:index + 500]
        tasks.update((task.task_id, task) for task in session.query(TaskORM).filter(TaskORM.task_id.in_(batch)))
        trackers.update((meta.task_id, meta) for meta in session.query(TaskTrackerORM).filter(TaskTrackerORM.task_id.in_(batch)))
    return [receipt(session, row, known=(tasks, trackers)) for row in rows]


def _report_page(session, cursor):
    """GET /support/reports' keyset page in SQL, without screenshots or diagnostics.

    Newest first by (created_at, report_id), as cursor_page sorts them (report_id
    is unique, text compares by code point in both). A cursor that is not the
    two strings this list issues keeps the original in-memory path and errors.
    """
    from api_contract import PAGE_SIZE, cursor_page
    from sqlalchemy import and_, or_
    from sqlalchemy.orm import defer
    key = lambda row: (row.created_at, row.report_id)
    reports = session.query(FeedbackORM).filter(FeedbackORM.kind != IDEA_KIND)
    last = None
    if cursor is not None:
        try:
            last = json.loads(base64.urlsafe_b64decode(cursor.encode("ascii")))
        except (ValueError, TypeError, UnicodeError):
            last = None
        if not (isinstance(last, list) and len(last) == 2 and all(isinstance(v, str) for v in last)):
            return cursor_page(reports.all(), key, cursor, descending=True)
    query = reports.options(defer(FeedbackORM.screenshot), defer(FeedbackORM.diagnostics_json))
    if last is not None:
        query = query.filter(or_(FeedbackORM.created_at < last[0],
                                 and_(FeedbackORM.created_at == last[0], FeedbackORM.report_id < last[1])))
    rows = query.order_by(FeedbackORM.created_at.desc(), FeedbackORM.report_id.desc()).limit(PAGE_SIZE + 1).all()
    return cursor_page(rows, key, cursor, descending=True)


def _staff_required(session, uid):
    if not is_staff(session, uid):
        raise Forbidden("Support staff access required")


def register_routes(router):
    from auth import get_current_user
    @router.get("/support/context")
    def support_context(cur=Depends(get_current_user)):
        return context(cur.user_id)

    @router.put("/support/settings")
    def support_settings(payload: Configure, cur=Depends(get_current_user)):
        return configure(cur.user_id, payload)

    @router.put("/support/staff")
    def support_staff(payload: Staff, cur=Depends(get_current_user)):
        return set_staff(cur.user_id, payload)

    @router.get("/feedback/mine")
    def my_reports(cur=Depends(get_current_user)):
        with db._session() as session:
            from sqlalchemy.orm import defer
            rows = session.query(FeedbackORM).options(defer(FeedbackORM.screenshot), defer(FeedbackORM.diagnostics_json)).filter_by(
                user_id=cur.user_id).order_by(FeedbackORM.created_at.desc()).all()
            return dict(items=[dict(**r, title=row.title, body=row.body, created_at=row.created_at)
                               for row, r in zip(rows, _receipts(session, rows))], next_cursor=None)

    @router.patch("/feedback/{report_id}")
    def pending_update(report_id: str, payload: PendingUpdate, cur=Depends(get_current_user)):
        with db._session() as session:
            report = session.get(FeedbackORM, report_id)
            if not report or report.user_id != cur.user_id:
                raise NotFound("Feedback report not found")
            version(report, payload.expected_revision)
            if report.state != "pending" or report.task_id:
                raise Conflict("Continue the discussion or withdraw through the linked ticket")
            if report.kind == IDEA_KIND:
                if payload.title is not None and len(payload.title.strip()) > IDEA_TITLE_LIMIT:
                    raise InvalidInput(f"Название идеи не длиннее {IDEA_TITLE_LIMIT} символов")
                if payload.body is not None and len(payload.body.strip()) > IDEA_BODY_LIMIT:
                    raise InvalidInput(f"Описание идеи не длиннее {IDEA_BODY_LIMIT} символов")
            before = {"title": report.title, "body": report.body, "state": report.state}
            if payload.title is not None:
                if not payload.title.strip(): raise InvalidInput("Feedback title is required")
                report.title = payload.title.strip()
            if payload.body is not None:
                if not payload.body.strip(): raise InvalidInput("Feedback description is required")
                report.body = payload.body.strip()
            if payload.withdraw:
                report.state = "withdrawn"
            report.revision += 1
            audit(session, "feedback", report_id, cur.user_id, "Feedback updated before linking", before,
                  {"title": report.title, "body": report.body, "state": report.state})
            session.commit()
            return receipt(session, report)

    @router.post("/feedback")
    def feedback(request: Request, payload: FeedbackIn):
        from auth import get_current_user_optional
        cur = get_current_user_optional(request)
        uid = cur.user_id if cur and not cur.must_change_password else None
        return create_feedback(uid, payload, request.client.host if request.client else "unknown")

    @router.get("/support/reports")
    def reports(cursor: str | None = None, cur=Depends(get_current_user)):
        with db._session() as session:
            _staff_required(session, cur.user_id)
            page = _report_page(session, cursor)
            return dict(items=[dict(**r, title=row.title, body=row.body, contact=row.contact, created_at=row.created_at)
                               for row, r in zip(page.items, _receipts(session, page.items))], next_cursor=page.next_cursor)

    @router.get("/support/tasks/{task_id}")
    def task_context(task_id: str, cur=Depends(get_current_user)):
        with db._session() as session:
            report = session.query(FeedbackORM).options(defer(FeedbackORM.screenshot), defer(FeedbackORM.diagnostics_json)).filter_by(task_id=task_id).first()
            if not report or not (owns_task(session, task_id, cur.user_id) or is_staff(session, cur.user_id)):
                raise NotFound("Support report not found")
            staff = is_staff(session, cur.user_id)
            expired = report.diagnostics_expires_at <= now().isoformat()
            screenshot_count = 0
            if staff and not expired:
                first = session.query(FeedbackORM.screenshot.isnot(None)).filter_by(report_id=report.report_id).scalar()
                if first:
                    screenshot_count = 1 + session.query(FeedbackImageORM.position).filter_by(report_id=report.report_id).count()
            return dict(
                **receipt(session, report),
                can_triage=staff,
                diagnostics_expired=expired,
                diagnostics=json.loads(report.diagnostics_json)
                if staff and not expired and report.diagnostics_json
                else None,
                has_screenshot=bool(screenshot_count),
                screenshot_count=screenshot_count,
                notes=[
                    dict(note_id=note.note_id, body=note.body, created_at=note.created_at)
                    for note in session.query(SupportNoteORM)
                    .filter_by(report_id=report.report_id)
                    .order_by(SupportNoteORM.created_at)
                ]
                if staff
                else [],
            )

    @router.post("/support/tasks/{task_id}/notes")
    def add_note(task_id: str, payload: NoteIn, cur=Depends(get_current_user)):
        with db._session() as session:
            _staff_required(session, cur.user_id)
            report = session.query(FeedbackORM).filter_by(task_id=task_id).first()
            if not report:
                raise NotFound("Support report not found")
            note = SupportNoteORM(note_id="note-" + str(uuid.uuid4()), report_id=report.report_id, author_user_id=cur.user_id,
                                  body=payload.body, created_at=now().isoformat())
            session.add(note)
            session.commit()
            return dict(note_id=note.note_id, body=note.body, created_at=note.created_at)

    @router.put("/support/tasks/{task_id}/deadline")
    def deadline(task_id: str, payload: DeadlineIn, cur=Depends(get_current_user)):
        from participation import dt
        with db._session() as session:
            _staff_required(session, cur.user_id)
            report = session.query(FeedbackORM).filter_by(task_id=task_id).first()
            task = session.get(TaskORM, task_id)
            if not report or not task:
                raise NotFound("Support report not found")
            version(task, payload.expected_revision)
            if payload.deadline_at and dt(payload.deadline_at) < dt(task.assigned_at):
                raise InvalidInput("Deadline must not precede task creation")
            if task.deadline_at != payload.deadline_at:
                task.deadline_at = payload.deadline_at
                task.revision += 1
            session.commit()
            return dict(revision=task.revision, deadline_at=task.deadline_at)

    @router.get("/support/tasks/{task_id}/screenshot")
    def screenshot(task_id: str, index: int = Query(0, ge=0, lt=4), cur=Depends(get_current_user)):
        with db._session() as session:
            _staff_required(session, cur.user_id)
            report = session.query(FeedbackORM).options(defer(FeedbackORM.screenshot), defer(FeedbackORM.diagnostics_json)).filter_by(task_id=task_id).first()
            if not report or report.diagnostics_expires_at <= now().isoformat():
                raise NotFound("Screenshot not found")
            image = report.screenshot if index == 0 else session.query(FeedbackImageORM.image).filter_by(report_id=report.report_id, position=index).scalar()
            if not image:
                raise NotFound("Screenshot not found")
            return Response(base64.b64decode(image), media_type="image/png", headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


def register_worker(app):
    import asyncio
    import logging
    running = {}

    async def run():
        next_session_cleanup = 0.0
        while True:
            try:
                await asyncio.to_thread(retry_pending)
                from material_retention import purge_expired
                await asyncio.to_thread(purge_expired, dry_run=False)
                loop_time = asyncio.get_running_loop().time()
                if loop_time >= next_session_cleanup:
                    from browser_sessions import purge_expired as purge_browser_sessions
                    await asyncio.to_thread(purge_browser_sessions)
                    next_session_cleanup = loop_time + 3600
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.getLogger(__name__).warning("Support retry is deferred")
            await asyncio.sleep(30)

    async def start():
        loop = asyncio.get_running_loop()
        running[id(loop)] = asyncio.create_task(run())

    async def stop():
        task = running.pop(id(asyncio.get_running_loop()), None)
        if task:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    app.add_event_handler("startup", start)
    app.add_event_handler("shutdown", stop)
