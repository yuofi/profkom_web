from __future__ import annotations

from errors import Conflict, Forbidden, InvalidInput, NotFound, revision_conflict, season_closed
import atexit
import os
import json
import logging
import asyncio
import sqlite3
import time
from weakref import WeakKeyDictionary
from anyio import to_thread
from contextvars import ContextVar
from contextlib import contextmanager, asynccontextmanager
import math
import uuid
from datetime import datetime, timezone, timedelta
from typing import List, Optional

from sqlalchemy import Index, UniqueConstraint, Boolean, Column, Float, ForeignKey, Integer, String, Text, create_engine, event, func, or_, text
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import Session, declarative_base, relationship, sessionmaker, joinedload

from models import (
    AssignmentPublic as AssignmentPublicDC,
    AssessmentInputs as AssessmentInputsDC,
    Block as BlockDC,
    CalculatedContribution as CalculatedContributionDC,
    Comment as CommentDC,
    ContactInfo as ContactInfoDC,
    Criteria as CriteriaDC,
    Event as EventDC,
    FileRecord as FileRecordDC,
    FileRef as FileRefDC,
    Guide as GuideDC,
    Leader as LeaderDC,
    Leadership as LeadershipDC,
    MasterBonus as MasterBonusDC,
    MasterBonusBasisItem as MasterBonusBasisItemDC,
    Meeting as MeetingDC,
    Merit as MeritDC,
    Notification as NotificationDC,
    PgasEntry as PgasEntryDC,
    Report as ReportDC,
    ReportSeries as ReportSeriesDC,
    ReportVersion as ReportVersionDC,
    RichText as RichTextDC,
    RoleAssignment as RoleAssignmentDC,
    ScopeRef as ScopeRefDC,
    Season as SeasonDC,
    SeasonCorrectionResult as SeasonCorrectionResultDC,
    SeasonSummary as SeasonSummaryDC,
    Subevent as SubeventDC,
    Submission as SubmissionDC,
    SummaryRow as SummaryRowDC,
    SummaryRowBlock as SummaryRowBlockDC,
    SummaryRowSourceScore as SummaryRowSourceScoreDC,
    TaskInputs as TaskInputsDC,
    TaskPublic as TaskPublicDC,
    UnresolvedAssignment as UnresolvedAssignmentDC,
    User as UserDC,
    UserRef as UserRefDC,
)
from settings import settings
from identity import participant_id as accounting_participant_id
from read_context import cached, cached_current, invalidate as invalidate_reads, memoized, read_scope, install_engine, hold_identities

DATABASE_URL = "sqlite:///" + settings.DATABASE_PATH

POOL_SIZE, POOL_OVERFLOW = 5, 10
engine = create_engine(DATABASE_URL, future=True, connect_args={"timeout": 30}, pool_size=POOL_SIZE, max_overflow=POOL_OVERFLOW)
install_engine(engine)
# Each HTTP request holds one connection for its unit of work. Requests beyond this many
# wait for a slot on the loop instead of for a connection, which would block the loop the
# holders need to commit and give theirs back. Two connections stay for work outside them.
HTTP_UNITS = POOL_SIZE + POOL_OVERFLOW - 2
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)


@event.listens_for(engine, "connect")
def _sqlite_journal(dbapi_connection, _record):
    """SQLITE_JOURNAL_MODE=WAL with synchronous=FULL (PB-31): readers and the writer no
    longer wait for each other, and every acknowledged commit survives a crash or power
    loss, as with the rollback journal. WAL is opt-in: on a server backend/.env names it in
    a separately approved step (DEPLOY.md, section 7). The first connection converts an
    existing database, the mode is stored in the file; without the setting it keeps or
    returns to the rollback journal once no other connection is open. Through the DBAPI
    cursor: a driver statement would end read_context's memo. Writes keep BEGIN IMMEDIATE
    (Database.atomic)."""
    cursor = dbapi_connection.cursor()
    try:
        try:
            mode = cursor.execute(f"PRAGMA journal_mode={settings.SQLITE_JOURNAL_MODE}").fetchone()[0]
        except sqlite3.OperationalError as error:
            # Another connection holds the database: this one works in the stored mode
            # and the next new connection tries again.
            mode = f"unchanged ({error})"
        cursor.execute("PRAGMA synchronous=FULL")
    finally:
        cursor.close()
    if mode != settings.SQLITE_JOURNAL_MODE.lower():
        logging.getLogger("profkom.database").warning("SQLite journal mode is not %s: %s", settings.SQLITE_JOURNAL_MODE, mode)


# A script that ends leaves a self-contained database (PB-31): the last connection to close
# copies -wal into the file and removes -wal/-shm. Without it the interpreter exits with pooled
# connections open and SQLite keeps -wal for the next start. The server: main.py, on shutdown.
atexit.register(engine.dispose)


# The five KKR criteria documented in docs/architecture/kkr.md:
# key, label and multiplier, in the table's order and wording. The formula, the stored defaults, the
# readers, the export and history read this table; the frontend names them the same
# (frontend/src/utils/kkrCriteria.ts). A key the table does not name is ignored, so a stored record
# with one scores as if it were absent.
KKR_CRITERIA_TABLE = (
    ("unique", "Задача уникальная", 1.2),
    ("in_person", "Требует очного присутствия", 1.2),
    ("creative", "Задача требует творческого подхода", 1.3),
    ("external_communication", "Требует общения с администрацией или людьми вне вуза", 1.1),
    ("fixed_time", "Выполняется в определённое время", 1.1),
)
KKR_CRITERIA = {key: label for key, label, _ in KKR_CRITERIA_TABLE}
KKR_FACTORS = {key: factor for key, _, factor in KKR_CRITERIA_TABLE}
NO_CRITERIA_JSON = json.dumps(dict.fromkeys(KKR_CRITERIA, False), separators=(",", ":"))


def criteria_flags(stored) -> dict:
    """Every criterion as a boolean, in table order, from stored criteria JSON or a dict.
    A key the record lacks is False; an unknown key or unreadable JSON is ignored."""
    if stored is None or isinstance(stored, str):
        try:
            stored = json.loads(stored or "{}")
        except ValueError:
            stored = {}
    if not isinstance(stored, dict):
        stored = {}
    return {key: bool(stored.get(key, False)) for key in KKR_CRITERIA}


Base = declarative_base()


class UserORM(Base):
    __tablename__ = "users"

    user_id = Column(Integer, primary_key=True, autoincrement=True)
    hashed_password = Column(String, nullable=False, default="")
    kkr_score = Column(Integer, nullable=False)
    group_number = Column(String, nullable=False)
    blocks = Column(String, nullable=False)
    banned = Column(Boolean, default=False, nullable=False)
    super_user = Column(Boolean, default=False, nullable=False)
    admin = Column(Boolean, default=False, nullable=False)
    pgas_admin = Column(Boolean, default=False, nullable=False, server_default="0")
    events_roles = Column(Text, nullable=False, default="[]", server_default="[]")
    photo_url = Column(String, nullable=True)
    account_state = Column(String, nullable=False, default="active", server_default="active")
    category = Column(String, nullable=False, default="junior", server_default="junior")
    session_version = Column(Integer, nullable=False, default=0, server_default="0")
    # A temporary password from the chair or a deputy must be changed before any work (АВ-52)
    must_change_password = Column(Boolean, default=False, nullable=False, server_default="0")
    # Copy of the HereBot VK link state (bot_models.BotLinkORM), NULL for none: the access gate
    # and /api/session read it from this row without another query (BOT_API.md, stage 2).
    bot_link_state = Column(String, nullable=True)
    # The one service (root) account (service_account.py): written only by its startup step,
    # never by registration, profile edits or imports; at most one row (ux_users_service).
    is_service = Column(Boolean, default=False, nullable=False, server_default="0")

    contact = relationship("ContactInfoORM", back_populates="user", uselist=False)


class ContactInfoORM(Base):
    __tablename__ = "contact_info"

    user_id = Column(Integer, ForeignKey("users.user_id"), primary_key=True)
    surname = Column(String, nullable=False, default="")
    name = Column(String, nullable=False, default="")
    patronymic = Column(String, nullable=False, default="")
    kkr_name = Column(String, nullable=False)
    group_number = Column(String, nullable=False)
    location = Column(String, nullable=False)
    blocks = Column(String, nullable=False)
    phone = Column(String, nullable=False)
    vk = Column(String, nullable=False)
    tg = Column(String, nullable=False)
    email = Column(String, nullable=False, unique=True, index=True)
    budget = Column(Boolean, nullable=False)
    gender = Column(String, nullable=False, default="unspecified", server_default="unspecified")
    in_profcom = Column(Boolean, nullable=False)

    user = relationship("UserORM", back_populates="contact")


class GuideORM(Base):
    __tablename__ = "guides"

    guide_id = Column(Integer, primary_key=True, autoincrement=True)
    title = Column(String, nullable=False)
    owner_block = Column(String, nullable=False)
    text = Column(Text, nullable=False)
    description = Column(String, nullable=False, default="")
    original_link = Column(String, nullable=True)


class BlockORM(Base):
    __tablename__ = "block"

    name = Column(String, primary_key=True)
    master = Column(String, nullable=False)
    hr = Column(String, nullable=False, default="")
    cnt_of_human = Column(Integer, nullable=False, default=0)
    arr_of_human = Column(Text, nullable=False, default="[]")
    is_hr = Column(Boolean, default=False, nullable=False, server_default="0")
    master_user_id = Column(Integer, nullable=True)


class PgasEntryORM(Base):
    __tablename__ = "pgas_entries"

    entry_id = Column(Integer, primary_key=True, autoincrement=True)
    title = Column(String, nullable=False)
    year = Column(Integer, nullable=False, default=0)
    file_url = Column(String, nullable=False)
    file_name = Column(String, nullable=False, default="")
    file_type = Column(String, nullable=False, default="")
    created_at = Column(String, nullable=False, default="")
    uploaded_by = Column(Integer, ForeignKey("users.user_id"), nullable=True)
    half_year = Column(Integer, nullable=True)
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class RefreshTokenORM(Base):
    __tablename__ = "refresh_tokens"

    token = Column(String, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)
    expires_at = Column(String, nullable=False)


class BrowserSessionORM(Base):
    __tablename__ = "browser_sessions"

    token_hash = Column(String(64), primary_key=True)
    context_id = Column(String(24), nullable=False)
    user_id = Column(Integer, ForeignKey("users.user_id", ondelete="CASCADE"), nullable=False, index=True)
    session_version = Column(Integer, nullable=False)
    created_at = Column(Float, nullable=False)
    expires_at = Column(Float, nullable=False, index=True)


def delete_user_credentials(session, user_id: int) -> None:
    for model in (RefreshTokenORM, BrowserSessionORM):
        session.query(model).filter_by(user_id=user_id).delete(synchronize_session=False)


class ExternalIdentityORM(Base):
    __tablename__ = "external_identities"
    subject = Column(String, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, unique=True)
    vk_avatar_import_attempted_at = Column(String, nullable=True)


class LeadershipORM(Base):
    __tablename__ = "leadership"

    id = Column(Integer, primary_key=True, default=1)
    chair_user_id = Column(Integer, nullable=True)
    deputies_json = Column(Text, nullable=False, default="[]", server_default="[]")
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class RoleAssignmentORM(Base):
    __tablename__ = "role_assignments"

    role_assignment_id = Column(String, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    role = Column(String, nullable=False)
    scope_kind = Column(String, nullable=False)
    scope_id = Column(String, nullable=True)
    principal_assignment_id = Column(String, nullable=True)
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class SeasonORM(Base):
    __tablename__ = "seasons"

    season_id = Column(String, primary_key=True)
    title = Column(String, nullable=False)
    sequence_number = Column(Integer, nullable=False, unique=True)
    previous_season_id = Column(String, nullable=True)
    type = Column(String, nullable=False, default="winter_spring")
    starts_at = Column(String, nullable=False, default="")
    ends_at = Column(String, nullable=False, default="")
    state = Column(String, nullable=False, default="planned")
    is_current = Column(Boolean, nullable=False, default=False)
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class ReportSeriesORM(Base):
    __tablename__ = "report_series"

    series_id = Column(String, primary_key=True)
    owner_kind = Column(String, nullable=False)  # "event" | "subevent"
    title = Column(String, nullable=False)
    parent_series_id = Column(String, nullable=True)


class EventORM(Base):
    __tablename__ = "events"

    event_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    title = Column(String, nullable=False)
    description = Column(Text, nullable=False, default="")
    report_series_id = Column(String, nullable=False)
    starts_at = Column(String, nullable=True)
    ends_at = Column(String, nullable=True)
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class SubeventORM(Base):
    __tablename__ = "subevents"

    subevent_id = Column(String, primary_key=True)
    event_id = Column(String, ForeignKey("events.event_id"), nullable=False, index=True)
    title = Column(String, nullable=False)
    description = Column(Text, nullable=False, default="")
    report_series_id = Column(String, nullable=False)
    organizer_user_ids_json = Column(Text, nullable=False, default="[]", server_default="[]")
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class MeetingORM(Base):
    __tablename__ = "meetings"

    meeting_id = Column(String, primary_key=True)
    owner_kind = Column(String, nullable=False)  # "event" | "subevent"
    owner_id = Column(String, nullable=False, index=True)
    title = Column(String, nullable=False)
    starts_at = Column(String, nullable=False)
    join_url = Column(String, nullable=False)
    revision = Column(Integer, nullable=False, default=1, server_default="1")


class NotificationORM(Base):
    __tablename__ = "notifications"

    notification_id = Column(String, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    kind = Column(String, nullable=False)
    payload_json = Column(Text, nullable=False, default="{}", server_default="{}")
    event_key = Column(String, nullable=True)
    read_at = Column(String, nullable=True)
    is_read = Column(Boolean, default=False, nullable=False)
    created_at = Column(String, nullable=False)


class SeasonCorrectionORM(Base):
    __tablename__ = "season_corrections"

    correction_id = Column(String, primary_key=True)
    object_kind = Column(String, nullable=False)
    object_id = Column(String, nullable=False)
    source_season_id = Column(String, nullable=False)
    target_season_id = Column(String, nullable=False)
    changed_by_user_id = Column(Integer, nullable=False)
    reason = Column(Text, nullable=False)
    created_at = Column(String, nullable=False)


class TaskORM(Base):
    __tablename__ = "tasks"

    task_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=True, index=True)
    scope_kind = Column(String, nullable=False)  # "block" | "subevent"
    scope_id = Column(String, nullable=False, index=True)
    title = Column(String, nullable=False)
    description_json = Column(Text, nullable=False, default='{"format":"markdown","body":""}')
    deadline_at = Column(String, nullable=True)
    assigned_at = Column(String, nullable=False)
    criteria_json = Column(Text, nullable=False, default=NO_CRITERIA_JSON)
    created_by_user_id = Column(Integer, nullable=False)
    created_at = Column(String, nullable=False)
    revision = Column(Integer, default=1, nullable=False)
    # A repeated create with the same key returns this task (GL-07); NULL for older rows.
    idempotency_key = Column(String, nullable=True)
    request_hash = Column(String, nullable=True)
    __table_args__ = (Index("ux_tasks_idempotency_key", "idempotency_key", unique=True),)


class TaskQueueORM(Base):
    __tablename__ = "task_queues"
    queue_id = Column(String, primary_key=True)
    name = Column(String, nullable=False)
    key = Column(String, nullable=False, unique=True)
    scope_kind = Column(String, nullable=False)
    scope_id = Column(String, nullable=False)
    owner_user_id = Column(Integer, ForeignKey("users.user_id"), nullable=True)
    is_private = Column(Boolean, nullable=False, default=False)
    is_default = Column(Boolean, nullable=False, default=False)
    next_task_number = Column(Integer, nullable=False, default=1)
    revision = Column(Integer, nullable=False, default=1)
    created_at = Column(String, nullable=True)
    __table_args__ = (Index("uq_task_queue_default_scope", "scope_kind", "scope_id", unique=True,
        sqlite_where=text("is_default = 1")),)

    # Keep identities and task/accounting references after removal from the catalogue.
    deleted_at = Column(String, nullable=True)
    deleted_by_user_id = Column(Integer, nullable=True)


class TaskQueueAddressORM(Base):
    """A previous queue address of a task; numbering is never recycled."""
    __tablename__ = "task_queue_addresses"
    queue_id = Column(String, ForeignKey("task_queues.queue_id"), primary_key=True)
    queue_number = Column(Integer, primary_key=True)
    task_id = Column(String, ForeignKey("tasks.task_id", ondelete="CASCADE"), nullable=False, index=True)


class TaskQueueKeyAliasORM(Base):
    """A retired queue key. Existing task numbers keep resolving in that queue."""
    __tablename__ = "task_queue_key_aliases"
    key = Column(String, primary_key=True)
    queue_id = Column(String, ForeignKey("task_queues.queue_id"), nullable=False)


class TaskQueueRequestORM(Base):
    __tablename__ = "task_queue_requests"
    request_id = Column(String, primary_key=True)
    queue_id = Column(String, ForeignKey("task_queues.queue_id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False)
    message = Column(Text, nullable=False, default="")
    status = Column(String, nullable=False, default="pending")
    created_at = Column(String, nullable=False)
    decided_at = Column(String, nullable=True)
    decided_by_user_id = Column(Integer, nullable=True)
    revision = Column(Integer, nullable=False, default=1)
    __table_args__ = (Index("uq_task_queue_pending_request", "queue_id", "user_id", unique=True,
        sqlite_where=text("status = 'pending'")),)


class TaskQueueMemberORM(Base):
    __tablename__ = "task_queue_members"
    queue_id = Column(String, ForeignKey("task_queues.queue_id"), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), primary_key=True)
    request_id = Column(String, ForeignKey("task_queue_requests.request_id"), nullable=False)
    active = Column(Boolean, nullable=False, default=True)
    granted_at = Column(String, nullable=False)
    granted_by_user_id = Column(Integer, nullable=False)
    revoked_at = Column(String, nullable=True)


class TaskTrackerORM(Base):
    __tablename__ = "task_tracker"
    task_number = Column(Integer, primary_key=True, autoincrement=True)
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, unique=True, index=True)
    status = Column(String, nullable=False, default="assigned")
    legacy_mixed_statuses = Column(Boolean, nullable=False, default=False)
    public_statuses_json = Column(Text, nullable=False, default="{}")
    public_revisions_json = Column(Text, nullable=False, default="{}")
    public_updated_at = Column(String, nullable=True)
    closed_at = Column(String, nullable=True)
    files_json = Column(Text, nullable=False, default="[]")
    queue_id = Column(String, ForeignKey("task_queues.queue_id"), nullable=True, index=True)
    queue_number = Column(Integer, nullable=True)
    legacy_task_key = Column(String, nullable=True)
    parent_task_id = Column(String, ForeignKey("tasks.task_id"), nullable=True)
    roster_initialized = Column(Boolean, nullable=False, default=False)
    assessment_revision = Column(Integer, nullable=False, default=1)
    task_type = Column(String, nullable=False, default="task", server_default="task")
    priority = Column(String, nullable=False, default="normal", server_default="normal")
    starts_at = Column(String, nullable=True)
    starts_all_day = Column(Boolean, nullable=False, default=False, server_default="0")
    deadline_all_day = Column(Boolean, nullable=False, default=False, server_default="0")
    historical_entry = Column(Boolean, nullable=False, default=False, server_default="0")
    __table_args__ = (UniqueConstraint("queue_id", "queue_number", name="uq_task_queue_number"),)


class TaskReminderScheduleORM(Base):
    __tablename__ = "task_reminder_schedules"

    task_id = Column(String, ForeignKey("tasks.task_id", ondelete="CASCADE"), primary_key=True)
    actor_user_id = Column(Integer, nullable=True)
    days_before = Column(Integer, nullable=True)
    due_at = Column(String, nullable=True, index=True)
    retry_at = Column(String, nullable=True)
    sent_at = Column(String, nullable=True)
    revision = Column(Integer, nullable=False)


class TaskChecklistORM(Base):
    __tablename__ = "task_checklist"
    item_id = Column(String, primary_key=True)
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    text = Column(Text, nullable=False)
    checked = Column(Boolean, nullable=False, default=False)
    position = Column(Integer, nullable=False)


class TaskLinkORM(Base):
    __tablename__ = "task_links"
    link_id = Column(String, primary_key=True)
    source_task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    target_task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    kind = Column(String, nullable=False)  # related | blocks | epic (member -> group)
    created_by_user_id = Column(Integer, nullable=False)
    created_at = Column(String, nullable=False)
    __table_args__ = (UniqueConstraint("source_task_id", "target_task_id", "kind", name="uq_task_link"),
        Index("uq_task_epic_member", "source_task_id", unique=True, sqlite_where=text("kind = 'epic'")),)


class TaskFavoriteORM(Base):
    __tablename__ = "task_favorites"
    task_id = Column(String, ForeignKey("tasks.task_id"), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), primary_key=True)


class TaskRosterORM(Base):
    __tablename__ = "task_roster"
    task_id = Column(String, ForeignKey("tasks.task_id"), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), primary_key=True)
    role = Column(String, nullable=False)  # assignee | watcher | left
    assignment_id = Column(String, ForeignKey("assignments.assignment_id"), nullable=True)
    created_at = Column(String, nullable=True)
    updated_at = Column(String, nullable=True)


class TaskActivityORM(Base):
    __tablename__ = "task_activity"
    event_id = Column(String, primary_key=True)
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    kind = Column(String, nullable=False)
    actor_user_id = Column(Integer, nullable=True)
    created_at = Column(String, nullable=False)
    description = Column(String, nullable=False)
    from_status = Column(String, nullable=True)
    to_status = Column(String, nullable=True)
    changes_json = Column(Text, nullable=False, default="[]")


class TaskSubmissionORM(Base):
    __tablename__ = "task_submissions"
    submission_id = Column(String, primary_key=True)
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    submitted_at = Column(String, nullable=False)
    created_by_user_id = Column(Integer, nullable=False)
    text_json = Column(Text, nullable=False)
    links_json = Column(Text, nullable=False, default="[]")
    files_json = Column(Text, nullable=False, default="[]")


# Assignments without a final outcome; accepted, not_completed and cancelled are final.
UNRESOLVED_STATUSES = ("assigned", "in_progress", "help_required", "submitted", "needs_revision")


class AssignmentORM(Base):
    __tablename__ = "assignments"

    assignment_id = Column(String, primary_key=True)
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    assignee_user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    status = Column(String, nullable=False, default="assigned")  # "assigned"|"in_progress"|"help_required"|"submitted"|"accepted"|"needs_revision"|"not_completed"|"cancelled"
    hours = Column(Float, nullable=True)
    evaluation = Column(Float, nullable=True)
    effective_completed_at = Column(String, nullable=True)
    # NULL denotes pre-migration dates or assignments without a recorded completion.
    completion_overridden = Column(Boolean, nullable=True)
    review_note = Column(Text, nullable=True)
    accounting_comment = Column(Text, nullable=True)
    assignee_unavailable_reason = Column(String, nullable=True)  # "left_scope" | "archived"
    revision = Column(Integer, default=1, nullable=False)
    # Assessment inputs (hours, evaluation, completion date) have their own revision, so a
    # hidden correction does not move the revision the assignee sees (owner decision 32).
    inputs_revision = Column(Integer, default=1, nullable=False, server_default="1")
    created_at = Column(String, nullable=False)
    updated_at = Column(String, nullable=True)


ASSESSMENT_INPUTS = ("hours", "evaluation", "effective_completed_at")


@event.listens_for(Session, "before_flush")
def _advance_inputs_revision(session, _context, _instances):
    """Every change of an assignment's assessment inputs moves `inputs_revision`, whichever
    command made it: a correction, a decision or the assignee's own submission."""
    for obj in session.dirty:
        if isinstance(obj, AssignmentORM) and obj.assignment_id not in session.info.get("manual_inputs_revision",set()) and any(
            sa_inspect(obj).attrs[name].history.has_changes()
            for name in (*ASSESSMENT_INPUTS, "completion_overridden", "status", "accounting_comment")
        ):
            obj.inputs_revision = (obj.inputs_revision or 1) + 1


class SubmissionORM(Base):
    __tablename__ = "submissions"

    submission_id = Column(String, primary_key=True)
    assignment_id = Column(String, ForeignKey("assignments.assignment_id"), nullable=False, index=True)
    submitted_at = Column(String, nullable=False)
    text_json = Column(Text, nullable=False, default='{"format":"markdown","body":""}')
    links_json = Column(Text, nullable=False, default='[]')
    files_json = Column(Text, nullable=False, default='[]')
    created_by_user_id = Column(Integer, nullable=False)


class CommentORM(Base):
    __tablename__ = "task_comments"

    comment_id = Column(String, primary_key=True)
    revision = Column(Integer, nullable=False, default=1, server_default="1")
    task_id = Column(String, ForeignKey("tasks.task_id"), nullable=False, index=True)
    author_user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    content_json = Column(Text, nullable=False, default='{"format":"markdown","body":""}')
    files_json = Column(Text, nullable=False, default='[]')
    history_json = Column(Text, nullable=False, default='[]')
    created_at = Column(String, nullable=False)
    updated_at = Column(String, nullable=True)
    # A repeated comment with the same key returns this one (GL-07); NULL for older rows.
    idempotency_key = Column(String, nullable=True)
    request_hash = Column(String, nullable=True)
    # Soft deletion (task_comments.py): the row stays for history, mention requests and file
    # bindings; NULL for every live and every older comment.
    deleted_at = Column(String, nullable=True)
    deleted_by_user_id = Column(Integer, nullable=True)
    __table_args__ = (Index("ux_task_comments_idempotency_key", "idempotency_key", unique=True),)


class FileRecordORM(Base):
    __tablename__ = "file_records"

    file_id = Column(String, primary_key=True)
    owner_kind = Column(String, nullable=False)
    owner_id = Column(String, nullable=True)
    purpose = Column(String, nullable=False)
    name = Column(String, nullable=False)
    mime_type = Column(String, nullable=False)
    size_bytes = Column(Integer, nullable=False)
    uploaded_by_user_id = Column(Integer, nullable=False)
    state = Column(String, nullable=False, default="pending")  # "pending" | "completed"
    created_at = Column(String, nullable=False)
    expires_at = Column(String, nullable=False)
    # When the verified copy sealed/<id> was written: reads then skip the storage check (A-MAT-9).
    sealed_at = Column(String, nullable=True)
    # An old public upload adopted in place (АВ-10): its bytes stay under this key.
    storage_key = Column(String, nullable=True)


class MeritORM(Base):
    __tablename__ = "merits"

    merit_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    source_kind = Column(String, nullable=False)  # "head_merit"|"chair_merit"|"block_volunteer"|"subevent_volunteer"
    event_id = Column(String, nullable=True, index=True)
    scope_kind = Column(String, nullable=True)
    scope_id = Column(String, nullable=True)
    title = Column(String, nullable=False)
    description_json = Column(Text, nullable=False, default='{"format":"markdown","body":""}')
    assigned_at = Column(String, nullable=False)
    deadline_at = Column(String, nullable=False)
    criteria_json = Column(Text, nullable=False, default=NO_CRITERIA_JSON)
    recipients_json = Column(Text, nullable=False, default='[]')
    reason = Column(Text, nullable=False)
    created_by_user_id = Column(Integer, nullable=False)
    created_at = Column(String, nullable=False)
    revision = Column(Integer, default=1, nullable=False)


class ContributionORM(Base):
    __tablename__ = "contributions"

    contribution_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    participant_id = Column(String, nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    source_kind = Column(String, nullable=False, index=True)  # Task, merit, volunteer or leadership credit
    source_id = Column(String, nullable=False, index=True)
    source_title = Column(String, nullable=False)
    score = Column(Float, nullable=True)
    calculation_version = Column(String, nullable=False, default="kkr_v1")
    assignment_id = Column(String, nullable=True, index=True)
    merit_id = Column(String, nullable=True, index=True)
    bonus_id = Column(String, nullable=True, index=True)
    created_at = Column(String, nullable=False)
    updated_at = Column(String, nullable=True)


class MasterBonusORM(Base):
    __tablename__ = "master_bonuses"

    bonus_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    block_id = Column(String, ForeignKey("block.name"), nullable=False, index=True)
    recipient_participant_id = Column(String, nullable=True)
    recipient_user_id = Column(Integer, nullable=True)
    eligible_organizer_count = Column(Integer, nullable=False, default=0)
    amount = Column(Float, nullable=False, default=0.0)
    basis_json = Column(Text, nullable=False, default='[]')
    calculation_version = Column(String, nullable=False, default="master_bonus_v1")
    is_final = Column(Boolean, nullable=False, default=False)
    created_at = Column(String, nullable=False)


class SeasonSummaryORM(Base):
    __tablename__ = "season_summaries"

    summary_id = Column(String, primary_key=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    state = Column(String, nullable=False, default="draft")  # "draft" | "approved"
    version = Column(Integer, nullable=False, default=1)
    approved_at = Column(String, nullable=True)
    rows_json = Column(Text, nullable=False, default='[]')
    created_at = Column(String, nullable=False)


class SeasonDecisionORM(Base):
    __tablename__ = "season_decisions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.user_id"), nullable=False, index=True)
    decisions_json = Column(Text, nullable=False, default='[]')
    changed_by_user_id = Column(Integer, nullable=False)
    reason = Column(Text, nullable=True)
    updated_at = Column(String, nullable=False)


class ReportORM(Base):
    __tablename__ = "reports"

    report_id = Column(String, primary_key=True)
    owner_kind = Column(String, nullable=False, index=True)  # "event" | "subevent"
    owner_id = Column(String, nullable=False, index=True)
    report_series_id = Column(String, nullable=False, index=True)
    season_id = Column(String, ForeignKey("seasons.season_id"), nullable=False, index=True)
    kind = Column(String, nullable=False)  # "regular" | "final"
    title = Column(String, nullable=False)
    content_json = Column(Text, nullable=False, default="")
    files_json = Column(Text, nullable=False, default='[]')
    draft_title = Column(String, nullable=True)
    draft_content_json = Column(Text, nullable=True)
    draft_files_json = Column(Text, nullable=True)
    state = Column(String, nullable=False, default="draft")  # "draft" | "published"
    published_at = Column(String, nullable=True)
    published_version = Column(Integer, nullable=True)
    revision = Column(Integer, nullable=False, default=1)
    created_by_user_id = Column(Integer, nullable=False)
    created_at = Column(String, nullable=False)


class ReportVersionORM(Base):
    __tablename__ = "report_versions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    report_id = Column(String, ForeignKey("reports.report_id"), nullable=False, index=True)
    version = Column(Integer, nullable=False)
    title = Column(String, nullable=False)
    content_json = Column(Text, nullable=False)
    files_json = Column(Text, nullable=False, default="[]")
    published_at = Column(String, nullable=False)
    published_by_user_id = Column(Integer, nullable=False)


class ReportEditorORM(Base):
    __tablename__ = "report_editors"

    id = Column(Integer, primary_key=True, autoincrement=True)
    season_id = Column(String, nullable=False, index=True)
    owner_kind = Column(String, nullable=False)  # "event" | "subevent"
    owner_id = Column(String, nullable=False, index=True)
    report_id = Column(String, nullable=True, index=True)
    user_id = Column(Integer, nullable=False, index=True)
    role = Column(String, nullable=False)  # the lead assignment role, "author" or "reader" (read only)
    created_at = Column(String, nullable=False)


class AuditLogORM(Base):
    __tablename__ = "audit_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    target_kind = Column(String, nullable=False, index=True)
    target_id = Column(String, nullable=False, index=True)
    changed_by_user_id = Column(Integer, nullable=False)
    reason = Column(Text, nullable=True)
    old_values_json = Column(Text, nullable=True)
    new_values_json = Column(Text, nullable=True)
    created_at = Column(String, nullable=False)


import domain_models  # registers domain tables on the same Base
import event_workspace_models
import profile_features_models
import support_models
import history_models
import tracker_collaboration_models
import bot_models
import service_account_models
import pgas_pilot_models

ACHIEVEMENT_PILOT = os.getenv("ACHIEVEMENT_PILOT") == "1"
# Keep an existing collection registered for account cleanup even after the
# pilot is switched off. Disabled fresh installations still create no table.
if ACHIEVEMENT_PILOT or sa_inspect(engine).has_table("achievement_pilot"):
    from sqlalchemy import JSON

    class AchievementPilotORM(Base):
        __tablename__ = "achievement_pilot"
        user_id = Column(Integer, ForeignKey("users.user_id", ondelete="CASCADE"), primary_key=True)
        data = Column(JSON, nullable=False)

Base.metadata.create_all(bind=engine)
support_models.upgrade_tasks(engine)
service_account_models.upgrade(engine)


def _ensure_sqlite_vk_avatar_attempt_column():
    if engine.dialect.name == "sqlite":
        with engine.begin() as conn:
            columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(external_identities)")}
            if "vk_avatar_import_attempted_at" not in columns:
                conn.exec_driver_sql("ALTER TABLE external_identities ADD COLUMN vk_avatar_import_attempted_at VARCHAR")


_ensure_sqlite_vk_avatar_attempt_column()


def _ensure_sqlite_queue_deletion():
    with engine.begin() as connection:
        columns = {row[1] for row in connection.execute(text("PRAGMA table_info(task_queues)"))}
        for name, kind in (("deleted_at", "VARCHAR"), ("deleted_by_user_id", "INTEGER")):
            if columns and name not in columns:
                connection.execute(text(f"ALTER TABLE task_queues ADD COLUMN {name} {kind}"))


_ensure_sqlite_queue_deletion()


def _ensure_sqlite_material_deleted_at():
    with engine.begin() as connection:
        columns = {row[1] for row in connection.execute(text("PRAGMA table_info(materials)"))}
        if columns and "deleted_at" not in columns:
            connection.execute(text("ALTER TABLE materials ADD COLUMN deleted_at VARCHAR"))


_ensure_sqlite_material_deleted_at()


def _ensure_sqlite_material_published_at():
    with engine.begin() as connection:
        columns = {row[1] for row in connection.execute(text("PRAGMA table_info(materials)"))}
        if columns and "published_at" not in columns:
            connection.execute(text("ALTER TABLE materials ADD COLUMN published_at VARCHAR"))


_ensure_sqlite_material_published_at()


def _ensure_sqlite_material_formats():
    with engine.begin() as connection:
        columns = {row[1] for row in connection.execute(text("PRAGMA table_info(materials)"))}
        for name in ("published_format", "draft_format"):
            if columns and name not in columns:
                connection.execute(text(f"ALTER TABLE materials ADD COLUMN {name} VARCHAR NOT NULL DEFAULT 'markdown'"))


_ensure_sqlite_material_formats()


def _ensure_sqlite_block_avatar_column() -> None:
    """Existing block metadata keeps its IDs, membership and nullable avatar unchanged."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(block_metadata)"))}
        if names and "avatar_file_id" not in names:
            conn.execute(text("ALTER TABLE block_metadata ADD COLUMN avatar_file_id VARCHAR"))


_ensure_sqlite_block_avatar_column()


def _ensure_sqlite_block_lifecycle_columns() -> None:
    if engine.dialect.name != "sqlite":
        return
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(block_metadata)"))}
        for name in ("archived_at", "deletion_request_id"):
            if name not in names:
                conn.execute(text(f"ALTER TABLE block_metadata ADD COLUMN {name} VARCHAR"))


_ensure_sqlite_block_lifecycle_columns()


def _ensure_sqlite_block_hr_assignment_column() -> None:
    """A curator is an explicit account ID; legacy HR names never grant rights."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(block_metadata)"))}
        if names and "hr_user_id" not in names:
            conn.execute(text("ALTER TABLE block_metadata ADD COLUMN hr_user_id INTEGER REFERENCES users(user_id)"))


_ensure_sqlite_block_hr_assignment_column()


def _ensure_sqlite_former_contact_columns() -> None:
    """Do not infer identities for existing independent cards or merge duplicates."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(former_contacts)"))}
        if not names:
            return
        if "revision" not in names:
            conn.execute(text("ALTER TABLE former_contacts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1"))
        if "source_user_id" not in names:
            conn.execute(text("ALTER TABLE former_contacts ADD COLUMN source_user_id INTEGER"))
        duplicates = conn.execute(text("SELECT source_user_id FROM former_contacts WHERE source_user_id IS NOT NULL GROUP BY source_user_id HAVING count(*) > 1")).first()
        if duplicates:
            raise RuntimeError("Duplicate former-contact source identities require explicit repair; records were not merged")
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_former_contact_source_user ON former_contacts(source_user_id)"))


_ensure_sqlite_former_contact_columns()


def _ensure_sqlite_scope_tenure_provenance() -> None:
    """Keep old role dates and labels unchanged; only future observations prove IDs."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(scope_tenures)"))}
        if names and "scope_block_id" not in names:
            conn.execute(text("ALTER TABLE scope_tenures ADD COLUMN scope_block_id VARCHAR REFERENCES block_metadata(block_id)"))
        if names:
            conn.execute(text("CREATE INDEX IF NOT EXISTS ix_scope_tenures_scope_block_id ON scope_tenures(scope_block_id)"))


_ensure_sqlite_scope_tenure_provenance()


def _ensure_sqlite_tracker_stage2_columns() -> None:
    """Add planning defaults only; existing workflow/KKR/history rows stay untouched."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(task_tracker)"))}
        for name, declaration in (("task_type", "VARCHAR NOT NULL DEFAULT 'task'"),
                                  ("priority", "VARCHAR NOT NULL DEFAULT 'normal'"),
                                  ("starts_at", "VARCHAR"),
                                  ("starts_all_day", "BOOLEAN NOT NULL DEFAULT 0"),
                                  ("deadline_all_day", "BOOLEAN NOT NULL DEFAULT 0"),
                                  ("historical_entry", "BOOLEAN NOT NULL DEFAULT 0")):
            if name not in names:
                conn.execute(text(f"ALTER TABLE task_tracker ADD COLUMN {name} {declaration}"))


_ensure_sqlite_tracker_stage2_columns()


def _ensure_sqlite_tracker_closure_column() -> None:
    """Observe new closures only; imported statuses do not prove a historic date."""
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(task_tracker)"))}
        if names and "closed_at" not in names:
            conn.execute(text("ALTER TABLE task_tracker ADD COLUMN closed_at VARCHAR"))


_ensure_sqlite_tracker_closure_column()


def _ensure_sqlite_comment_files_column() -> None:
    """Existing comments keep their text/history; none acquire inferred files."""
    with engine.begin() as connection:
        names = {row[1] for row in connection.execute(text("PRAGMA table_info(task_comments)"))}
        if names and "files_json" not in names:
            connection.execute(text("ALTER TABLE task_comments ADD COLUMN files_json TEXT NOT NULL DEFAULT '[]'"))


_ensure_sqlite_comment_files_column()


def _ensure_sqlite_comment_deletion_columns() -> None:
    """Existing comments stay live (NULL); text, history, files and indexes are kept."""
    with engine.begin() as connection:
        names = {row[1] for row in connection.execute(text("PRAGMA table_info(task_comments)"))}
        if names and "deleted_at" not in names:
            connection.execute(text("ALTER TABLE task_comments ADD COLUMN deleted_at VARCHAR"))
        if names and "deleted_by_user_id" not in names:
            connection.execute(text("ALTER TABLE task_comments ADD COLUMN deleted_by_user_id INTEGER"))


_ensure_sqlite_comment_deletion_columns()


def _ensure_sqlite_comment_revisions() -> None:
    """Keep legacy text and the known source of each pending mention intact."""
    with engine.begin() as connection:
        comments = {row[1] for row in connection.execute(text("PRAGMA table_info(task_comments)"))}
        if comments and "revision" not in comments:
            connection.execute(text("ALTER TABLE task_comments ADD COLUMN revision INTEGER NOT NULL DEFAULT 1"))
        requests = {row[1] for row in connection.execute(text("PRAGMA table_info(task_mention_requests)"))}
        if requests and "source_comment_ids_json" not in requests:
            connection.execute(text("ALTER TABLE task_mention_requests ADD COLUMN source_comment_ids_json TEXT"))


_ensure_sqlite_comment_revisions()


def _ensure_sqlite_request_key_columns() -> None:
    """GL-07: existing tasks and comments get no key (NULL); only new creates carry one."""
    with engine.begin() as connection:
        for table in ("tasks", "task_comments"):
            names = {row[1] for row in connection.execute(text(f"PRAGMA table_info({table})"))}
            if not names:
                continue
            for name in ("idempotency_key", "request_hash"):
                if name not in names:
                    connection.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} VARCHAR"))
            connection.execute(text(f"CREATE UNIQUE INDEX IF NOT EXISTS ux_{table}_idempotency_key ON {table} (idempotency_key)"))


_ensure_sqlite_request_key_columns()


def _ensure_sqlite_event_closure_columns() -> None:
    with engine.begin() as conn:
        names = {row[1] for row in conn.execute(text("PRAGMA table_info(event_workspace_metadata)"))}
        for name, declaration in (("is_closed", "BOOLEAN NOT NULL DEFAULT 0"), ("closed_at", "VARCHAR"), ("closed_by_user_id", "INTEGER REFERENCES users(user_id)")):
            if names and name not in names:
                conn.execute(text(f"ALTER TABLE event_workspace_metadata ADD COLUMN {name} {declaration}"))


_ensure_sqlite_event_closure_columns()


def _ensure_sqlite_site_tour_column() -> None:
    if engine.dialect.name == "sqlite":
        with engine.begin() as conn:
            conn.exec_driver_sql("BEGIN IMMEDIATE")
            columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(registration_applications)")}
            if "site_tour_pending" not in columns:
                conn.exec_driver_sql("ALTER TABLE registration_applications ADD COLUMN site_tour_pending BOOLEAN NOT NULL DEFAULT 0")


_ensure_sqlite_site_tour_column()


class SeasonNotReadyError(Conflict):
    def __init__(self, blockers: list[dict]):
        super().__init__("Season is not ready to close", "season_not_ready", blockers=blockers)
        self.blockers = blockers


def _roster_candidate(session, uid):
    """A candidate for a roster or the leadership: unknown → 422, not active → 409 (decision 42)."""
    u = session.get(UserORM, uid)
    # The service account is chosen for nothing (owner, 2026-11-08): as unknown as a missing one.
    if not u or u.is_service:
        raise InvalidInput(f"Unknown user {uid}", "unknown_user", user_id=uid)
    if u.banned or getattr(u, "account_state", "active") != "active":
        raise Conflict(f"User {uid} must be active and approved", "inactive_user", user_id=uid)
    return u


def _leadership_candidate(session, uid):
    user = _roster_candidate(session, uid)
    contact = session.get(ContactInfoORM, uid)
    if not contact or not contact.in_profcom:
        raise Conflict("Leadership requires Profkom membership", "profcom_membership_required")
    return user


def moscow_year(timestamp: str) -> int:
    """Calendar year of an ISO timestamp in Moscow time (UTC+3 without DST since 2014,
    so no tz database is needed); a naive timestamp is UTC."""
    moment = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone(timedelta(hours=3))).year


def kkr_day(value: str):
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone(timedelta(hours=3))).date()


def kkr_lateness(deadline_day, completed, rules):
    """Calendar days overdue and the same factor used by the accounting editor."""
    days = 0
    if deadline_day and completed:
        try:
            days = max(0, (kkr_day(completed) - deadline_day).days)
        except (ValueError, OverflowError, AttributeError):
            pass  # Preserve the legacy fallback for unreadable completion dates.
    return days, max(0.0, 1.0 - days / (rules or {}).get("late_days", 3.0))


def calculate_kkr_score(
    assigned_at_str: str,
    deadline_at_str: str,
    criteria_dict: dict,
    hours: Optional[float],
    evaluation: Optional[float],
    effective_completed_at_str: Optional[str] = None,
    *,
    rules: Optional[dict] = None,
) -> Optional[float]:
    if evaluation is None or hours is None:
        return None
    if evaluation == 0 or evaluation == 0.0:
        return 0.0

    rules = rules or {}
    deadline_at = None
    if deadline_at_str:
        try:
            assigned_at = kkr_day(assigned_at_str)
            deadline_at = kkr_day(deadline_at_str)
        except Exception:
            return 0.0
        available_days = max(1, (deadline_at - assigned_at).days + 1)
        # The automatic urgency premium of a short deadline. It is the only urgency in the score
        # (owner, 2026-11-08): no criterion adds to it.
        weight = float(hours) * (1.0 + rules.get("urgency_bonus", 1.0) / math.sqrt(available_days))
    else:
        # An absent deadline has neither urgency premium nor lateness penalty.
        weight = float(hours)

    # Only the criteria of KKR_CRITERIA_TABLE multiply; a key the record lacks or the table does not
    # name multiplies by nothing.
    criteria_factor = 1.0
    factors = rules.get("criteria_factors", KKR_FACTORS)
    for k in KKR_FACTORS:
        if criteria_dict.get(k):
            criteria_factor *= factors[k]

    if evaluation == -1 or evaluation == -1.0:
        return -criteria_factor * weight

    # Positive evaluation (1 or 1.5)
    _, deadline_factor = kkr_lateness(deadline_at, effective_completed_at_str, rules)
    multiplier = rules.get("high_evaluation_factor", 1.5) if evaluation == 1.5 else float(evaluation)
    score = deadline_factor * criteria_factor * multiplier * weight
    return score


# Values of the export in Russian, as the screens name them (2.13); an unknown value stays as is.
XLSX_CATEGORIES = {"junior": "Джуниор", "activist": "Активист"}
XLSX_DECISIONS = {"golden_red_bull": "Золотой Red Bull", "kick_warning": "Предупреждение о кике", "kick": "Кик", "nice": "Найс"}
XLSX_SOURCES = {
    "block_task": "Задача блока",
    "subevent_task": "Задача подмероприятия",
    "event_task": "Задача мероприятия",
    "chair_task": "Работа председателя",
    "head_merit": "Особая заслуга на мероприятии",
    "chair_merit": "Заслуга председателя",
    "block_volunteer": "Волонтёрская работа блока",
    "subevent_volunteer": "Волонтёрская работа подмероприятия",
    "master_bonus": "Бонус мастеру",
    "block_deputy_bonus": "Бонус заместителю мастера",
    "subevent_leader_bonus": "Бонус ответственному",
    "subevent_deputy_bonus": "Бонус заместителю ответственного",
}


def _xlsx_criteria(raw: str) -> str:
    """The ticked criteria by their KKR_CRITERIA_TABLE names, in table order; an unknown key as is."""
    try:
        chosen = json.loads(raw or "{}")
    except ValueError:
        return raw
    if not isinstance(chosen, dict):
        return raw
    unknown = [k for k, v in chosen.items() if v and k not in KKR_CRITERIA]
    return ", ".join([label for key, label in KKR_CRITERIA.items() if chosen.get(key)] + unknown)


def generate_summary_xlsx(summary: SeasonSummaryDC, contributions: list[CalculatedContributionDC]) -> bytes:
    summary_headers = ["Место", "Участник", "Группа", "Категория", "Блоки", "Мастер", "Статус", "Кол-во задач", "Итоговый ККР", "Прошлое место", "Решения", "Прошлые решения"]
    source_columns = {}
    for row in summary.rows:
        for source in row.source_scores:
            source_columns[(source.source_kind, source.source_id)] = source.title
    source_keys = sorted(source_columns)
    summary_headers.extend(f"{source_columns[key]} ({XLSX_SOURCES.get(key[0], key[0])})" for key in source_keys)
    summary_rows = [summary_headers]
    for r in summary.rows:
        blocks_str = ", ".join(b.name for b in r.blocks)
        status_str = "Уже исключён" if r.is_archived else "Действующий"
        master_str = "Да" if r.is_master else "Нет"
        dec_str = ", ".join(XLSX_DECISIONS.get(d, d) for d in r.decisions)
        source_values = {(source.source_kind, source.source_id): source.score for source in r.source_scores}
        summary_rows.append([
            r.rank,
            r.user.display_name,
            r.group_number,
            XLSX_CATEGORIES.get(r.category, r.category),
            blocks_str,
            master_str,
            status_str,
            r.evaluated_task_count,
            round(r.total_score, 2),
            r.previous_rank if r.previous_rank is not None else "",
            dec_str,
            ", ".join(XLSX_DECISIONS.get(d, d) for d in r.previous_decisions),
        ] + [source_values.get(key, 0.0) for key in source_keys])

    contrib_headers = [
        "ID",
        "Сезон",
        "Участник",
        "Тип источника",
        "Источник",
        "Баллы",
        "Версия расчёта",
        "ID участника",
        "ID источника",
        "Назначение",
        "Заслуга",
        "Бонус",
        "Часы",
        "Оценка",
        "Выдано",
        "Дедлайн",
        "Выполнено",
        "Критерии",
        "Баллы без округления",
    ]
    contrib_rows = [contrib_headers]
    seasons = {}
    for c in contributions:
        with db._session() as session:
            if c.season_id not in seasons:
                season = session.get(SeasonORM, c.season_id)
                seasons[c.season_id] = season.title if season else c.season_id
            raw=session.get(ContributionORM,c.contribution_id) if not c.source_hidden else None
            assignment=session.get(AssignmentORM,raw.assignment_id) if raw and raw.assignment_id else None
            task=session.get(TaskORM,assignment.task_id) if assignment else None
            merit=session.get(MeritORM,c.merit_id) if c.merit_id else None
            recipient=next((r for r in json.loads(merit.recipients_json or '[]') if raw and r.get('user_id')==raw.user_id),{}) if merit else {}
            hours=assignment.hours if assignment else recipient.get('hours')
            evaluation=assignment.evaluation if assignment else recipient.get('evaluation')
            assigned_at=task.assigned_at if task else merit.assigned_at if merit else ''
            deadline_at=task.deadline_at if task else merit.deadline_at if merit else ''
            completed_at=assignment.effective_completed_at if assignment else recipient.get('completed_at')
            criteria=task.criteria_json if task else merit.criteria_json if merit else ''
            aid=assignment.assignment_id if assignment else ''
        from membership import block_id_for
        stable_source=block_id_for(c.source_id) if c.source_kind in ('block_task','block_volunteer','master_bonus','block_deputy_bonus') else c.source_id
        contrib_rows.append([
            c.contribution_id,
            seasons[c.season_id],
            c.user.display_name,
            XLSX_SOURCES.get(c.source_kind, c.source_kind),
            c.source_title,
            round(c.score, 2) if c.score is not None else "",
            c.calculation_version,
            c.participant_id,stable_source,aid,c.merit_id or '',c.bonus_id or '',
            hours if hours is not None else '',evaluation if evaluation is not None else '',
            assigned_at,deadline_at,completed_at or '',_xlsx_criteria(criteria),c.score if c.score is not None else '',
        ])

    return generate_xlsx({"Сводная": summary_rows, "Начисления": contrib_rows})


def generate_xlsx(sheets: dict[str, list], *, widths=None) -> bytes:
    """Trusted sheet titles. All strings are inline text, never formulas."""
    import zipfile, io, xml.sax.saxutils

    def _col_letter(idx: int) -> str:
        res = ""
        while idx > 0:
            idx, rem = divmod(idx - 1, 26)
            res = chr(ord("A") + rem) + res
        return res
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        content_types = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
            '<Default Extension="xml" ContentType="application/xml"/>',
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        ]
        for i in range(1, len(sheets) + 1):
            content_types.append(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>')
        content_types.append("</Types>")
        z.writestr("[Content_Types].xml", "".join(content_types))

        z.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )

        wb_rels = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">']
        for i in range(1, len(sheets) + 1):
            wb_rels.append(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>')
        wb_rels.append("</Relationships>")
        z.writestr("xl/_rels/workbook.xml.rels", "".join(wb_rels))

        wb = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
        ]
        for i, name in enumerate(sheets.keys(), start=1):
            wb.append(f'<sheet name="{xml.sax.saxutils.escape(name)}" sheetId="{i}" r:id="rId{i}"/>')
        wb.append("</sheets></workbook>")
        z.writestr("xl/workbook.xml", "".join(wb))

        for i, rows in enumerate(sheets.values(), start=1):
            s = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">']
            if widths:
                s.append("<cols>")
                for index, width in enumerate(widths, start=1):
                    s.append(f'<col min="{index}" max="{index}" width="{width}" customWidth="1"/>')
                s.append("</cols>")
            s.append("<sheetData>")
            for r_idx, row in enumerate(rows, start=1):
                s.append(f'<row r="{r_idx}">')
                for c_idx, val in enumerate(row, start=1):
                    ref = f"{_col_letter(c_idx)}{r_idx}"
                    if isinstance(val, (int, float)):
                        s.append(f'<c r="{ref}"><v>{val}</v></c>')
                    else:
                        safe = "".join(character for character in str(val)
                            if ord(character) in (9, 10, 13) or 0x20 <= ord(character) <= 0xD7FF
                            or 0xE000 <= ord(character) <= 0xFFFD or 0x10000 <= ord(character) <= 0x10FFFF)
                        esc = xml.sax.saxutils.escape(safe)
                        s.append(f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{esc}</t></is></c>')
                s.append("</row>")
            s.append("</sheetData></worksheet>")
            z.writestr(f"xl/worksheets/sheet{i}.xml", "".join(s))

    return buf.getvalue()




def _ensure_nullable_bonus_recipient():
    with engine.begin() as conn:
        info=conn.execute(text("PRAGMA table_info(master_bonuses)")).fetchall()
        if not any(r[1]=="recipient_participant_id" and r[3] for r in info):return
        from sqlalchemy.schema import CreateTable
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        ddl=str(CreateTable(MasterBonusORM.__table__).compile(engine)).replace("CREATE TABLE master_bonuses", "CREATE TABLE master_bonuses_v13")
        conn.exec_driver_sql(ddl)
        columns=", ".join(c.name for c in MasterBonusORM.__table__.columns)
        conn.exec_driver_sql(f"INSERT INTO master_bonuses_v13 ({columns}) SELECT {columns} FROM master_bonuses")
        conn.exec_driver_sql("DROP TABLE master_bonuses")
        conn.exec_driver_sql("ALTER TABLE master_bonuses_v13 RENAME TO master_bonuses")
        for index in MasterBonusORM.__table__.indexes:index.create(conn,checkfirst=True)

_ensure_nullable_bonus_recipient()


def _ensure_notification_read_at():
    with engine.begin() as conn:
        names={r[1] for r in conn.execute(text("PRAGMA table_info(notifications)"))}
        if "event_key" not in names:conn.execute(text("ALTER TABLE notifications ADD COLUMN event_key VARCHAR"))
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_event ON notifications(user_id,event_key) WHERE event_key IS NOT NULL"))
        # The keyset page and the unread count read this index, not the whole history (GL-16).
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_notifications_feed ON notifications(user_id,created_at,notification_id)"))
        if "read_at" not in names:
            conn.execute(text("ALTER TABLE notifications ADD COLUMN read_at VARCHAR"))
            conn.execute(text("UPDATE notifications SET read_at=created_at WHERE is_read=1"))

_ensure_notification_read_at()


def _ensure_sqlite_users_password_column() -> None:
    """Add hashed_password to existing SQLite DBs created before auth."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "hashed_password" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN hashed_password VARCHAR NOT NULL DEFAULT ''")
            )


_ensure_sqlite_users_password_column()


def _ensure_sqlite_users_photo_url_column() -> None:
    """Add photo_url to existing SQLite DBs."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "photo_url" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN photo_url VARCHAR")
            )


_ensure_sqlite_users_photo_url_column()


def _ensure_sqlite_users_pgas_admin_column() -> None:
    """Add pgas_admin to existing SQLite DBs created before the PGAS section."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "pgas_admin" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN pgas_admin BOOLEAN NOT NULL DEFAULT 0")
            )


_ensure_sqlite_users_pgas_admin_column()


def _ensure_sqlite_users_must_change_password_column() -> None:
    """Add must_change_password to SQLite DBs created before temporary passwords."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
        if "must_change_password" not in names:
            conn.execute(text("ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT 0"))


_ensure_sqlite_users_must_change_password_column()


def _ensure_sqlite_users_bot_link_state_column() -> None:
    """Add bot_link_state to SQLite DBs created before the bot's VK link; NULL is no link."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
        if names and "bot_link_state" not in names:
            conn.execute(text("ALTER TABLE users ADD COLUMN bot_link_state VARCHAR"))


_ensure_sqlite_users_bot_link_state_column()


def _ensure_sqlite_users_is_service_column() -> None:
    """Add is_service to SQLite DBs created before the service account; every existing account
    stays ordinary. At most one service row."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(users)")).fetchall()}
        if names and "is_service" not in names:
            conn.execute(text("ALTER TABLE users ADD COLUMN is_service BOOLEAN NOT NULL DEFAULT 0"))
        if names:
            conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ux_users_service ON users (is_service) WHERE is_service = 1"))


_ensure_sqlite_users_is_service_column()


def _ensure_sqlite_delivery_queue() -> None:
    """HereBot stage 3 (BOT_API.md): the VK queue columns of notification_delivery_events and
    the partial index of its pending rows. Existing rows keep their state; NULL times."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(notification_delivery_events)")).fetchall()}
        if not names:
            return
        for name, declaration in (("attempts", "INTEGER NOT NULL DEFAULT 0"), ("next_attempt_at", "VARCHAR"),
                                  ("sent_at", "VARCHAR"), ("vk_message_id", "INTEGER"), ("error_code", "VARCHAR"),
                                  ("updated_at", "VARCHAR")):
            if name not in names:
                conn.execute(text(f"ALTER TABLE notification_delivery_events ADD COLUMN {name} {declaration}"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_delivery_vk_pending ON notification_delivery_events "
                          "(next_attempt_at, created_at) WHERE channel = 'vk' AND state = 'pending'"))


_ensure_sqlite_delivery_queue()


def _ensure_sqlite_bot_console() -> None:
    """HereBot stage 5 (BOT_API.md): the console's pause in bot_status. An existing row reads
    as not paused; create_all makes the new bot_commands table."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(bot_status)")).fetchall()}
        if not names:
            return
        for name, declaration in (("paused", "BOOLEAN NOT NULL DEFAULT 0"), ("paused_at", "VARCHAR"),
                                  ("paused_by_user_id", "INTEGER REFERENCES users (user_id)")):
            if name not in names:
                conn.execute(text(f"ALTER TABLE bot_status ADD COLUMN {name} {declaration}"))


_ensure_sqlite_bot_console()


def _ensure_sqlite_kkr_template_editor() -> None:
    """The last editor of a KKR template. When the column is added, an existing template takes
    the actor of its latest audited change, or its author when none was audited."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(kkr_templates)")).fetchall()}
        if not names or "updated_by_user_id" in names:
            return
        conn.execute(text("ALTER TABLE kkr_templates ADD COLUMN updated_by_user_id INTEGER"))
        # A removed account's audit rows carry 0 (account_cleanup): the editor stays unknown.
        audited = ("FROM audit_logs a WHERE a.target_kind = 'kkr_template' "
                   "AND a.target_id = kkr_templates.template_id")
        conn.execute(text(
            f"UPDATE kkr_templates SET updated_by_user_id = CASE WHEN EXISTS (SELECT 1 {audited}) "
            f"THEN NULLIF((SELECT a.changed_by_user_id {audited} ORDER BY a.id DESC LIMIT 1), 0) "
            "ELSE owner_user_id END"))


_ensure_sqlite_kkr_template_editor()


def _ensure_sqlite_file_records_columns() -> None:
    """Add sealed_at and storage_key to SQLite DBs created before files were served by the API."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(file_records)")).fetchall()}
        for name in ("sealed_at", "storage_key"):
            if name not in names:
                conn.execute(text(f"ALTER TABLE file_records ADD COLUMN {name} VARCHAR"))


_ensure_sqlite_file_records_columns()


def _ensure_sqlite_users_events_roles_column() -> None:
    """Add events_roles to existing SQLite DBs."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "events_roles" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN events_roles TEXT NOT NULL DEFAULT '[]'")
            )


_ensure_sqlite_users_events_roles_column()


def _ensure_sqlite_pgas_entries_columns() -> None:
    """Переименовать поля ПГАС в базах, созданных до смены смысла колонок.

    full_name (ФИО) → title (название мероприятия), group_number → year.
    """
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(pgas_entries)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "half_year" not in col_names:
            conn.execute(text("ALTER TABLE pgas_entries ADD COLUMN half_year INTEGER"))
        if "revision" not in col_names:
            conn.execute(text("ALTER TABLE pgas_entries ADD COLUMN revision INTEGER NOT NULL DEFAULT 1"))
        if "full_name" in col_names and "title" not in col_names:
            conn.execute(text("ALTER TABLE pgas_entries RENAME COLUMN full_name TO title"))
        if "group_number" in col_names and "year" not in col_names:
            conn.execute(text("ALTER TABLE pgas_entries RENAME COLUMN group_number TO year"))
            conn.execute(text("UPDATE pgas_entries SET year = CAST(year AS INTEGER)"))


_ensure_sqlite_pgas_entries_columns()


def _ensure_sqlite_guides_description_column() -> None:
    """Add description to existing SQLite DBs."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(guides)")).fetchall()
        col_names = {r[1] for r in rows}
        if "description" not in col_names:
            conn.execute(
                text("ALTER TABLE guides ADD COLUMN description VARCHAR NOT NULL DEFAULT ''")
            )


_ensure_sqlite_guides_description_column()


def _ensure_sqlite_block_hr_column() -> None:
    """Add hr column to existing block table in SQLite DBs."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(block)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "hr" not in col_names:
            conn.execute(
                text("ALTER TABLE block ADD COLUMN hr VARCHAR NOT NULL DEFAULT ''")
            )


_ensure_sqlite_block_hr_column()


def _ensure_sqlite_users_account_state_column() -> None:
    """Add account_state to existing SQLite DBs."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "account_state" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN account_state VARCHAR NOT NULL DEFAULT 'active'")
            )


_ensure_sqlite_users_account_state_column()


def _ensure_sqlite_session_version():
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(users)"))}
        if "session_version" not in names:
            conn.execute(text("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0"))

_ensure_sqlite_session_version()


def _ensure_sqlite_users_category_column() -> None:
    """Add category to existing SQLite DBs. The accounts that get the default are recorded:
    the migration gives them a category by the owner's rule (A-DIR-14, decision 36)."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(users)")).fetchall()
        col_names = {r[1] for r in rows}
        if "category" not in col_names:
            conn.execute(
                text("ALTER TABLE users ADD COLUMN category VARCHAR NOT NULL DEFAULT 'junior'")
            )
            ids = [r[0] for r in conn.execute(text("SELECT user_id FROM users ORDER BY user_id"))]
            conn.execute(
                text("INSERT OR IGNORE INTO domain_migrations (version, completed_at, report_json) VALUES ('v13-category-column', :at, :report)"),
                dict(at=datetime.now(timezone.utc).isoformat(), report=json.dumps(dict(defaulted_user_ids=ids))),
            )


_ensure_sqlite_users_category_column()


def _ensure_sqlite_block_is_hr_column() -> None:
    """Add is_hr to existing block table and mark 'HR' block if present."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(block)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "is_hr" not in col_names:
            conn.execute(
                text("ALTER TABLE block ADD COLUMN is_hr BOOLEAN NOT NULL DEFAULT 0")
            )
            # HR designation is an explicit migration/configuration by stable ID.


_ensure_sqlite_block_is_hr_column()


def _ensure_sqlite_block_master_user_id_column() -> None:
    """Add master_user_id to existing block table."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(block)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "master_user_id" not in col_names:
            conn.execute(
                text("ALTER TABLE block ADD COLUMN master_user_id INTEGER")
            )


_ensure_sqlite_block_master_user_id_column()


def _ensure_sqlite_reports_columns() -> None:
    """Add draft fields to reports table if missing."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(reports)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "draft_title" not in col_names:
            conn.execute(text("ALTER TABLE reports ADD COLUMN draft_title VARCHAR"))
        if "draft_content_json" not in col_names:
            conn.execute(text("ALTER TABLE reports ADD COLUMN draft_content_json TEXT"))
        if "draft_files_json" not in col_names:
            conn.execute(text("ALTER TABLE reports ADD COLUMN draft_files_json TEXT"))


_ensure_sqlite_reports_columns()


def _ensure_sqlite_assignment_columns() -> None:
    """Add private accounting fields to existing assignments."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(assignments)")).fetchall()
        if not rows:
            return
        columns = {row[1] for row in rows}
        if "inputs_revision" not in columns:
            conn.execute(text("ALTER TABLE assignments ADD COLUMN inputs_revision INTEGER NOT NULL DEFAULT 1"))
        if "accounting_comment" not in columns:
            conn.execute(text("ALTER TABLE assignments ADD COLUMN accounting_comment TEXT"))
        if "completion_overridden" not in columns:
            conn.execute(text("ALTER TABLE assignments ADD COLUMN completion_overridden BOOLEAN"))


_ensure_sqlite_assignment_columns()


def _ensure_sqlite_materials_audience() -> None:
    """Add the audience of block guides: the existing ones become readable to their block
    only, as the owner decided on 2026-10-25; their writers may open them to everyone."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(materials)")).fetchall()
        if rows and "audience" not in {r[1] for r in rows}:
            conn.execute(text("ALTER TABLE materials ADD COLUMN audience VARCHAR NOT NULL DEFAULT 'block'"))


_ensure_sqlite_materials_audience()


def _ensure_sqlite_materials_catalog_section() -> None:
    """An optional placement override; existing materials keep their section and data."""
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(materials)")).fetchall()
        if rows and "catalog_section" not in {r[1] for r in rows}:
            conn.execute(text("ALTER TABLE materials ADD COLUMN catalog_section VARCHAR"))


_ensure_sqlite_materials_catalog_section()


def _ensure_sqlite_memberships_observed_since() -> None:
    """Add observed_since to memberships of databases migrated before it (A-DIR-18). The
    start recorded by the migration report becomes the row's own value."""
    with engine.begin() as conn:
        names = {r[1] for r in conn.execute(text("PRAGMA table_info(memberships)")).fetchall()}
        if not names or "observed_since" in names:
            return
        conn.execute(text("ALTER TABLE memberships ADD COLUMN observed_since VARCHAR"))
        row = conn.execute(text("SELECT report_json FROM domain_migrations WHERE version='v13-observed-participation'")).first()
        for membership_id, at in (json.loads(row[0]).get("memberships_observed_since", {}) if row else {}).items():
            conn.execute(
                text("UPDATE memberships SET observed_since=:at WHERE membership_id=:id AND joined_at IS NULL"),
                dict(at=at, id=membership_id),
            )


_ensure_sqlite_memberships_observed_since()


def _split_fio(raw: str) -> tuple[str, str, str]:
    parts = [p for p in (raw or "").strip().split() if p]
    if len(parts) >= 3:
        return parts[0], parts[1], " ".join(parts[2:])
    if len(parts) == 2:
        return parts[0], parts[1], ""
    if len(parts) == 1:
        return "", parts[0], ""
    return "", "", ""


def _migrate_sqlite_contact_info_fio_to_components() -> None:
    """
    Migrate legacy `contact_info` schema:
      fio TEXT NOT NULL
    to:
      surname TEXT NOT NULL DEFAULT ''
      name TEXT NOT NULL DEFAULT ''
      patronymic TEXT NOT NULL DEFAULT ''

    SQLite can't drop/alter columns reliably; we recreate the table.
    """
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(contact_info)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "fio" not in col_names:
            return
        if {"surname", "name", "patronymic"}.issubset(col_names):
            return

        conn.execute(text("PRAGMA foreign_keys=OFF"))

        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS contact_info__new (
                  user_id INTEGER PRIMARY KEY,
                  surname VARCHAR NOT NULL DEFAULT '',
                  name VARCHAR NOT NULL DEFAULT '',
                  patronymic VARCHAR NOT NULL DEFAULT '',
                  kkr_name VARCHAR NOT NULL,
                  group_number VARCHAR NOT NULL,
                  location VARCHAR NOT NULL,
                  blocks VARCHAR NOT NULL,
                  phone VARCHAR NOT NULL,
                  vk VARCHAR NOT NULL,
                  tg VARCHAR NOT NULL,
                  email VARCHAR NOT NULL,
                  budget BOOLEAN NOT NULL,
                  in_profcom BOOLEAN NOT NULL,
                  FOREIGN KEY(user_id) REFERENCES users(user_id)
                )
                """
            )
        )

        old_rows = conn.execute(
            text(
                """
                SELECT
                  user_id, fio, kkr_name, group_number, location, blocks,
                  phone, vk, tg, email, budget, in_profcom
                FROM contact_info
                """
            )
        ).fetchall()

        for r in old_rows:
            surname, name, patronymic = _split_fio(r[1])
            conn.execute(
                text(
                    """
                    INSERT INTO contact_info__new (
                      user_id, surname, name, patronymic, kkr_name, group_number,
                      location, blocks, phone, vk, tg, email, budget, in_profcom
                    ) VALUES (
                      :user_id, :surname, :name, :patronymic, :kkr_name, :group_number,
                      :location, :blocks, :phone, :vk, :tg, :email, :budget, :in_profcom
                    )
                    """
                ),
                {
                    "user_id": r[0],
                    "surname": surname,
                    "name": name,
                    "patronymic": patronymic,
                    "kkr_name": r[2],
                    "group_number": r[3],
                    "location": r[4],
                    "blocks": r[5],
                    "phone": r[6],
                    "vk": r[7],
                    "tg": r[8],
                    "email": r[9],
                    "budget": r[10],
                    "in_profcom": r[11],
                },
            )

        conn.execute(text("DROP TABLE contact_info"))
        conn.execute(text("ALTER TABLE contact_info__new RENAME TO contact_info"))

        conn.execute(text("PRAGMA foreign_keys=ON"))


_migrate_sqlite_contact_info_fio_to_components()


def _ensure_sqlite_contact_gender() -> None:
    with engine.begin() as conn:
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        names = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(contact_info)")}
        if names and "gender" not in names:
            conn.exec_driver_sql("ALTER TABLE contact_info ADD COLUMN gender VARCHAR NOT NULL DEFAULT 'unspecified'")


_ensure_sqlite_contact_gender()


def _ensure_sqlite_unique_contact_email() -> None:
    """
    Ensure email is unique in `contact_info`.
    For existing SQLite DBs we add a UNIQUE index (schema-alter friendly).
    """
    with engine.begin() as conn:
        rows = conn.execute(text("PRAGMA table_info(contact_info)")).fetchall()
        if not rows:
            return
        col_names = {r[1] for r in rows}
        if "email" not in col_names:
            return
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ux_contact_info_email ON contact_info(email)"
            )
        )


_ensure_sqlite_unique_contact_email()


def _ensure_contact_email_lower_index() -> None:
    """One account per address regardless of case (A-ROL-16). A database that still holds
    such pairs keeps working: the migration report lists them (unresolved.email_case_groups),
    and the index appears on the first start after they are resolved (decision 39)."""
    with engine.begin() as conn:
        if conn.execute(text("SELECT 1 FROM contact_info GROUP BY lower(email) HAVING COUNT(*) > 1 LIMIT 1")).first():
            logging.getLogger(__name__).warning("Accounts share an email in different case; see the migration report")
            return
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS v13_contact_email_lower ON contact_info (lower(email))"))


_ensure_contact_email_lower_index()


# PB-33: read indexes for hot lookups. Rows and existing indexes are untouched. The
# direction of each ordered index matches its readers' ORDER BY, so rows with equal
# timestamps keep the insertion order the former temporary sort produced. The
# notification feed is a keyset on (created_at DESC, notification_id DESC) and reads
# ix_notifications_feed (GL-16, _ensure_notification_read_at), so it has no entry here.
_READ_INDEXES = (
    ("ix_role_assignments_principal", "role_assignments", ("principal_assignment_id",)),
    ("ix_block_master_user_id", "block", ("master_user_id",)),
    ("ix_task_access_grants_user_active", "task_access_grants", ("user_id", "active")),
    ("ix_task_queue_members_user_id", "task_queue_members", ("user_id",)),
    ("ix_submissions_assignment_submitted", "submissions", ("assignment_id", "submitted_at")),
    ("ix_task_comments_task_created", "task_comments", ("task_id", "created_at")),
    ("ix_task_queue_requests_queue_user_created", "task_queue_requests", ("queue_id", "user_id", "created_at")),
)


def _ensure_sqlite_read_indexes(bind=None) -> None:
    """Idempotent; a table or column absent from an old schema is skipped."""
    with (bind or engine).begin() as conn:
        for name, table, columns in _READ_INDEXES:
            present = {row[1] for row in conn.execute(text(f'PRAGMA table_info("{table}")'))}
            if all(column.split()[0] in present for column in columns):
                conn.execute(text(f'CREATE INDEX IF NOT EXISTS {name} ON "{table}" ({", ".join(columns)})'))


_ensure_sqlite_read_indexes()


def _user_orm_to_dc(u: UserORM) -> UserDC:
    return UserDC(
        user_id=u.user_id,
        hashed_password=u.hashed_password,
        kkr_score=u.kkr_score,
        group_number=u.group_number,
        blocks=u.blocks,
        photo_url=u.photo_url,
        banned=u.banned,
        super_user=u.super_user,
        admin=u.admin,
        pgas_admin=u.pgas_admin,
        events_roles=u.events_roles,
        account_state=getattr(u, "account_state", "active") or "active",
        category=getattr(u, "category", "junior") or "junior",
        session_version=u.session_version,
        must_change_password=bool(u.must_change_password),
        bot_link_state=u.bot_link_state,
        is_service=bool(u.is_service),
    )


def _contact_orm_to_dc(c: ContactInfoORM) -> ContactInfoDC:
    return ContactInfoDC(
        user_id=c.user_id,
        surname=c.surname,
        name=c.name,
        patronymic=c.patronymic,
        kkr_name=c.kkr_name,
        group_number=c.group_number,
        location=c.location,
        blocks=c.blocks,
        phone=c.phone,
        vk=c.vk,
        tg=c.tg,
        email=c.email,
        budget=c.budget,
        gender=c.gender,
        in_profcom=c.in_profcom,
        photo_url=c.user.photo_url if c.user else None,
    )


def _guide_orm_to_dc(g: GuideORM) -> GuideDC:
    return GuideDC(
        guide_id=g.guide_id,
        title=g.title,
        owner_block=g.owner_block,
        text=g.text,
        description=g.description or "",
        original_link=g.original_link,
    )


def _pgas_orm_to_dc(p: PgasEntryORM) -> PgasEntryDC:
    return PgasEntryDC(
        entry_id=p.entry_id,
        title=p.title,
        year=int(p.year or 0),
        file_url=p.file_url,
        file_name=p.file_name or "",
        file_type=p.file_type or "",
        created_at=p.created_at or "",
        uploaded_by=p.uploaded_by,
        half_year=p.half_year,
        revision=p.revision,
    )


def _block_orm_to_dc(b: BlockORM) -> BlockDC:
    try:
        arr = json.loads(b.arr_of_human) if b.arr_of_human else []
    except json.JSONDecodeError:
        arr = []
    return BlockDC(
        name=b.name,
        master=b.master,
        hr=b.hr,
        cnt_of_human=b.cnt_of_human,
        arr_of_human=arr,
        is_hr=bool(getattr(b, "is_hr", False)),
        master_user_id=getattr(b, "master_user_id", None),
    )


def _role_assignment_orm_to_dc(r: RoleAssignmentORM) -> RoleAssignmentDC:
    return RoleAssignmentDC(
        role_assignment_id=r.role_assignment_id,
        user_id=r.user_id,
        role=r.role,
        scope_kind=r.scope_kind,
        scope_id=r.scope_id,
        principal_assignment_id=r.principal_assignment_id,
        revision=r.revision,
        capabilities=["read"],
    )


def _parse_blocks(raw: str) -> list[str]:
    return [part.strip() for part in raw.split(",") if part.strip()]


def _format_blocks(items: list[str]) -> str:
    return ",".join(items)



# Several people in one clean read UOW: read users, contacts, profile metadata and
# avatar files once. Fewer people keep their individual PK reads.
PEOPLE_BATCH_AFTER = 12


def _note_user(user_id):
    from read_context import after_distinct
    after_distinct(None, "database.people", user_id, PEOPLE_BATCH_AFTER, _prime_people)


def _prime_people():
    """Warm only the read UOW's identity map and absent-PK hints.

    Directory and reference policies still read these rows through their usual
    lookups, so the projected values and their order are unchanged.
    """
    from sqlalchemy.orm import joinedload
    from domain_models import ProfileMetadataORM
    from read_context import prime_get
    with db._session() as session:
        # One row per person (contact and metadata are one-to-one): the driver's
        # per-row cost, not the statement count, dominates under concurrency.
        metadata = {}
        for user, meta in session.query(UserORM, ProfileMetadataORM).outerjoin(
                ProfileMetadataORM, ProfileMetadataORM.user_id == UserORM.user_id).options(
                joinedload(UserORM.contact)):
            prime_get(session, ProfileMetadataORM, user.user_id, meta)
            if meta is not None:
                metadata[user.user_id] = meta
        file_ids = sorted({row.avatar_file_id for row in metadata.values() if row.avatar_file_id})
        files = {}
        for start in range(0, len(file_ids), 500):
            files.update((row.file_id, row) for row in session.query(FileRecordORM).filter(
                FileRecordORM.file_id.in_(file_ids[start:start + 500])))
        for file_id in file_ids:
            prime_get(session, FileRecordORM, file_id, files.get(file_id))


def _user_to_ref_dc(u: Optional[UserORM]) -> Optional[UserRefDC]:
    if not u:
        return None
    _note_user(u.user_id)
    return cached_current("database.user_ref", u.user_id, lambda: _user_to_ref_uncached(u))


def _user_to_ref_uncached(u: UserORM) -> UserRefDC:
    if not u:
        return None
    if u.account_state=='purged':return UserRefDC(user_id=None,display_name='Обезличенный участник',avatar_url=None)
    if getattr(u, "is_service", False):return _service_ref()
    from directory import avatar_url
    return _user_ref_with_avatar(u, avatar_url(u.user_id))


def _user_ref_with_avatar(u: UserORM, photo_url) -> UserRefDC:
    """The public reference policy, with a single or explicitly batched avatar."""
    if not u:
        return None
    if u.account_state=='purged':return UserRefDC(user_id=None,display_name='Обезличенный участник',avatar_url=None)
    if getattr(u, "is_service", False):return _service_ref()
    display_name = f"Участник {u.user_id}"
    if u.contact:
        parts = [u.contact.surname, u.contact.name, u.contact.patronymic]
        display_name = " ".join([p for p in parts if p]).strip() or u.contact.kkr_name or display_name
    return UserRefDC(user_id=u.user_id, display_name=display_name, avatar_url=photo_url)


def _service_ref() -> UserRefDC:
    """The service account as an actor: its name, no profile link or avatar (owner, 2026-11-08)."""
    from service_account import NAME
    return UserRefDC(user_id=None, display_name=NAME, avatar_url=None)


def _assignment_orm_to_dc(session: Session, a: AssignmentORM, current_user_id: Optional[int] = None, facts=None) -> AssignmentPublicDC:
    _note_user(a.assignee_user_id)
    u = session.get(UserORM, a.assignee_user_id)
    assignee_ref = _user_to_ref_dc(u) or UserRefDC(user_id=a.assignee_user_id, display_name=f"Участник {a.assignee_user_id}", avatar_url=None)

    from read_context import orm_rows, orm_get

    sub_orms = orm_rows(
        session,
        "assignment.submissions",
        a.assignment_id,
        lambda: session.query(SubmissionORM)
        .filter(SubmissionORM.assignment_id == a.assignment_id)
        .order_by(SubmissionORM.submitted_at.asc())
        .all(),
    )
    submissions = []
    for s in sub_orms:
        links = []
        file_ids = []
        try:
            links = json.loads(s.links_json or "[]")
        except Exception:
            pass
        try:
            file_ids = json.loads(s.files_json or "[]")
        except Exception:
            pass
        file_refs = []
        for fid in file_ids:
            fr = orm_get(session, FileRecordORM, fid)
            if fr:
                file_refs.append(FileRefDC(file_id=fr.file_id, name=fr.name, mime_type=fr.mime_type, size_bytes=fr.size_bytes))
            else:
                file_refs.append(FileRefDC(file_id=fid, name="file", mime_type="application/octet-stream", size_bytes=0))
        sub_body = ""
        try:
            tj = json.loads(s.text_json or "{}")
            if isinstance(tj, dict):
                sub_body = tj.get("body", "")
            else:
                sub_body = str(s.text_json or "")
        except Exception:
            sub_body = str(s.text_json or "")

        submissions.append(
            SubmissionDC(
                submission_id=s.submission_id,
                submitted_at=s.submitted_at,
                text=RichTextDC(format="markdown", body=sub_body),
                links=links,
                files=file_refs,
            )
        )

    unavail = None
    task=session.get(TaskORM,a.task_id)
    # The caller's one-task DTO facts (tracker.TaskFacts) apply only to that task.
    facts = facts if facts is not None and task is not None and facts.task is task else None
    readable = facts.readable if facts is not None else (lambda uid: db.can_read_task(uid,task,session))
    if u and (u.banned or getattr(u, "account_state", "active") != "active"):
        unavail = "archived"
    elif u:
        if task and not readable(u.user_id):unavail="left_scope"

    caps = []
    accessible=task and current_user_id and readable(current_user_id)
    from access import event_locked
    if accessible and current_user_id==a.assignee_user_id and not event_locked(current_user_id,task.scope_kind,task.scope_id):
        if a.status=="assigned": caps += ["start_assignment","submit_result","request_help"]
        if a.status in ("in_progress","help_required","needs_revision"): caps += ["submit_result"]
        if a.status in ("in_progress","needs_revision"): caps += ["request_help"]
        if a.status=="help_required": caps += ["resume_assignment"]
    if task and current_user_id:
        caps += _task_caps(task, current_user_id, {
            "view_assessment_inputs": "task.inputs.view",
            "review_assignment": "task.review",
            "reassign_assignment": "task.add_assignment",
            "edit_assessment_inputs": "task.inputs.edit",
        }, facts=facts)

    if task:
        from tracker import is_control_task
        if facts.control() if facts is not None else is_control_task(session, task.task_id):
            caps = []

    return AssignmentPublicDC(
        assignment_id=a.assignment_id,
        assignee=assignee_ref,
        status=a.status,
        submissions=submissions,
        revision=a.revision,
        assignee_unavailable_reason=unavail,
        review_note=a.review_note,
        capabilities=caps,
    )


class _UnresolvedCandidate:
    """An authorized unresolved assignment before its DTO is built (sort/page key)."""
    __slots__ = ("assignment", "task")

    def __init__(self, assignment, task):
        self.assignment, self.task = assignment, task

    @property
    def deadline_at(self):
        return self.task.deadline_at

    @property
    def assignment_id(self):
        return self.assignment.assignment_id


def _prime_assignment_details(session: Session, assignments) -> None:
    """Batch the submissions and file records _assignment_orm_to_dc reads per row.

    Only a clean read UOW keeps these hints. An assignment whose submissions share a
    timestamp keeps its own ordered query, so SQLite's tie order is unchanged; the
    converter still reads every value and applies its own fallbacks.
    """
    from read_context import prime_rows, prime_get, reusable
    ids = list(dict.fromkeys(a.assignment_id for a in assignments))
    if not ids or not reusable(session):
        return
    by_assignment = {aid: [] for aid in ids}
    for offset in range(0, len(ids), 500):
        for row in session.query(SubmissionORM).filter(SubmissionORM.assignment_id.in_(ids[offset:offset+500])).order_by(
                SubmissionORM.submitted_at.asc()):
            by_assignment[row.assignment_id].append(row)
    file_ids = set()
    for aid, rows in by_assignment.items():
        if len({row.submitted_at for row in rows}) == len(rows):
            prime_rows(session, "assignment.submissions", aid, rows)
        for row in rows:
            try:
                values = json.loads(row.files_json or "[]")
            except Exception:
                continue
            if isinstance(values, list):
                file_ids.update(value for value in values if isinstance(value, str))
    found = {}
    ordered = sorted(file_ids)
    for offset in range(0, len(ordered), 500):
        for row in session.query(FileRecordORM).filter(FileRecordORM.file_id.in_(ordered[offset:offset+500])):
            found[row.file_id] = row
    for file_id in ordered:
        prime_get(session, FileRecordORM, file_id, found.get(file_id))


def _task_caps(t: TaskORM, uid: int, table: dict, facts=None) -> list[str]:
    """Capabilities of a task or assignment, by the policy actions in `table`.

    ``facts`` (tracker.TaskFacts of this task) supplies the same checks computed
    once for the whole task DTO instead of once per assignment and table.
    """
    import access
    if facts is not None and facts.task is not t:
        facts = None
    if not (facts.readable(uid) if facts is not None else db.can_read_task(uid,t)):return []
    rel = facts.relations(uid) if facts is not None else access.relations(uid, t.scope_kind, t.scope_id)
    state = facts.season_state() if facts is not None else access.season_state(t.season_id)
    from tracker import can_edit_public, is_control_task
    with db._session() as session:
        administrative = facts.control() if facts is not None else is_control_task(session, t.task_id)
        return [
            cap
            for cap, action in table.items()
            if not (
                (t.scope_kind == "queue" or administrative)
                and action
                in {"task.inputs.view", "task.inputs.edit", "task.dates.edit", "task.review", "task.add_assignment"}
            )
            and (
                can_edit_public(session, t, uid, facts=facts)
                if action == "task.edit"
                else access.allowed(uid, action, t.scope_kind, t.scope_id, state=state, rel=rel)
            )
        ]


def _task_orm_to_dc(session: Session, t: TaskORM, current_user_id: Optional[int] = None) -> TaskPublicDC:
    from read_context import orm_rows
    from tracker import TaskFacts
    # One calculation's access facts for this task; commands build it after their
    # last write. Dropped at any change, never kept after this DTO.
    facts = TaskFacts(session, t)
    a_orms = orm_rows(session, "tracker.rows", (AssignmentORM, (("task_id", t.task_id),)),
                      lambda:session.query(AssignmentORM).filter(AssignmentORM.task_id == t.task_id).all())
    assignments = [_assignment_orm_to_dc(session, a, current_user_id, facts=facts) for a in a_orms]
    caps = ["comment_task"]
    if current_user_id:
        caps += _task_caps(t, current_user_id, {
            "view_assessment_inputs": "task.inputs.view",
            "edit_task": "task.edit",
            "edit_assessment_inputs": "task.inputs.edit",
            "edit_assessment_dates": "task.dates.edit",
            "view_unresolved_assignments": "task.review",
        }, facts=facts)
    desc_body = ""
    try:
        dj = json.loads(t.description_json or "{}")
        if isinstance(dj, dict):
            desc_body = dj.get("body", "")
        else:
            desc_body = str(t.description_json or "")
    except Exception:
        desc_body = str(t.description_json or "")

    result = TaskPublicDC(
        task_id=t.task_id,
        season_id=t.season_id,
        scope=ScopeRefDC(kind=t.scope_kind, id=t.scope_id),
        title=t.title,
        description=RichTextDC(format="markdown", body=desc_body),
        deadline_at=t.deadline_at,
        assignments=assignments,
        revision=t.revision,
        capabilities=caps,
    )
    from tracker import enrich_task
    return enrich_task(session, t, result, current_user_id, facts=facts)


def _comment_orm_to_dc(session: Session, c: CommentORM, current_user_id: Optional[int] = None) -> CommentDC:
    from former_profiles import work_author
    author_ref = work_author(session, c.author_user_id) or UserRefDC(user_id=c.author_user_id, display_name=f"Участник {c.author_user_id}", avatar_url=None)
    from tracker import can_edit_comment, can_comment
    caps = ["edit_comment"] if current_user_id and can_edit_comment(session,c,current_user_id) else []
    task = session.get(TaskORM, c.task_id) if current_user_id else None
    if task and can_comment(session, task, current_user_id):
        caps += ["toggle_comment_checklist", "delete_comment"]
    hist = []
    try:
        hist = json.loads(c.history_json or "[]")
    except Exception:
        pass
    content_body = ""
    try:
        cj = json.loads(c.content_json or "{}")
        if isinstance(cj, dict):
            content_body = cj.get("body", "")
        else:
            content_body = str(c.content_json or "")
    except Exception:
        content_body = str(c.content_json or "")

    return CommentDC(
        comment_id=c.comment_id,
        revision=c.revision,
        task_id=c.task_id,
        author=author_ref,
        content=RichTextDC(format="markdown", body=content_body),
        created_at=c.created_at,
        updated_at=c.updated_at,
        history=hist,
        capabilities=caps,
        attachments=[FileRefDC(**ref) for ref in __import__('tracker')._file_refs(session, json.loads(c.files_json or '[]'))],
    )


def _merit_orm_to_dc(session: Session, m: MeritORM, current_user_id: Optional[int] = None) -> MeritDC:
    u = session.get(UserORM, m.created_by_user_id)
    creator_ref = _user_to_ref_dc(u) or UserRefDC(user_id=m.created_by_user_id, display_name=f"Участник {m.created_by_user_id}", avatar_url=None)
    crit = CriteriaDC(**criteria_flags(m.criteria_json))
    recips = []
    try:
        recips = json.loads(m.recipients_json or "[]")
    except Exception:
        pass
    desc_text = ""
    try:
        dj = json.loads(m.description_json or "{}")
        if isinstance(dj, dict):
            desc_text = dj.get("body", "")
        else:
            desc_text = str(m.description_json or "")
    except Exception:
        desc_text = str(m.description_json or "")

    scope = ScopeRefDC(kind=m.scope_kind, id=m.scope_id) if (m.scope_kind and m.scope_id) else None
    from merit_rules import can_manage
    caps = ["edit_assessment_inputs"] if current_user_id and can_manage(m,current_user_id,True) else []
    return MeritDC(
        merit_id=m.merit_id,
        season_id=m.season_id,
        source_kind=m.source_kind,
        title=m.title,
        description=RichTextDC(format="markdown", body=desc_text),
        assigned_at=m.assigned_at,
        deadline_at=m.deadline_at,
        criteria=crit,
        recipients=recips,
        reason=m.reason or "",
        created_by=creator_ref,
        created_at=m.created_at,
        event_id=m.event_id,
        scope=scope,
        revision=m.revision,
        capabilities=caps,
    )


def _snapshot_avatar(user_id):
    """A snapshot shows today's avatar, not the stored link (A-MAT-16)."""
    from directory import current_avatars
    return current_avatars({"user_id": user_id, "avatar_url": None})["avatar_url"]


def _file_orm_to_dc(f: FileRecordORM) -> FileRecordDC:
    return FileRecordDC(
        file_id=f.file_id,
        owner_kind=f.owner_kind,
        owner_id=f.owner_id,
        purpose=f.purpose,
        name=f.name,
        mime_type=f.mime_type,
        size_bytes=f.size_bytes,
        uploaded_by_user_id=f.uploaded_by_user_id,
        state=f.state,
        created_at=f.created_at,
        expires_at=f.expires_at,
        download_url=f"/api/files/{f.file_id}/download",
    )


def _report_orm_to_dc(session: Session, r: ReportORM, current_user_id: Optional[int] = None, is_editor: bool = False) -> ReportDC:
    fids = []
    try:
        fids = json.loads(r.files_json or "[]")
    except Exception:
        pass
    file_refs = []
    for fid in fids:
        fr = session.get(FileRecordORM, fid)
        if fr:
            file_refs.append(FileRefDC(file_id=fr.file_id, name=fr.name, mime_type=fr.mime_type, size_bytes=fr.size_bytes))

    draft_title = None
    draft_content = None
    draft_files = None
    caps = (["view_report_versions"] if current_user_id and (
        is_editor or db.can_read_report(current_user_id, r, session)
    ) else [])

    if is_editor:
        caps += ["edit_report", "publish_report"]
        draft_title = r.draft_title if r.draft_title is not None else r.title
        d_body = r.draft_content_json if r.draft_content_json is not None else (r.content_json or "")
        draft_content = RichTextDC(format="markdown", body=d_body)
        dfids = []
        try:
            dfids = json.loads(r.draft_files_json or r.files_json or "[]")
        except Exception:
            pass
        d_refs = []
        for fid in dfids:
            fr = session.get(FileRecordORM, fid)
            if fr:
                d_refs.append(FileRefDC(file_id=fr.file_id, name=fr.name, mime_type=fr.mime_type, size_bytes=fr.size_bytes))
        draft_files = d_refs

    return ReportDC(
        report_id=r.report_id,
        season_id=r.season_id,
        report_series_id=r.report_series_id,
        owner_kind=r.owner_kind,
        owner_id=r.owner_id,
        kind=r.kind,
        title=r.title,
        content=RichTextDC(format="markdown", body=r.content_json or ""),
        files=file_refs,
        draft_title=draft_title,
        draft_content=draft_content,
        draft_files=draft_files,
        state=r.state,
        published_at=r.published_at,
        published_version=r.published_version,
        revision=r.revision,
        capabilities=caps,
    )


def _report_version_orm_to_dc(session: Session, rv: ReportVersionORM) -> ReportVersionDC:
    from former_profiles import work_author
    pub_ref = work_author(session, rv.published_by_user_id) or UserRefDC(user_id=rv.published_by_user_id, display_name=f"Участник {rv.published_by_user_id}", avatar_url=None)
    fids = []
    try:
        fids = json.loads(rv.files_json or "[]")
    except Exception:
        pass
    file_refs = []
    for fid in fids:
        fr = session.get(FileRecordORM, fid)
        if fr:
            file_refs.append(FileRefDC(file_id=fr.file_id, name=fr.name, mime_type=fr.mime_type, size_bytes=fr.size_bytes))
    return ReportVersionDC(
        report_id=rv.report_id,
        version=rv.version,
        title=rv.title,
        content=RichTextDC(format="markdown", body=rv.content_json or ""),
        files=file_refs,
        published_at=rv.published_at,
        published_by=pub_ref,
    )


def _notification_orm_to_dc(n: NotificationORM) -> NotificationDC:
    pl = {}
    try:
        pl = json.loads(n.payload_json or "{}")
    except Exception:
        pass
    return NotificationDC(
        notification_id=n.notification_id,
        user_id=n.user_id,
        kind=n.kind,
        payload=pl,
        is_read=bool(n.is_read),
        created_at=n.created_at,
    )


def _assessment_inputs_dc(a: AssignmentORM, t: TaskORM, uid: int) -> AssessmentInputsDC:
    import access
    return AssessmentInputsDC(
        assignment_id=a.assignment_id,
        hours=a.hours,
        evaluation=a.evaluation,
        effective_completed_at=a.effective_completed_at,
        revision=a.inputs_revision,workflow_revision=a.inputs_revision,workflow_status=a.status,
        capabilities=access.inputs_caps(uid, t.scope_kind, t.scope_id, t.season_id),
    )


def _recalculate_assignment_contribution(session: Session, a: AssignmentORM, t: TaskORM, *, meta=None, record_completion=True):
    from tracker_status import BACKLOG
    if meta is None:
        meta = session.query(TaskTrackerORM).filter_by(task_id=t.task_id).one_or_none()
    if t.scope_kind == "queue" or (meta and (meta.status == "cancelled" or meta.task_type == BACKLOG)):
        session.query(ContributionORM).filter_by(assignment_id=a.assignment_id).delete(synchronize_session=False)
        return  # independent queues, cancelled tasks and backlogs do not earn task credit
    from domain_models import KkrControlEpicORM
    if session.query(KkrControlEpicORM).filter_by(task_id=t.task_id).first():
        return  # administrative control tickets are never credited as performed work
    if a.status in ("accepted", "not_completed") and a.evaluation is not None:
        from task_seasons import require_season
        require_season(t)
        crit_dict = {}
        try:
            crit_dict = json.loads(t.criteria_json or "{}")
        except Exception:
            pass
        eff_comp = a.effective_completed_at
        if not eff_comp and a.status == "accepted":
            from task_completion import completion_at
            eff_comp = completion_at(session,t,meta)
            if not eff_comp:
                last_sub = session.query(SubmissionORM).filter_by(assignment_id=a.assignment_id).order_by(SubmissionORM.submitted_at.desc()).first()
                eff_comp = last_sub.submitted_at if last_sub else None
            if eff_comp and record_completion:
                a.effective_completed_at = eff_comp
                a.completion_overridden = False
        from season_formula import season_rules
        from task_completion import kkr_issue_date
        rules, version = season_rules(session, t.season_id)
        score = calculate_kkr_score(
            assigned_at_str=kkr_issue_date(t.created_at, meta.starts_at if meta else None),
            deadline_at_str=t.deadline_at,
            criteria_dict=crit_dict,
            hours=a.hours,
            evaluation=a.evaluation,
            effective_completed_at_str=eff_comp,
            rules=rules,
        )
        if score is not None:
            contrib = session.query(ContributionORM).filter(
                ContributionORM.assignment_id == a.assignment_id
            ).first()
            source_kind = {"block": "block_task", "subevent": "subevent_task", "event": "event_task", "chair": "chair_task"}[t.scope_kind]
            if contrib:
                contrib.season_id = t.season_id
                contrib.score = score
                contrib.calculation_version = version
                contrib.source_kind = source_kind
                contrib.source_id = t.scope_id
                contrib.source_title = t.title
                contrib.updated_at = datetime.now(timezone.utc).isoformat()
            else:
                contrib = ContributionORM(
                    contribution_id=f"contrib-{a.assignment_id}",
                    season_id=t.season_id,
                    participant_id=accounting_participant_id(a.assignee_user_id),
                    user_id=a.assignee_user_id,
                    source_kind=source_kind,
                    source_id=t.scope_id,
                    source_title=t.title,
                    score=score,
                    calculation_version=version,
                    assignment_id=a.assignment_id,
                    created_at=datetime.now(timezone.utc).isoformat(),
                )
                session.add(contrib)
        else:
            session.query(ContributionORM).filter(
                ContributionORM.assignment_id == a.assignment_id
            ).delete(synchronize_session=False)
    else:
        session.query(ContributionORM).filter(
            ContributionORM.assignment_id == a.assignment_id
        ).delete(synchronize_session=False)


def refresh_task_start_accounting(session, task, meta, season, uid, reason, *, allow_closed=False):
    """Reprice work already credited after a change to the task's issue date."""
    if season is None or task.scope_kind == "queue":
        return
    if season.state == "closed":
        import access
        if not allow_closed or not access.allowed(uid, "summary.correct"):
            return
    assignments = session.query(AssignmentORM).join(
        ContributionORM, ContributionORM.assignment_id == AssignmentORM.assignment_id
    ).filter(
        AssignmentORM.task_id == task.task_id,
        ContributionORM.season_id == season.season_id,
        ContributionORM.score.is_not(None),
    ).all()
    if not assignments:
        return
    from season_summaries import refresh, store_snapshot
    if season.state == "closed":
        store_snapshot(session, season.season_id, uid, "Preserved before task start correction", capture_analytics=False)
    for assignment in assignments:
        _recalculate_assignment_contribution(session, assignment, task, meta=meta, record_completion=False)
    refresh(session, season.season_id, uid, reason)


def _recalculate_merit_contribution(session: Session, m: MeritORM):
    crit_dict = {}
    try:
        crit_dict = json.loads(m.criteria_json or "{}")
    except Exception:
        pass
    recipients = []
    try:
        recipients = json.loads(m.recipients_json or "[]")
    except Exception:
        pass

    seen_uids = set()
    from season_summaries import chair_merit_table_id
    source_id = chair_merit_table_id(m.season_id) if m.source_kind == "chair_merit" else (m.scope_id if m.scope_kind else m.event_id) or "merit"
    now_str = datetime.now(timezone.utc).isoformat()
    from season_formula import season_rules
    rules, version = season_rules(session, m.season_id)

    for r in recipients:
        uid = r.get("user_id")
        if uid is None:
            continue
        seen_uids.add(uid)
        hrs = r.get("hours", 0.0)
        ev = r.get("evaluation")
        comp = r.get("completed_at")
        score = calculate_kkr_score(
            assigned_at_str=m.assigned_at,
            deadline_at_str=m.deadline_at,
            criteria_dict=crit_dict,
            hours=hrs,
            evaluation=ev,
            effective_completed_at_str=comp,
            rules=rules,
        )
        contrib_id = f"contrib-{m.merit_id}-{uid}"
        contrib = session.query(ContributionORM).filter(
            ContributionORM.contribution_id == contrib_id
        ).first()
        if not contrib:
            contrib = session.query(ContributionORM).filter(
                ContributionORM.merit_id == m.merit_id,
                ContributionORM.user_id == uid,
            ).first()
        if contrib:
            contrib.season_id = m.season_id
            contrib.score = score if score is not None else 0.0
            contrib.calculation_version = version
            contrib.source_kind = m.source_kind
            contrib.source_id = source_id
            contrib.source_title = m.title
            contrib.updated_at = now_str
        else:
            contrib = ContributionORM(
                contribution_id=contrib_id,
                season_id=m.season_id,
                participant_id=accounting_participant_id(uid),
                user_id=uid,
                source_kind=m.source_kind,
                source_id=source_id,
                source_title=m.title,
                score=score if score is not None else 0.0,
                calculation_version=version,
                merit_id=m.merit_id,
                created_at=now_str,
            )
            session.add(contrib)

    # Delete any removed recipients' contributions
    all_merit_contribs = session.query(ContributionORM).filter(
        ContributionORM.merit_id == m.merit_id
    ).all()
    for c in all_merit_contribs:
        if c.user_id not in seen_uids:
            session.delete(c)


class _SeasonBonusInputs:
    """One explicit projection's inputs, valid only during this service call.

    Mark writes cannot use the read-only UOW memo. These materialized identities
    and facts avoid repeated negative PK/ACL queries without a reusable cache.
    Authorization still runs against the central task policy after calculation.
    """
    def __init__(self, session, season_id, *, users=None, contributions=None):
        from collections import defaultdict
        from domain_models import AccountArchiveORM, BlockMetaORM, MembershipORM
        from directory import avatar_urls
        self.session=session
        self.season=session.get(SeasonORM,season_id)
        from service_account import visible
        self.users = users if users is not None else session.query(UserORM).options(joinedload(UserORM.contact)).filter(visible()).all()
        self.users_by_id={user.user_id:user for user in self.users}
        avatars=avatar_urls(session,self.users)
        self.refs={user.user_id:_user_ref_with_avatar(user,avatars[user.user_id]) for user in self.users}
        self.archives={row.user_id:row for row in session.query(AccountArchiveORM)}
        self.blocks=session.query(BlockORM).all()
        self.blocks_by_name={block.name:block for block in self.blocks}
        self.block_meta={row.legacy_name:row for row in session.query(BlockMetaORM)}
        self.master_roles={}
        self.master_users=set()
        for row in session.query(RoleAssignmentORM).filter_by(role="master",scope_kind="block"):
            self.master_roles.setdefault(row.scope_id,row.user_id)
            self.master_users.add(row.user_id)
        self.master_users.update(block.master_user_id for block in self.blocks if block.master_user_id is not None)
        self.memberships=defaultdict(list)
        for row in session.query(MembershipORM):self.memberships[row.block_id].append(row)
        self.contributions = contributions if contributions is not None else session.query(ContributionORM).filter_by(season_id=season_id).all()
        self.by_source = defaultdict(list)
        for row in self.contributions:
            self.by_source[(row.source_kind, row.source_id)].append(row)

    def current_contributions(self):
        """Raw credits for an unapproved season. Replace any recorded bonuses in memory.

        Compute the full team basis before filtering by participant or source.
        Both consumers apply the season coefficient to each resulting credit.
        """
        from leadership_bonuses import BONUSES, season_bonuses
        season_id = self.season.season_id
        masters = _calculate_master_bonuses_for_session(self.session, season_id, prepared=self)
        extra, _ = season_bonuses(self.session, season_id, masters, self.contributions)
        yield from (row for row in self.contributions if row.source_kind not in BONUSES)
        for master in masters:
            if master.recipient_participant_id and master.amount > 0:
                yield ContributionORM(
                    season_id=season_id, participant_id=master.recipient_participant_id,
                    source_kind="master_bonus", source_id=master.block_id, score=master.amount,
                )
        yield from extra

    def participant_id(self, uid):
        if not isinstance(uid,int):return accounting_participant_id(uid,self.session)
        archived=self.archives.get(uid)
        return archived.anonymous_participant_id if archived and archived.purged_at else f"participant-{uid}"

    def user(self, uid):
        # Preserve the old lookup/coercion behavior for malformed legacy roster
        # identities instead of inventing a person from a name or numeric string.
        return self.users_by_id.get(uid) or self.session.get(UserORM,uid)

    def user_ref(self, uid):
        from dataclasses import replace
        ref=self.refs.get(uid)
        if ref is None:return _user_to_ref_dc(self.user(uid))
        return replace(ref)


class _SeasonSummaryData(_SeasonBonusInputs):
    def __init__(self, session, season_id):
        from collections import defaultdict
        from domain_models import ParticipationORM, KkrControlEpicORM
        super().__init__(session, season_id)
        self.by_user = defaultdict(list)
        for row in self.contributions:
            self.by_user[row.user_id].append(row)
        self.accounting_task_ids=session.query(TaskORM.task_id).filter(TaskORM.season_id==season_id,
            TaskORM.scope_kind.in_(("block","subevent","event","chair")),
            ~TaskORM.task_id.in_(session.query(KkrControlEpicORM.task_id)))
        self.assigned_users={uid for (uid,) in session.query(AssignmentORM.assignee_user_id).filter(AssignmentORM.task_id.in_(self.accounting_task_ids)).distinct()}
        self.evaluated_counts=dict(session.query(AssignmentORM.assignee_user_id,func.count()).filter(
            AssignmentORM.task_id.in_(self.accounting_task_ids),AssignmentORM.status.in_(["accepted","not_completed"]),
            AssignmentORM.evaluation.isnot(None)).group_by(AssignmentORM.assignee_user_id))
        archived_ids={self.participant_id(user.user_id) for user in self.users if user.banned or user.account_state!="active"}
        self.participation=defaultdict(list)
        if archived_ids:
            from sqlalchemy import or_
            predicate=ParticipationORM.participant_id.in_([identity for identity in archived_ids if identity is not None])
            if None in archived_ids:predicate=or_(predicate,ParticipationORM.participant_id.is_(None))
            for row in session.query(ParticipationORM).filter(predicate):
                self.participation[row.participant_id].append(row)

    def ensure_block_meta(self, name):
        meta=self.block_meta.get(name)
        if meta is None:
            from domain_seed import meta_for
            meta=meta_for(self.session,name);self.block_meta[name]=meta
        return meta


def _calculate_master_bonuses_for_session(session: Session, season_id: str, *, prepared=None, block=None) -> list[MasterBonusDC]:
    if block is not None:
        blocks = [block]
    else:
        blocks = prepared.blocks if prepared is not None else session.query(BlockORM).all()
    from leadership_bonuses import role_holders
    deputies = role_holders(session, "block", [b.name for b in blocks], ["deputy_master"])
    bonuses = []
    for b in blocks:
        master_uid = b.master_user_id
        if not master_uid:
            r = None if prepared is not None else session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "block",
                RoleAssignmentORM.scope_id == b.name,
                RoleAssignmentORM.role == "master",
            ).first()
            if prepared is not None:
                master_uid=prepared.master_roles.get(b.name)
            elif r:
                master_uid = r.user_id

        candidate_uids = set()
        if b.arr_of_human:
            try:
                candidate_uids.update(json.loads(b.arr_of_human))
            except Exception:
                pass

        from domain_models import MembershipORM,BlockMetaORM
        from participation import dt
        meta=prepared.block_meta.get(b.name) if prepared is not None else session.query(BlockMetaORM).filter_by(legacy_name=b.name).first()
        period=prepared.season if prepared is not None else session.get(SeasonORM,season_id)
        if meta:
            members=prepared.memberships[meta.block_id] if prepared is not None else session.query(MembershipORM).filter_by(block_id=meta.block_id)
            for member in members:
                if member.user_id is not None and (not member.joined_at or dt(member.joined_at)<=dt(period.ends_at)) and (not member.left_at or dt(member.left_at)>=dt(period.starts_at)):
                    candidate_uids.add(member.user_id)

        contribs = prepared.by_source[("block_task",b.name)] if prepared is not None else session.query(ContributionORM).filter(
            ContributionORM.season_id == season_id,
            ContributionORM.source_kind == "block_task",
            ContributionORM.source_id == b.name,
        ).all()
        outside_deputies = deputies[b.name, "deputy_master"] - candidate_uids
        for c in contribs:
            if c.user_id not in outside_deputies:
                candidate_uids.add(c.user_id)

        member_scores = {uid: [] for uid in candidate_uids}
        for c in contribs:
            member_scores.setdefault(c.user_id, []).append(c.score or 0.0)
        member_task_scores = {uid: math.fsum(values) for uid, values in member_scores.items()}

        basis_items = []
        for uid in sorted(candidate_uids):
            u_ref = (prepared.user_ref(uid) if prepared is not None else _user_to_ref_dc(session.get(UserORM, uid))) or UserRefDC(user_id=uid, display_name=f"Участник {uid}", avatar_url=None)
            score = member_task_scores.get(uid, 0.0)
            included = False
            exclusion = None
            if master_uid is not None and uid == master_uid:
                exclusion = "master"
            elif score <= 0:
                exclusion = "non_positive"
            else:
                included = True
            basis_items.append(
                MasterBonusBasisItemDC(
                    participant_id=prepared.participant_id(uid) if prepared is not None else accounting_participant_id(uid),
                    user=u_ref,
                    member_task_score=score,
                    included=included,
                    exclusion=exclusion,
                )
            )

        eligible = [item for item in basis_items if item.included]
        eligible_count = len(eligible)
        amount = math.fsum(item.member_task_score for item in eligible) / eligible_count if eligible_count > 0 else 0.0

        recip_u = (prepared.user(master_uid) if prepared is not None else session.get(UserORM, master_uid)) if master_uid else None
        recip_ref = (prepared.user_ref(master_uid) if prepared is not None else _user_to_ref_dc(recip_u)) if recip_u else None
        season_row = prepared.season if prepared is not None else session.get(SeasonORM, season_id)
        is_final = bool(season_row and season_row.state == "closed")

        bonuses.append(
            MasterBonusDC(
                bonus_id=f"bonus-{season_id}-{b.name}",
                season_id=season_id,
                block_id=b.name,
                recipient_participant_id=(prepared.participant_id(master_uid) if prepared is not None else accounting_participant_id(master_uid)) if master_uid else None,
                recipient=recip_ref,
                eligible_organizer_count=eligible_count,
                amount=amount,
                basis=basis_items,
                calculation_version="master_bonus_v1",
                is_final=is_final,
            )
        )
    return bonuses


def _recalculate_closed_master_bonuses_for_session(session: Session, season_id: str):
    bonuses = session.query(MasterBonusORM).filter(MasterBonusORM.season_id == season_id).all()
    for mb in bonuses:
        basis_items_data = []
        try:
            basis_items_data = json.loads(mb.basis_json or "[]")
        except Exception:
            pass
        if not basis_items_data:
            continue

        new_basis = []
        for item in basis_items_data:
            uid = item.get("user", {}).get("user_id")
            pid = item.get("participant_id") or (accounting_participant_id(uid) if uid is not None else None)
            if not pid:
                continue
            contribs = (
                session.query(ContributionORM)
                .filter(
                    ContributionORM.season_id == season_id,
                    ContributionORM.source_kind == "block_task",
                    ContributionORM.source_id == mb.block_id,
                    ContributionORM.participant_id == pid,
                )
                .all()
            )
            score = math.fsum(c.score or 0.0 for c in contribs)

            included = False
            exclusion = None
            if item.get("exclusion") == "master" or pid == mb.recipient_participant_id or (uid is not None and uid == mb.recipient_user_id):
                exclusion = "master"
            elif score <= 0:
                exclusion = "non_positive"
            else:
                included = True

            new_basis.append(
                {
                    "participant_id": pid,
                    "user": item.get("user"),
                    "member_task_score": score,
                    "included": included,
                    "exclusion": exclusion,
                }
            )

        eligible = [b for b in new_basis if b["included"]]
        eligible_count = len(eligible)
        amount = math.fsum(b["member_task_score"] for b in eligible) / eligible_count if eligible_count > 0 else 0.0

        mb.eligible_organizer_count = eligible_count
        mb.amount = amount
        mb.basis_json = json.dumps(new_basis)

        if mb.recipient_user_id:
            mb.recipient_participant_id = accounting_participant_id(mb.recipient_user_id)
            c = (
                session.query(ContributionORM)
                .filter(
                    ContributionORM.season_id == season_id,
                    ContributionORM.bonus_id == mb.bonus_id,
                )
                .first()
            )
            if amount > 0:
                if c:
                    c.score = amount
                    c.updated_at = datetime.now(timezone.utc).isoformat()
                else:
                    c = ContributionORM(
                        contribution_id=f"contrib-{mb.bonus_id}",
                        season_id=season_id,
                        participant_id=mb.recipient_participant_id,
                        user_id=mb.recipient_user_id,
                        source_kind="master_bonus",
                        source_id=mb.block_id,
                        source_title=f"Мастер: {mb.block_id}",
                        score=amount,
                        calculation_version="master_bonus_v1",
                        bonus_id=mb.bonus_id,
                        created_at=datetime.now(timezone.utc).isoformat(),
                    )
                    session.add(c)
            else:
                if c:
                    c.score = 0.0
                    c.updated_at = datetime.now(timezone.utc).isoformat()


def _calculate_season_summary_for_session(session: Session, season_id: str, is_approved: bool = False, current_user_id: Optional[int] = None) -> SeasonSummaryDC:
    prepared = _SeasonSummaryData(session,season_id)
    all_users = prepared.users
    included_users = []
    for u in all_users:
        is_arch = bool(u.banned or getattr(u, "account_state", "active") != "active")
        if not is_arch:
            included_users.append(u)
        else:
            from participation import dt
            season=prepared.season
            participated=any(dt(p.started_at)<dt(season.ends_at) and (not p.ended_at or dt(p.ended_at)>dt(season.starts_at)) for p in prepared.participation[prepared.participant_id(u.user_id)])
            if participated:
                included_users.append(u)
                continue
            has_contrib = bool(prepared.by_user[u.user_id])
            if has_contrib:
                included_users.append(u)
            elif u.user_id in prepared.assigned_users:
                included_users.append(u)

    prev_ranks: dict[int, int] = {}
    prev_decisions: dict[int, list[str]] = {}
    season_orm = session.get(SeasonORM, season_id)
    if season_orm and season_orm.previous_season_id:
        prev_sum = session.query(SeasonSummaryORM).filter(
            SeasonSummaryORM.season_id == season_orm.previous_season_id,
            SeasonSummaryORM.state == "approved",
        ).first()
        if prev_sum and prev_sum.rows_json:
            try:
                for r in json.loads(prev_sum.rows_json):
                    uid = r.get("user", {}).get("user_id")
                    if uid:
                        prev_ranks[uid] = r.get("rank")
                        prev_decisions[uid] = r.get("decisions", [])
            except Exception:
                pass

    curr_decisions: dict[int, list[str]] = {}
    dec_rows = session.query(SeasonDecisionORM).filter(SeasonDecisionORM.season_id == season_id).all()
    for dr in dec_rows:
        try:
            curr_decisions[dr.user_id] = json.loads(dr.decisions_json or "[]")
        except Exception:
            curr_decisions[dr.user_id] = []

    from collections import defaultdict
    by_participant = defaultdict(list)
    for credit in prepared.contributions if is_approved else prepared.current_contributions():
        by_participant[credit.participant_id].append(credit)
    rows: list[SummaryRowDC] = []
    for u in included_users:
        participant_id = prepared.participant_id(u.user_id)
        u_ref = prepared.user_ref(u.user_id) or UserRefDC(user_id=u.user_id, display_name=f"Участник {u.user_id}", avatar_url=None)
        group_num = u.contact.group_number if u.contact else None
        category = getattr(u, "category", "activist") or "activist"
        user_blocks = _parse_blocks(u.blocks) if u.blocks else []
        blocks_dc = [SummaryRowBlockDC(block_id=prepared.ensure_block_meta(b).block_id, name=b) for b in user_blocks if b in prepared.blocks_by_name]
        is_master = u.user_id in prepared.master_users
        is_archived = bool(u.banned or getattr(u, "account_state", "active") != "active")

        from season_summaries import totals
        source_scores = [SummaryRowSourceScoreDC(**x) for x in totals(
            session, season_id, participant_id, contributions=by_participant[participant_id]
        )]
        total_score = math.fsum(source.score for source in source_scores)

        eval_count = prepared.evaluated_counts.get(u.user_id,0)

        rows.append(
            SummaryRowDC(
                participant_id=participant_id,
                user=u_ref,
                group_number=group_num,
                category=category,
                blocks=blocks_dc,
                is_master=is_master,
                is_archived=is_archived,
                source_scores=source_scores,
                total_score=total_score,
                evaluated_task_count=eval_count,
                rank=1,
                previous_rank=prev_ranks.get(u.user_id),
                decisions=curr_decisions.get(u.user_id, []),
                previous_decisions=prev_decisions.get(u.user_id, []),
            )
        )

    from season_summaries import rerank
    rerank(rows)

    summary_state = "approved" if is_approved else "draft"
    caps = ["view_summary", "export_xlsx"]
    import access
    if summary_state == "approved":
        caps.append("correct_summary")
        if access.allowed(access.actor_id.get(), "summary.decide", state="closed"):
            caps.append("edit_decisions")
    elif access.allowed(current_user_id or access.actor_id.get(), "summary.decide", state=season_orm.state if season_orm else None):
        # A planned season's draft is read, not marked (SE-21); open and summarizing follow the rule too.
        caps.append("edit_decisions")

    summary_orm = session.query(SeasonSummaryORM).filter(SeasonSummaryORM.season_id == season_id).first()
    version = summary_orm.version if summary_orm else 1
    approved_at = summary_orm.approved_at if (summary_orm and summary_orm.state == "approved") else None

    return SeasonSummaryDC(
        season_id=season_id,
        state=summary_state,
        version=version,
        approved_at=approved_at,
        rows=rows,
        capabilities=caps,
    )


_active_session = ContextVar("profkom_unit_of_work", default=None)


class _SessionLease:
    """Nested service calls flush; only the outer operation commits/closes."""
    def __init__(self, session):
        self.session = session
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def commit(self):
        self.session.flush()
    def __getattr__(self, name):
        return getattr(self.session, name)


WRITE_LOCK_LOG_MS = 200
_write_lock_log = logging.getLogger("profkom.write_lock")


def _report_write_lock(label, started, acquired, released):
    """Wait = until BEGIN IMMEDIATE returned; hold = from then until the lock is free."""
    wait = ((acquired if acquired is not None else released) - started) * 1000
    hold = (released - acquired) * 1000 if acquired is not None else 0.0
    if wait > WRITE_LOCK_LOG_MS or hold > WRITE_LOCK_LOG_MS:
        _write_lock_log.warning("write unit %s waited %.0f ms and held the write lock %.0f ms",
                                label or "-", wait, hold)


def _same_moment(left, right) -> bool:
    if not left or not right:
        return not left and not right
    try:
        from participation import dt
        return dt(left) == dt(right)
    except (ValueError, TypeError, AttributeError, InvalidInput):
        return left == right


def _merit_state(m: "MeritORM") -> dict:
    """The fields of a merit record that its history shows, as stored."""
    return dict(title=m.title, description=json.loads(m.description_json or "{}"),
                assigned_at=m.assigned_at, deadline_at=m.deadline_at,
                criteria=json.loads(m.criteria_json or "{}"), recipients=json.loads(m.recipients_json or "[]"))


def _merit_changed(field: str, old, new) -> bool:
    if field in ("assigned_at", "deadline_at"):
        return not _same_moment(old, new)
    if field == "criteria":
        return {k for k, v in (old or {}).items() if v} != {k for k, v in (new or {}).items() if v}
    if field == "recipients":
        def rows(items):
            return {r.get("user_id"): r for r in items or [] if isinstance(r, dict)}
        before, after = rows(old), rows(new)
        return before.keys() != after.keys() or any(
            float(before[k].get("hours") or 0) != float(after[k].get("hours") or 0)
            or float(before[k].get("evaluation") or 0) != float(after[k].get("evaluation") or 0)
            or not _same_moment(before[k].get("completed_at"), after[k].get("completed_at")) for k in before)
    return old != new


def _merit_edit_audit(session, m: "MeritORM", before: dict, actor: int, reason: str, stamp: str) -> None:
    """One history entry per edit of a merit record (B9, owner 2026-11-08): the changed fields,
    old and new, with the editor and the reason. An edit that changes nothing writes nothing."""
    after = _merit_state(m)
    changed = [field for field in after if _merit_changed(field, before[field], after[field])]
    if changed:
        session.add(AuditLogORM(target_kind="merit", target_id=m.merit_id, changed_by_user_id=actor, reason=reason,
                                old_values_json=json.dumps({k: before[k] for k in changed}, ensure_ascii=False),
                                new_values_json=json.dumps({k: after[k] for k in changed}, ensure_ascii=False),
                                created_at=stamp))


class Database:
    """SQLAlchemy-backed database layer."""

    def __init__(self) -> None:
        self._SessionLocal = SessionLocal
        self._http_write_locks = WeakKeyDictionary()
        self._http_units = WeakKeyDictionary()

    def _session(self) -> Session:
        active = _active_session.get()
        return _SessionLease(active) if active is not None else self._SessionLocal()

    @asynccontextmanager
    async def async_atomic(self, write=True, label=None):
        """Keep the request context, without blocking the loop on SQLite locks.

        Waiting HTTP writers yield so the current request can commit. The
        synchronous atomic() remains available for scripts and domain services.
        A write unit that waits for or holds the write lock longer than
        WRITE_LOCK_LOG_MS is logged with ``label`` (method and path).
        """
        if _active_session.get() is not None:
            if write:
                invalidate_reads(_active_session.get())
            yield
            return
        lock = None
        loop = asyncio.get_running_loop()
        started = time.perf_counter()
        acquired = None
        if write:
            lock = self._http_write_locks.setdefault(loop, asyncio.Lock())
            await lock.acquire()
        try:
            async with self._http_units.setdefault(loop, asyncio.Semaphore(HTTP_UNITS)):
                with self._SessionLocal() as session:
                    if write:
                        await to_thread.run_sync(lambda: session.execute(text("BEGIN IMMEDIATE")))
                        acquired = time.perf_counter()
                    token = _active_session.set(session)
                    try:
                        if write:
                            with hold_identities(session):
                                yield
                                await to_thread.run_sync(session.commit)
                        else:
                            with read_scope(session):
                                yield
                                await to_thread.run_sync(session.commit)
                    except BaseException:
                        await to_thread.run_sync(session.rollback)
                        raise
                    finally:
                        _active_session.reset(token)
        finally:
            if lock is not None:
                lock.release()
                _report_write_lock(label, started, acquired, time.perf_counter())

    @contextmanager
    def atomic(self, write=True):
        if _active_session.get() is not None:
            if write:
                invalidate_reads(_active_session.get())
            yield
            return
        with self._SessionLocal() as session:
            if write:
                session.execute(text("BEGIN IMMEDIATE"))
            token = _active_session.set(session)
            try:
                if write:
                    with hold_identities(session):
                        yield
                        session.commit()
                else:
                    with read_scope(session):
                        yield
                        session.commit()
            except BaseException:
                session.rollback()
                raise
            finally:
                _active_session.reset(token)

    # --- Sync Helpers ---

    @staticmethod
    def _check_departing_deputies(session, block_name, removed):
        # Both legacy roster writers must keep a serving deputy in the block.
        if removed and session.query(RoleAssignmentORM).filter_by(
            scope_kind="block", scope_id=block_name, role="deputy_master"
        ).filter(RoleAssignmentORM.user_id.in_(removed)).first():
            raise Conflict("Remove the deputy appointment first", "active_block_leader")

    def _sync_blocks_for_user(self, session: Session, user_id: int, new_blocks_raw: str, *, revoke_all=False) -> str:
        u = session.get(UserORM, user_id)
        c = session.get(ContactInfoORM, user_id)
        if not u and not c:
            return new_blocks_raw

        old_blocks = set(_parse_blocks(u.blocks if u else (c.blocks if c else "")))
        if revoke_all:
            # Archived rosters can still grant task and guide access even when
            # users.blocks is empty. Closed Membership rows retain the history.
            if new_blocks_raw:
                raise InvalidInput("Cannot assign blocks while revoking all access")
            for name, roster in session.query(BlockORM.name, BlockORM.arr_of_human):
                try:
                    roster_ids = json.loads(roster or "[]")
                except json.JSONDecodeError:
                    continue
                if isinstance(roster_ids, list) and user_id in roster_ids:
                    old_blocks.add(name)
        from block_lifecycle import archived_identities
        archived = archived_identities(session)
        available_blocks = {b.name for b in session.query(BlockORM.name).all() if b.name not in archived}
        requested_blocks = set(_parse_blocks(new_blocks_raw))
        
        # Only keep blocks that exist in BlockORM
        valid_requested_blocks = requested_blocks.intersection(available_blocks)
        
        added = valid_requested_blocks - old_blocks
        removed = old_blocks - valid_requested_blocks
        
        for b_name in added:
            b_orm = session.get(BlockORM, b_name)
            if b_orm:
                try:
                    user_ids = json.loads(b_orm.arr_of_human) if b_orm.arr_of_human else []
                except json.JSONDecodeError:
                    user_ids = []
                if user_id not in user_ids:
                    user_ids.append(user_id)
                    b_orm.arr_of_human = json.dumps(user_ids)
                    b_orm.cnt_of_human = len(user_ids)

        for b_name in removed:
            if b_name in archived and not revoke_all: continue
            self._check_departing_deputies(session, b_name, [user_id])
            b_orm = session.get(BlockORM, b_name)
            if b_orm:
                try:
                    user_ids = json.loads(b_orm.arr_of_human) if b_orm.arr_of_human else []
                except json.JSONDecodeError:
                    user_ids = []
                if user_id in user_ids:
                    user_ids = [uid for uid in user_ids if uid != user_id]
                    b_orm.arr_of_human = json.dumps(user_ids)
                    b_orm.cnt_of_human = len(user_ids)

        final_blocks_str = _format_blocks(sorted(list(valid_requested_blocks)))
        if u: u.blocks = final_blocks_str
        if c: c.blocks = final_blocks_str
        self._seed_block_memberships(session, added)
        return final_blocks_str

    def _seed_block_memberships(self, session: Session, block_names) -> None:
        """A legacy roster write creates the matching memberships in its own transaction;
        GET /blocks no longer repairs them (GL-05)."""
        if not block_names:
            return
        from domain_seed import meta_for, seed_members
        session.flush()
        for name in sorted(block_names):
            b = session.get(BlockORM, name)
            if b:
                seed_members(session, b, meta_for(session, name))

    def _sync_users_for_block(self, session: Session, block_name: str, new_user_ids: list[int]):
        from block_lifecycle import require_active
        require_active(session, block_name)
        b = session.get(BlockORM, block_name)
        if not b: return
        
        try:
            old_user_ids = set(json.loads(b.arr_of_human)) if b.arr_of_human else set()
        except json.JSONDecodeError:
            old_user_ids = set()
            
        new_user_ids_set = set(new_user_ids)
        
        added = new_user_ids_set - old_user_ids
        removed = old_user_ids - new_user_ids_set
        self._check_departing_deputies(session, block_name, removed)
        
        for u_id in added:
            u = session.get(UserORM, u_id)
            c = session.get(ContactInfoORM, u_id)
            if u:
                bl = set(_parse_blocks(u.blocks))
                bl.add(block_name)
                u.blocks = _format_blocks(sorted(list(bl)))
                if c: c.blocks = u.blocks
            elif c:
                bl = set(_parse_blocks(c.blocks))
                bl.add(block_name)
                c.blocks = _format_blocks(sorted(list(bl)))

        for u_id in removed:
            u = session.get(UserORM, u_id)
            c = session.get(ContactInfoORM, u_id)
            if u:
                bl = set(_parse_blocks(u.blocks))
                if block_name in bl:
                    bl.remove(block_name)
                    u.blocks = _format_blocks(sorted(list(bl)))
                if c: c.blocks = u.blocks
            elif c:
                bl = set(_parse_blocks(c.blocks))
                if block_name in bl:
                    bl.remove(block_name)
                    c.blocks = _format_blocks(sorted(list(bl)))

        # Update block record itself
        b.arr_of_human = json.dumps(list(new_user_ids_set))
        b.cnt_of_human = len(new_user_ids_set)
        if added:
            self._seed_block_memberships(session, [block_name])

    # --- Users & ContactInfo ---

    def _sync_admin_rights(self, session: Session, kkr_names: set[str]) -> None:
        # Retained for legacy membership synchronization. Names never grant roles.
        return

    def create_user_with_contact(
        self,
        contact: ContactInfoDC,
        user: UserDC,
    ) -> UserDC:
        with self._session() as session:
            u = UserORM(
                hashed_password=user.hashed_password,
                kkr_score=user.kkr_score,
                group_number=user.group_number,
                blocks="",  # Set via sync
                photo_url=user.photo_url,
                banned=user.banned,
                super_user=user.super_user,
                admin=user.admin,
                events_roles=user.events_roles,
                account_state=getattr(user, "account_state", "active") or "active",
                category=getattr(user, "category", "junior") or "junior",
            )
            session.add(u)
            session.flush()  # assign user_id

            c = ContactInfoORM(
                user_id=u.user_id,
                surname=contact.surname,
                name=contact.name,
                patronymic=contact.patronymic,
                kkr_name=contact.kkr_name,
                group_number=contact.group_number,
                location=contact.location,
                blocks="",  # Set via sync
                phone=contact.phone,
                vk=contact.vk,
                tg=contact.tg,
                email=contact.email,
                budget=contact.budget,
                gender=contact.gender,
                in_profcom=contact.in_profcom,
            )
            session.add(c)
            session.flush()  # ensure c is queryable by _sync_blocks_for_user
            
            # Synchronize blocks
            initial_blocks = user.blocks or contact.blocks
            if initial_blocks:
                self._sync_blocks_for_user(session, u.user_id, initial_blocks)

            # Registration or direct creation does not elevate admin privileges via string namesake
            if user.admin:
                u.admin = True

            session.commit()
            session.refresh(u)

            return _user_orm_to_dc(u)

    @memoized("database.user")
    def get_user(self, user_id: int) -> Optional[UserDC]:
        with self._session() as session:
            _note_user(user_id)
            u = session.get(UserORM, user_id)
            if not u:
                return None
            return _user_orm_to_dc(u)

    def get_user_by_name(self, kkr_name: str) -> Optional[UserDC]:
        if not kkr_name or not kkr_name.strip():
            return None
        with self._session() as session:
            u = (
                session.query(UserORM)
                .join(ContactInfoORM, ContactInfoORM.user_id == UserORM.user_id)
                .filter(ContactInfoORM.kkr_name == kkr_name)
                .first()
            )
            if not u:
                return None
            return _user_orm_to_dc(u)

    def get_user_by_email(self, email: str) -> Optional[UserDC]:
        """The account of an address, compared without case. Of several accounts whose
        addresses differ only in case, the exact one; without it, none (A-ROL-16)."""
        if not email or not email.strip():
            return None
        email = email.strip()
        with self._session() as session:
            rows = (
                session.query(UserORM, ContactInfoORM.email)
                .join(ContactInfoORM, ContactInfoORM.user_id == UserORM.user_id)
                .filter(func.lower(ContactInfoORM.email) == email.lower())
                .all()
            )
            if len(rows) > 1:
                rows = [row for row in rows if row[1].strip() == email]
                if len(rows) != 1:
                    logging.getLogger(__name__).warning("Several accounts share an e-mail address up to case; none chosen")
                    return None
            return _user_orm_to_dc(rows[0][0]) if rows else None

    def email_taken(self, email: str, except_user_id: Optional[int] = None) -> bool:
        """Whether another account uses the address, compared without case (A-ROL-16)."""
        if not email or not email.strip():
            return False
        with self._session() as session:
            q = session.query(ContactInfoORM.user_id).filter(func.lower(ContactInfoORM.email) == email.strip().lower())
            if except_user_id is not None:
                q = q.filter(ContactInfoORM.user_id != except_user_id)
            return q.first() is not None

    def get_contact(self, user_id: int) -> Optional[ContactInfoDC]:
        with self._session() as session:
            c = (
                session.query(ContactInfoORM)
                .options(joinedload(ContactInfoORM.user))
                .filter(ContactInfoORM.user_id == user_id)
                .first()
            )
            if not c:
                return None
            return _contact_orm_to_dc(c)

    def delete_user(self, user_id: int) -> None:
        with self._session() as session:
            delete_user_credentials(session, user_id)
            # Remove from all blocks
            u = session.get(UserORM, user_id)
            c = session.get(ContactInfoORM, user_id)
            kkr_name = c.kkr_name if c else ""

            # Clear master / hr links in blocks
            blocks_to_clean = session.query(BlockORM).filter(
                (BlockORM.master_user_id == user_id)
                | (BlockORM.master == kkr_name)
                | (BlockORM.hr == kkr_name)
            ).all()
            for blk in blocks_to_clean:
                if blk.master_user_id == user_id or (kkr_name and blk.master == kkr_name):
                    blk.master = ""
                    blk.master_user_id = None
                if kkr_name and blk.hr == kkr_name:
                    blk.hr = ""

            if u:
                user_blocks = _parse_blocks(u.blocks)
                for b_name in user_blocks:
                    b_orm = session.get(BlockORM, b_name)
                    if b_orm:
                        try:
                            user_ids = json.loads(b_orm.arr_of_human) if b_orm.arr_of_human else []
                        except json.JSONDecodeError:
                            user_ids = []
                        if user_id in user_ids:
                            user_ids.remove(user_id)
                            b_orm.arr_of_human = json.dumps(user_ids)
                            b_orm.cnt_of_human = len(user_ids)
                session.delete(u)
            if c:
                session.delete(c)
            session.commit()

    def update_user(self, user_id: int, **fields) -> Optional[UserDC]:
        with self._session() as session:
            u = session.get(UserORM, user_id)
            if not u:
                return None

            if "is_service" in fields:
                raise InvalidInput("The service account is made only by service_account.sync")
            if "blocks" in fields and fields["blocks"] is not None:
                new_blocks = self._sync_blocks_for_user(session, user_id, fields["blocks"])
                fields["blocks"] = new_blocks

            if (fields.get("banned") is True and not u.banned
                    or fields.get("account_state") in {"archived", "purged"} and u.account_state not in {"archived", "purged"}):
                session.query(BrowserSessionORM).filter_by(user_id=user_id).delete(synchronize_session=False)

            for k, v in fields.items():
                if v is None:
                    continue
                elif hasattr(u, k):
                    setattr(u, k, v)
            session.commit()
            session.refresh(u)
            return _user_orm_to_dc(u)

    def update_contact(self, user_id: int, **fields) -> Optional[ContactInfoDC]:
        with self._session() as session:
            c = session.get(ContactInfoORM, user_id)
            if not c:
                return None

            old_kkr_name = c.kkr_name
            new_kkr_name = fields.get("kkr_name")

            if "blocks" in fields and fields["blocks"] is not None:
                new_blocks = self._sync_blocks_for_user(session, user_id, fields["blocks"])
                fields["blocks"] = new_blocks

            for k, v in fields.items():
                if v is None:
                    continue
                if hasattr(c, k):
                    setattr(c, k, v)

            if new_kkr_name is not None and new_kkr_name != old_kkr_name:
                self._sync_admin_rights(session, {old_kkr_name, new_kkr_name})

            session.commit()
            session.refresh(c)
            return _contact_orm_to_dc(c)

    def list_contacts(self) -> List[ContactInfoDC]:
        from service_account import visible
        with self._session() as session:
            rows = (
                session.query(ContactInfoORM)
                .options(joinedload(ContactInfoORM.user))
                .filter(visible(ContactInfoORM.user_id))
                .all()
            )
            return [_contact_orm_to_dc(c) for c in rows]

    def filter_contacts(self, **criteria) -> List[ContactInfoDC]:
        with self._session() as session:
            from service_account import visible
            q = session.query(ContactInfoORM).options(joinedload(ContactInfoORM.user)).filter(visible(ContactInfoORM.user_id))
            if criteria.get("group_number") is not None:
                q = q.filter(ContactInfoORM.group_number == criteria["group_number"])
            if criteria.get("blocks") is not None:
                b_crit = criteria["blocks"]
                q = q.filter(
                    (ContactInfoORM.blocks == b_crit)
                    | (ContactInfoORM.blocks.like(f"{b_crit},%"))
                    | (ContactInfoORM.blocks.like(f"%,{b_crit}"))
                    | (ContactInfoORM.blocks.like(f"%,{b_crit},%"))
                )
            if criteria.get("in_profcom") is not None:
                q = q.filter(ContactInfoORM.in_profcom == criteria["in_profcom"])
            if criteria.get("budget") is not None:
                q = q.filter(ContactInfoORM.budget == criteria["budget"])
            rows = q.all()
            return [_contact_orm_to_dc(c) for c in rows]

    # --- Guides ---

    def list_guides(self) -> List[GuideDC]:
        with self._session() as session:
            rows = session.query(GuideORM).all()
            from domain_models import MaterialORM
            return [_guide_orm_to_dc(g) for g in rows if not session.query(MaterialORM).filter_by(legacy_guide_id=g.guide_id,deleted=True).first()]

    def get_guide(self, guide_id: int) -> Optional[GuideDC]:
        with self._session() as session:
            g = session.get(GuideORM, guide_id)
            from domain_models import MaterialORM
            if not g or session.query(MaterialORM).filter_by(legacy_guide_id=guide_id,deleted=True).first():
                return None
            return _guide_orm_to_dc(g)

    def create_guide(self, guide: GuideDC) -> GuideDC:
        with self._session() as session:
            g = GuideORM(
                title=guide.title,
                owner_block=guide.owner_block or "none",
                text=guide.text,
                description=guide.description or "",
                original_link=guide.original_link,
            )
            session.add(g)
            session.commit()
            session.refresh(g)
            return _guide_orm_to_dc(g)

    def delete_guide(self, guide_id: int) -> bool:
        with self._session() as session:
            g = session.get(GuideORM, guide_id)
            if not g:
                return False
            session.delete(g)
            session.commit()
            return True

    def get_user_block_names(self, user_id: int) -> list[str]:
        with self._session() as session:
            u = session.get(UserORM, user_id)
            c = session.get(ContactInfoORM, user_id)
            blocks: set[str] = set()
            if u and u.blocks:
                blocks.update(_parse_blocks(u.blocks))
            if c and c.blocks:
                blocks.update(_parse_blocks(c.blocks))
            # Also include blocks where user is assigned master
            mb = (
                session.query(BlockORM.name)
                .filter(BlockORM.master_user_id == user_id)
                .all()
            )
            for (b_name,) in mb:
                blocks.add(b_name)
            from block_lifecycle import archived_identities
            return list(blocks - archived_identities(session))

    @memoized("database.master_blocks")
    def get_user_master_block_names(self, user_id: int) -> list[str]:
        with self._session() as session:
            # Check explicit master_user_id first
            master_blocks = (
                session.query(BlockORM.name)
                .filter(BlockORM.master_user_id == user_id)
                .all()
            )
            if master_blocks:
                from block_lifecycle import archived_identities
                archived = archived_identities(session)
                return [b_name for (b_name,) in master_blocks if b_name not in archived]
            return []

    # --- ПГАС ---

    def list_pgas_entries(self) -> List[PgasEntryDC]:
        with self._session() as session:
            rows = (
                session.query(PgasEntryORM)
                .order_by(PgasEntryORM.entry_id.desc())
                .all()
            )
            return [_pgas_orm_to_dc(p) for p in rows]

    def get_pgas_entry(self, entry_id: int) -> Optional[PgasEntryDC]:
        with self._session() as session:
            p = session.get(PgasEntryORM, entry_id)
            if not p:
                return None
            return _pgas_orm_to_dc(p)

    def create_pgas_entry(self, entry: PgasEntryDC) -> PgasEntryDC:
        with self._session() as session:
            p = PgasEntryORM(
                title=entry.title,
                year=entry.year or 0,
                file_url=entry.file_url,
                file_name=entry.file_name or "",
                file_type=entry.file_type or "",
                created_at=entry.created_at or "",
                uploaded_by=entry.uploaded_by,
                half_year=entry.half_year,
                revision=1,
            )
            session.add(p)
            session.commit()
            session.refresh(p)
            return _pgas_orm_to_dc(p)

    def delete_pgas_entry(self, entry_id: int) -> bool:
        with self._session() as session:
            p = session.get(PgasEntryORM, entry_id)
            if not p:
                return False
            session.delete(p)
            session.commit()
            return True

    # --- Blocks ---

    def list_blocks(self) -> List[BlockDC]:
        with self._session() as session:
            rows = session.query(BlockORM).all()
            return [_block_orm_to_dc(b) for b in rows]

    def create_block(self, block: BlockDC) -> BlockDC:
        with self._session() as session:
            master_uid = block.master_user_id
            is_hr_val = bool(block.is_hr)

            b = BlockORM(
                name=block.name,
                master=block.master,
                hr=block.hr,
                cnt_of_human=0,
                arr_of_human="[]",
                is_hr=is_hr_val,
                master_user_id=master_uid,
            )
            session.add(b)
            session.flush()

            arr = list(block.arr_of_human) if block.arr_of_human else []
            if arr:
                seen = set()
                unique_arr = [x for x in arr if not (x in seen or seen.add(x))]
                from service_account import visible
                existing_uids = {
                    r[0]
                    for r in session.query(UserORM.user_id)
                    .filter(UserORM.user_id.in_(unique_arr), visible())
                    .all()
                }
                real_user_ids = [uid for uid in unique_arr if uid in existing_uids]
                if real_user_ids:
                    self._sync_users_for_block(session, block.name, real_user_ids)
                else:
                    b.arr_of_human = "[]"
                    b.cnt_of_human = 0

            self._sync_admin_rights(session, {block.master, block.hr})
            # A new block gets its stable identity and guide placeholder now, not on the
            # first GET /blocks (GL-05).
            from domain_seed import meta_for
            from materials import ensure_block_guide
            ensure_block_guide(session, meta_for(session, block.name).block_id)

            session.commit()
            session.refresh(b)
            return _block_orm_to_dc(b)

    def get_block(self, name: str) -> Optional[BlockDC]:
        with self._session() as session:
            b = session.get(BlockORM, name)
            if not b:
                return None
            return _block_orm_to_dc(b)

    def update_block(self, name: str, **fields) -> Optional[BlockDC]:
        with self._session() as session:
            from block_lifecycle import require_active
            require_active(session, name)
            b = session.get(BlockORM, name)
            if not b:
                return None

            affected_kkr_names = set()
            if "master" in fields and fields["master"] is not None:
                affected_kkr_names.add(b.master)
                affected_kkr_names.add(fields["master"])
                b.master = fields["master"]
                if "master_user_id" not in fields:
                    if fields["master"]:
                        from service_account import visible
                        mu = (
                            session.query(UserORM)
                            .join(ContactInfoORM, ContactInfoORM.user_id == UserORM.user_id)
                            .filter(ContactInfoORM.kkr_name == fields["master"], visible())
                            .first()
                        )
                        b.master_user_id = mu.user_id if mu else None
                    else:
                        b.master_user_id = None
            if "master_user_id" in fields:
                b.master_user_id = fields["master_user_id"]
            if "is_hr" in fields and fields["is_hr"] is not None:
                b.is_hr = bool(fields["is_hr"])
            if "hr" in fields and fields["hr"] is not None:
                affected_kkr_names.add(b.hr)
                affected_kkr_names.add(fields["hr"])
                b.hr = fields["hr"]

            arr = None
            if fields.get("arr_of_human") is not None:
                arr = list(fields["arr_of_human"])
            elif "master" in fields and fields["master"] is not None:
                try:
                    arr = json.loads(b.arr_of_human) if b.arr_of_human else []
                except json.JSONDecodeError:
                    arr = []

            if arr is not None:
                seen = set()
                unique_arr = [x for x in arr if not (x in seen or seen.add(x))]
                from service_account import visible
                existing_uids = {
                    r[0]
                    for r in session.query(UserORM.user_id)
                    .filter(UserORM.user_id.in_(unique_arr), visible())
                    .all()
                }
                real_arr = [uid for uid in unique_arr if uid in existing_uids]
                self._sync_users_for_block(session, name, real_arr)
                b.cnt_of_human = len(real_arr)

            if affected_kkr_names:
                self._sync_admin_rights(session, affected_kkr_names)

            session.commit()
            session.refresh(b)
            return _block_orm_to_dc(b)

    def delete_block(self, name: str) -> None:
        with self._session() as session:
            b = session.get(BlockORM, name)
            if b:
                affected_kkr_names = {b.master, b.hr}
                # Remove this block from all users
                try:
                    user_ids = json.loads(b.arr_of_human) if b.arr_of_human else []
                except json.JSONDecodeError:
                    user_ids = []
                
                for u_id in user_ids:
                    u = session.get(UserORM, u_id)
                    c = session.get(ContactInfoORM, u_id)
                    if u:
                        bl = set(_parse_blocks(u.blocks))
                        if name in bl:
                            bl.remove(name)
                            u.blocks = _format_blocks(sorted(list(bl)))
                        if c: c.blocks = u.blocks
                    elif c:
                        bl = set(_parse_blocks(c.blocks))
                        if name in bl:
                            bl.remove(name)
                            c.blocks = _format_blocks(sorted(list(bl)))

                session.delete(b)
                self._sync_admin_rights(session, affected_kkr_names)
            session.commit()

    def enter_user_to_block(self, user_id: int, block_name: str) -> Optional[BlockDC]:
        with self._session() as session:
            u = session.get(UserORM, user_id)
            if not u:
                return None
            
            blocks = set(_parse_blocks(u.blocks))
            blocks.add(block_name)
            self._sync_blocks_for_user(session, user_id, _format_blocks(list(blocks)))
            
            session.commit()
            return self.get_block(block_name)

    def exit_user_from_block(self, user_id: int, block_name: str) -> Optional[BlockDC]:
        with self._session() as session:
            u = session.get(UserORM, user_id)
            if not u:
                return None
            
            blocks = set(_parse_blocks(u.blocks))
            if block_name in blocks:
                blocks.remove(block_name)
            self._sync_blocks_for_user(session, user_id, _format_blocks(list(blocks)))
            
            session.commit()
            return self.get_block(block_name)

    def update_guide(self, guide_id: int, **fields) -> Optional[GuideDC]:
        with self._session() as session:
            g = session.get(GuideORM, guide_id)
            if not g:
                return None
            for k, v in fields.items():
                if v is None and k != "original_link":
                    continue
                if hasattr(g, k):
                    setattr(g, k, v)
            session.commit()
            session.refresh(g)
            return _guide_orm_to_dc(g)

    # --- Refresh tokens ---

    def get_external_user(self, subject: str):
        with self._session() as session:
            identity = session.get(ExternalIdentityORM, subject)
            return self.get_user(identity.user_id) if identity else None

    def link_external_identity(self, user_id: int, subject: str):
        with self._session() as session:
            from sqlalchemy.exc import IntegrityError
            identity = session.get(ExternalIdentityORM, subject)
            if identity and identity.user_id == user_id:
                return
            if identity or session.query(ExternalIdentityORM).filter_by(user_id=user_id).first():
                raise Conflict("External identity already linked", "identity_linked")
            session.add(ExternalIdentityORM(subject=subject, user_id=user_id))
            try:
                session.commit()
            except IntegrityError:
                raise Conflict("External identity already linked", "identity_linked")

    def consume_refresh_token(self, value: str):
        with self._session() as session:
            # DELETE RETURNING is one atomic SQLite statement: one winner on replay.
            from sqlalchemy import delete
            row = session.execute(delete(RefreshTokenORM).where(RefreshTokenORM.token == value).returning(RefreshTokenORM.user_id, RefreshTokenORM.expires_at)).first()
            session.commit()
            if not row:
                return None
            return {"user_id": row[0], "expires_at": datetime.fromisoformat(row[1])}

    def revoke_sessions(self, user_id: int):
        with self._session() as session:
            user = session.get(UserORM, user_id)
            if user:
                user.session_version += 1
            delete_user_credentials(session, user_id)
            session.commit()

    def save_refresh_token(self, token: str, user_id: int, expires_at: datetime) -> None:
        with self._session() as session:
            session.add(
                RefreshTokenORM(
                    token=token,
                    user_id=user_id,
                    expires_at=expires_at.isoformat(),
                )
            )
            session.commit()

    def get_refresh_token(self, token: str) -> dict | None:
        with self._session() as session:
            row = session.get(RefreshTokenORM, token)
            if not row:
                return None
            return {
                "token": row.token,
                "user_id": row.user_id,
                "expires_at": datetime.fromisoformat(row.expires_at).replace(
                    tzinfo=timezone.utc
                ),
            }

    def delete_refresh_token(self, token: str) -> None:
        with self._session() as session:
            row = session.get(RefreshTokenORM, token)
            if row:
                session.delete(row)
            session.commit()

    def delete_all_refresh_tokens(self, user_id: int) -> None:
        with self._session() as session:
            delete_user_credentials(session, user_id)
            session.commit()

    def list_user_refresh_tokens(self, user_id: int) -> list[dict]:
        with self._session() as session:
            rows = session.query(RefreshTokenORM).filter(RefreshTokenORM.user_id == user_id).all()
            return [
                {
                    "token": r.token,
                    "user_id": r.user_id,
                    "expires_at": r.expires_at,
                }
                for r in rows
            ]

    # --- Leadership and Roles ---

    def _get_user_ref(self, session: Session, user_id: Optional[int]) -> Optional[UserRefDC]:
        if user_id is not None:
            _note_user(user_id)
        return _user_to_ref_dc(session.get(UserORM,user_id)) if user_id is not None else None

    def get_leadership(self) -> LeadershipDC:
        with self._session() as session:
            row = session.get(LeadershipORM, 1)
            if not row:
                chair_uid = None
                row = LeadershipORM(
                    id=1,
                    chair_user_id=chair_uid,
                    deputies_json="[]",
                    revision=1,
                )
                session.add(row)
                session.commit()
                session.refresh(row)

            chair_ref = self._get_user_ref(session, row.chair_user_id)
            deputies_refs = []
            try:
                dep_ids = json.loads(row.deputies_json or "[]")
            except Exception:
                dep_ids = []
            for did in dep_ids:
                dref = self._get_user_ref(session, did)
                if dref:
                    deputies_refs.append(dref)

            return LeadershipDC(
                chair=chair_ref,
                deputies=deputies_refs,
                revision=row.revision,
                capabilities=["read"],
            )

    def transfer_chair(self, new_chair_user_id: int, expected_revision: Optional[int] = None) -> LeadershipDC:
        with self._session() as session:
            row = session.get(LeadershipORM, 1)
            if not row:
                row = LeadershipORM(id=1, chair_user_id=None, deputies_json="[]", revision=1)
                session.add(row)
                session.flush()

            if expected_revision is not None and row.revision != expected_revision:
                raise revision_conflict()

            new_chair = _leadership_candidate(session, new_chair_user_id)

            if row.chair_user_id == new_chair_user_id:
                raise Conflict("User is already the chair", "already_chair")

            former_chair_id = row.chair_user_id
            try:
                former_deputy_ids = json.loads(row.deputies_json or "[]")
            except Exception:
                former_deputy_ids = []

            row.deputies_json = "[]"
            row.chair_user_id = new_chair_user_id
            row.revision += 1

            session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "global",
                RoleAssignmentORM.role.in_(["chair", "deputy_chair"]),
            ).delete(synchronize_session=False)

            session.add(
                RoleAssignmentORM(
                    role_assignment_id=str(uuid.uuid4()),
                    user_id=new_chair_user_id,
                    role="chair",
                    scope_kind="global",
                    scope_id=None,
                    revision=1,
                )
            )

            if former_chair_id:
                fc = session.get(UserORM, former_chair_id)
                if fc:
                    fc.super_user = False
                    has_block = session.query(BlockORM).filter(BlockORM.master_user_id == former_chair_id).first() is not None
                    fc.admin = has_block
                delete_user_credentials(session, former_chair_id)

            for dep_id in former_deputy_ids:
                dep = session.get(UserORM, dep_id)
                if dep:
                    dep.super_user = False
                    has_block = session.query(BlockORM).filter(BlockORM.master_user_id == dep_id).first() is not None
                    dep.admin = has_block
                delete_user_credentials(session, dep_id)

            # A successor may still be logged in on an unintended device. Require
            # fresh sign-in everywhere before any session can exercise chair rights.
            if new_chair_user_id not in former_deputy_ids:
                delete_user_credentials(session, new_chair_user_id)
            new_chair.session_version += 1
            new_chair.super_user = True
            new_chair.admin = True
            from notifications import emit
            emit(session,[uid for uid in [former_chair_id,*former_deputy_ids,new_chair_user_id] if uid],"leadership_changed",{},"leadership:"+str(row.revision))
            session.commit()
            return self.get_leadership()

    def set_chair_deputies(self, deputy_user_ids: list[int], expected_revision: Optional[int] = None) -> LeadershipDC:
        with self._session() as session:
            row = session.get(LeadershipORM, 1)
            if not row:
                row = LeadershipORM(id=1, chair_user_id=None, deputies_json="[]", revision=1)
                session.add(row)
                session.flush()

            if expected_revision is not None and row.revision != expected_revision:
                raise revision_conflict()

            if len(deputy_user_ids) > 3:
                raise InvalidInput("At most 3 deputies allowed", "deputy_limit", limit=3)
            if len(set(deputy_user_ids)) != len(deputy_user_ids):
                raise InvalidInput("Deputy user IDs must be unique", "duplicate_users")
            if row.chair_user_id and row.chair_user_id in deputy_user_ids:
                raise InvalidInput("Chair cannot be appointed as deputy", "self_deputy")

            for uid in deputy_user_ids:
                _leadership_candidate(session, uid)

            try:
                old_deputy_ids = set(json.loads(row.deputies_json or "[]"))
            except Exception:
                old_deputy_ids = set()

            removed_deputy_ids = old_deputy_ids - set(deputy_user_ids)
            for uid in removed_deputy_ids:
                delete_user_credentials(session, uid)
                u = session.get(UserORM, uid)
                if u:
                    has_block = session.query(BlockORM).filter(BlockORM.master_user_id == uid).first() is not None
                    u.admin = has_block

            session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "global",
                RoleAssignmentORM.role == "deputy_chair",
            ).delete(synchronize_session=False)

            for uid in deputy_user_ids:
                session.add(
                    RoleAssignmentORM(
                        role_assignment_id=str(uuid.uuid4()),
                        user_id=uid,
                        role="deputy_chair",
                        scope_kind="global",
                        scope_id=None,
                        revision=1,
                    )
                )
                u = session.get(UserORM, uid)
                if u:
                    u.admin = True

            row.deputies_json = json.dumps(deputy_user_ids)
            row.revision += 1
            from notifications import emit
            emit(session,set(deputy_user_ids)^old_deputy_ids,"leadership_changed",{},"leadership:"+str(row.revision))
            session.commit()
            return self.get_leadership()

    def is_chair(self, user_id: int) -> bool:
        with self._session() as session:
            row = session.get(LeadershipORM, 1)
            if row and row.chair_user_id is not None:
                return row.chair_user_id == user_id
            return False

    def is_deputy_chair(self, user_id: int) -> bool:
        with self._session() as session:
            row = session.get(LeadershipORM, 1)
            if not row or not row.deputies_json:
                return False
            try:
                dep_ids = json.loads(row.deputies_json)
                return user_id in dep_ids
            except Exception:
                return False

    def is_chair_deputy(self, user_id: int) -> bool:
        return self.is_deputy_chair(user_id)

    def is_tachki(self, user_id: int) -> bool:
        return self.is_chair(user_id) or self.is_deputy_chair(user_id)

    @memoized("database.is_hr_master", copy_result=False)
    def is_hr_master(self, user_id: int) -> bool:
        from block_lifecycle import archived_identities
        with self._session() as session:
            archived = archived_identities(session)
            return any(block.name not in archived for block in session.query(BlockORM).filter(
                BlockORM.is_hr == True, BlockORM.master_user_id == user_id))

    @memoized("database.assignments")
    def get_user_assignments(self, user_id: int) -> list[RoleAssignmentDC]:
        with self._session() as session:
            rows = session.query(RoleAssignmentORM).filter(RoleAssignmentORM.user_id == user_id).all()
            from block_lifecycle import archived_identities
            archived = archived_identities(session)
            assignments = [_role_assignment_orm_to_dc(r) for r in rows if not (r.scope_kind == "block" and r.scope_id in archived)]
            existing_roles = {(a.role, a.scope_kind, a.scope_id) for a in assignments}

            if self.is_chair(user_id) and ("chair", "global", None) not in existing_roles:
                assignments.append(
                    RoleAssignmentDC(
                        role_assignment_id=f"chair-{user_id}",
                        user_id=user_id,
                        role="chair",
                        scope_kind="global",
                        scope_id=None,
                        revision=1,
                        capabilities=["chair:transfer", "deputies:manage"],
                    )
                )
            if self.is_deputy_chair(user_id) and ("deputy_chair", "global", None) not in existing_roles:
                assignments.append(
                    RoleAssignmentDC(
                        role_assignment_id=f"deputy-{user_id}",
                        user_id=user_id,
                        role="deputy_chair",
                        scope_kind="global",
                        scope_id=None,
                        revision=1,
                        capabilities=["read"],
                    )
                )

            m_blocks = session.query(BlockORM.name).filter(BlockORM.master_user_id == user_id).all()
            for (b_name,) in m_blocks:
                if b_name in archived: continue
                if ("master", "block", b_name) not in existing_roles:
                    assignments.append(
                        RoleAssignmentDC(
                            role_assignment_id=f"master-{b_name}-{user_id}",
                            user_id=user_id,
                            role="master",
                            scope_kind="block",
                            scope_id=b_name,
                            revision=1,
                            capabilities=["read", "manage"],
                        )
                    )
            return assignments

    # ─────────────────────────────────────────────────────────────
    #  BE-02: SEASONS
    # ─────────────────────────────────────────────────────────────

    def create_season(self, title: str, type: str, starts_at: str, ends_at: str) -> SeasonDC:
        from validation import timestamp
        from participation import dt
        starts_at,ends_at=timestamp(starts_at),timestamp(ends_at)
        if dt(starts_at)>=dt(ends_at):raise InvalidInput("Season must have positive duration")
        with self._session() as session:
            planned = session.query(SeasonORM).filter(SeasonORM.state == "planned").first()
            if planned:
                raise Conflict("Conflict: a planned season already exists", "planned_exists")
            max_seq = session.query(func.max(SeasonORM.sequence_number)).scalar() or 0
            seq = max_seq + 1
            prev_id = None
            if max_seq > 0:
                prev_row = session.query(SeasonORM).filter(SeasonORM.sequence_number == max_seq).first()
                if prev_row:
                    prev_id = prev_row.season_id
            season = SeasonORM(
                season_id=str(uuid.uuid4()),
                title=title,
                sequence_number=seq,
                previous_season_id=prev_id,
                type=type,
                starts_at=starts_at,
                ends_at=ends_at,
                state="planned",
                is_current=False,
                revision=1,
            )
            session.add(season)
            session.commit()
            return _season_orm_to_dc(season)

    def get_seasons(self) -> list[SeasonDC]:
        with self._session() as session:
            rows = session.query(SeasonORM).order_by(SeasonORM.sequence_number.asc()).all()
            return [_season_orm_to_dc(r) for r in rows]

    def get_season(self, season_id: str) -> Optional[SeasonDC]:
        with self._session() as session:
            row = session.get(SeasonORM, season_id)
            return _season_orm_to_dc(row) if row else None

    def get_current_season(self) -> Optional[SeasonDC]:
        with self._session() as session:
            row = session.query(SeasonORM).filter(SeasonORM.is_current == True).first()
            return _season_orm_to_dc(row) if row else None

    def open_season(self, season_id: str, expected_revision: Optional[int] = None) -> SeasonDC:
        with self._session() as session:
            row = session.get(SeasonORM, season_id)
            if not row:
                raise NotFound("Season not found")
            if row.state != "planned":
                raise Conflict(f"Cannot open season with state '{row.state}'")
            if expected_revision is not None and row.revision != expected_revision:
                raise revision_conflict()
            # Atomically remove is_current from previous current season
            old_cur = session.query(SeasonORM).filter(SeasonORM.is_current == True).all()
            for o in old_cur:
                o.is_current = False
                o.revision += 1
            session.flush()
            row.state = "open"
            row.is_current = True
            row.revision += 1
            session.commit()
            return _season_orm_to_dc(row)

    def patch_season(
        self,
        season_id: str,
        expected_revision: int,
        title: Optional[str] = None,
        starts_at: Optional[str] = None,
        ends_at: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> SeasonDC:
        with self._session() as session:
            row = session.get(SeasonORM, season_id)
            if not row:
                raise NotFound("Season not found")
            from validation import timestamp
            from participation import dt
            if row.state == "closed":
                raise season_closed("Closed season parameters are immutable")
            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")
            starts_at=timestamp(starts_at) if starts_at is not None else None
            ends_at=timestamp(ends_at) if ends_at is not None else None
            if dt(starts_at or row.starts_at)>=dt(ends_at or row.ends_at):raise InvalidInput("Season must have positive duration")
            from domain_models import KkrControlEpicORM
            controls={r.task_id for r in session.query(KkrControlEpicORM).filter_by(season_id=season_id)}
            # Tasks and events may start before the season. Merits must fit both bounds.
            # Managed KKR control deadlines follow the season end below.
            from validation import season_limit
            shortened = ends_at is not None and season_limit(ends_at) < season_limit(row.ends_at)
            if shortened:
                limit = season_limit(ends_at)
                tasks = (
                    session.query(
                        TaskORM.task_id, TaskORM.title, TaskORM.deadline_at, TaskTrackerORM.starts_at
                    )
                    .outerjoin(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
                    .filter(TaskORM.season_id == season_id)
                )
                for task in tasks:
                    if task.starts_at and dt(task.starts_at) > limit:
                        raise InvalidInput(
                            "Cannot shorten season before task start",
                            "season_shorter_than_tasks",
                            subject=task.title,
                        )
                    if (
                        task.task_id not in controls
                        and task.deadline_at
                        and dt(task.deadline_at) > limit
                    ):
                        raise InvalidInput(
                            "Cannot shorten season before task deadline",
                            "season_shorter_than_tasks",
                            subject=task.title,
                        )
            if shortened or (starts_at is not None and dt(starts_at) > dt(row.starts_at)):
                from merit_rules import validate_saved_dates
                for merit in session.query(MeritORM).filter_by(season_id=season_id):
                    validate_saved_dates(merit, starts_at or row.starts_at, ends_at or row.ends_at)
            if row.revision != expected_revision:
                raise revision_conflict()
            session.info["history_reason"] = reason.strip()
            if title is not None:
                row.title = title
            if starts_at is not None:
                row.starts_at = starts_at
            if ends_at is not None:
                evs = session.query(EventORM).filter(EventORM.season_id == season_id).all() if shortened else []
                if evs:
                    from event_rules import event_after_end, subevent_after_end

                    subject = event_after_end(session, evs, ends_at)
                    if subject is not None:
                        raise InvalidInput(
                            "Cannot shorten season before event dates",
                            "season_shorter_than_tasks",
                            subject=subject,
                        )
                    subject = subevent_after_end(session, [ev.event_id for ev in evs], ends_at)
                    if subject is not None:
                        raise InvalidInput(
                            "Cannot shorten season before subevent dates",
                            "season_shorter_than_tasks",
                            subject=subject,
                        )
                if dt(ends_at) != dt(row.ends_at):
                    # Control epics stay open until the season end; move them in the same unit.
                    for task in session.query(TaskORM).filter(TaskORM.task_id.in_(controls)) if controls else ():
                        if task.deadline_at != ends_at:
                            task.deadline_at = ends_at
                            task.revision += 1
                row.ends_at = ends_at
            row.revision += 1
            session.commit()
            return _season_orm_to_dc(row)

    def begin_summary_season(self, season_id: str, expected_revision: Optional[int] = None) -> SeasonDC:
        with self._session() as session:
            row = session.get(SeasonORM, season_id)
            if not row:
                raise NotFound("Season not found")
            if row.state != "open":
                raise Conflict(f"Cannot begin summary on season in state '{row.state}'")
            if expected_revision is not None and row.revision != expected_revision:
                raise revision_conflict()
            row.state = "summarizing"
            row.revision += 1
            session.commit()
            return _season_orm_to_dc(row)

    def close_season(self, season_id: str, expected_revision: Optional[int] = None) -> tuple[SeasonDC, SeasonSummaryDC]:
        with self._session() as session:
            row = session.get(SeasonORM, season_id)
            if not row:
                raise NotFound("Season not found")
            if row.state != "summarizing":
                raise Conflict(f"Cannot close season in state '{row.state}'")
            if expected_revision is not None and row.revision != expected_revision:
                raise revision_conflict()

            from season_readiness import blockers as close_blockers
            from access import actor_id
            blockers = close_blockers(session, row, actor_id.get())

            if blockers:
                raise SeasonNotReadyError(blockers)

            # Persist master bonuses
            bonuses = _calculate_master_bonuses_for_session(session, season_id)
            for mb in bonuses:
                orm_b = session.query(MasterBonusORM).filter(
                    MasterBonusORM.season_id == season_id,
                    MasterBonusORM.block_id == mb.block_id,
                ).first()
                basis_json = json.dumps([
                    {
                        "participant_id": b.participant_id,
                        "user": {"user_id": b.user.user_id, "display_name": b.user.display_name, "avatar_url": b.user.avatar_url},
                        "member_task_score": b.member_task_score,
                        "included": b.included,
                        "exclusion": b.exclusion,
                    }
                    for b in mb.basis
                ])
                recipient_uid = mb.recipient.user_id if mb.recipient else None
                if orm_b:
                    orm_b.recipient_participant_id = mb.recipient_participant_id
                    orm_b.recipient_user_id = recipient_uid
                    orm_b.eligible_organizer_count = mb.eligible_organizer_count
                    orm_b.amount = mb.amount
                    orm_b.basis_json = basis_json
                    orm_b.is_final = True
                else:
                    orm_b = MasterBonusORM(
                        bonus_id=mb.bonus_id,
                        season_id=season_id,
                        block_id=mb.block_id,
                        recipient_participant_id=mb.recipient_participant_id,
                        recipient_user_id=recipient_uid,
                        eligible_organizer_count=mb.eligible_organizer_count,
                        amount=mb.amount,
                        basis_json=basis_json,
                        calculation_version="master_bonus_v1",
                        is_final=True,
                        created_at=datetime.now(timezone.utc).isoformat(),
                    )
                    session.add(orm_b)

                # Contribution for master bonus
                if recipient_uid and mb.amount > 0:
                    c = session.query(ContributionORM).filter(
                        ContributionORM.season_id == season_id,
                        ContributionORM.bonus_id == mb.bonus_id,
                    ).first()
                    if not c:
                        c = ContributionORM(
                            contribution_id=f"contrib-{mb.bonus_id}",
                            season_id=season_id,
                            participant_id=mb.recipient_participant_id,
                            user_id=recipient_uid,
                            source_kind="master_bonus",
                            source_id=mb.block_id,
                            source_title=f"Мастер: {mb.block_id}",
                            score=mb.amount,
                            calculation_version="master_bonus_v1",
                            bonus_id=mb.bonus_id,
                            created_at=datetime.now(timezone.utc).isoformat(),
                        )
                        session.add(c)
                    else:
                        c.score = mb.amount

            from leadership_bonuses import freeze
            bonus_organizers = freeze(session, season_id, bonuses)
            # Flush the first and second calculation pass before freezing totals.
            session.flush()
            # Snapshot approved summary
            summary = _calculate_season_summary_for_session(session, season_id, is_approved=True)
            summary_orm = session.query(SeasonSummaryORM).filter(SeasonSummaryORM.season_id == season_id).first()
            now_iso = datetime.now(timezone.utc).isoformat()
            rows_data = [
                {
                    "participant_id": r.participant_id,
                    "user": {"user_id": r.user.user_id, "display_name": r.user.display_name, "avatar_url": r.user.avatar_url},
                    "group_number": r.group_number,
                    "category": r.category,
                    "blocks": [{"block_id": b.block_id, "name": b.name} for b in r.blocks],
                    "is_master": r.is_master,
                    "is_archived": r.is_archived,
                    "source_scores": [{"source_kind": s.source_kind, "source_id": s.source_id, "title": s.title, "score": s.score} for s in r.source_scores],
                    "total_score": r.total_score,
                    "evaluated_task_count": r.evaluated_task_count,
                    "rank": r.rank,
                    "previous_rank": r.previous_rank,
                    "decisions": r.decisions,
                    "previous_decisions": r.previous_decisions,
                }
                for r in summary.rows
            ]
            if summary_orm:
                summary_orm.state = "approved"
                summary_orm.approved_at = now_iso
                summary_orm.rows_json = json.dumps(rows_data)
                summary_orm.version += 1
            else:
                summary_orm = SeasonSummaryORM(
                    summary_id=f"summary-{season_id}",
                    season_id=season_id,
                    state="approved",
                    version=1,
                    approved_at=now_iso,
                    rows_json=json.dumps(rows_data),
                    created_at=now_iso,
                )
                session.add(summary_orm)

            from report_access import freeze_editors
            freeze_editors(session,season_id)

            from event_workspace import close_season_events
            close_season_events(session, season_id, actor_id.get(), now_iso)
            row.state = "closed"
            if row.is_current:
                row.is_current = False
            row.revision += 1
            session.flush()
            from season_summaries import store_snapshot
            import access
            store_snapshot(session, season_id, access.actor_id.get(), "Season closed", bonus_organizers=bonus_organizers)
            summary.version=summary_orm.version
            summary.approved_at=summary_orm.approved_at
            session.commit()
            if access.actor_id.get():
                from task_queues import mask_summary
                summary=mask_summary(session,summary,access.actor_id.get())
            return _season_orm_to_dc(row), summary

    # ─────────────────────────────────────────────────────────────
    #  BE-02: REPORT SERIES
    # ─────────────────────────────────────────────────────────────

    def list_report_series(self) -> list[ReportSeriesDC]:
        with self._session() as session:
            rows = session.query(ReportSeriesORM).all()
            return [_report_series_orm_to_dc(r) for r in rows]

    def get_report_series(self, series_id: str) -> Optional[ReportSeriesDC]:
        with self._session() as session:
            row = session.get(ReportSeriesORM, series_id)
            return _report_series_orm_to_dc(row) if row else None

    def create_report_series(
        self,
        title: str,
        owner_kind: str,
        parent_series_id: Optional[str] = None,
        series_id: Optional[str] = None,
    ) -> ReportSeriesDC:
        with self._session() as session:
            sid = series_id or str(uuid.uuid4())
            rs = ReportSeriesORM(
                series_id=sid,
                owner_kind=owner_kind,
                title=title,
                parent_series_id=parent_series_id,
            )
            session.add(rs)
            session.commit()
            return _report_series_orm_to_dc(rs)

    # ─────────────────────────────────────────────────────────────
    #  BE-04: REPORTS, DASHBOARD, CALENDAR & NOTIFICATIONS
    # ─────────────────────────────────────────────────────────────

    def is_report_editor(self, user_id: int, r: ReportORM, session: Session) -> bool:
        from report_access import editor
        return editor(session,r,user_id)

    def can_read_report(self, user_id: int, r: ReportORM, session: Session) -> bool:
        from report_access import reader
        return reader(session,r,user_id)

    def create_report(
        self,
        owner_kind: str,
        owner_id: str,
        kind: str,
        title: str,
        content: str,
        file_ids: list[str],
        user_id: int,
    ) -> ReportDC:
        if kind not in ("regular","final"):raise InvalidInput("Invalid report kind")
        if file_ids:raise InvalidInput("Create a draft before attaching report files")
        from service_account import is_service_id
        with self._session() as session:
            if owner_kind == "event":
                ev = session.get(EventORM, owner_id)
                if not ev:
                    raise NotFound("Event not found")
                season_id = ev.season_id
                series_id = ev.report_series_id
                can_create = self.is_event_leader(user_id, owner_id) or self.is_event_leader_deputy(user_id, owner_id) or is_service_id(user_id)
                s = session.get(SeasonORM, season_id)
                if s and s.state == "closed":raise season_closed("Conflict: cannot create new reports in a closed season")
                if not can_create:
                    raise Forbidden("Forbidden: cannot create report for this event")
            elif owner_kind == "subevent":
                sub = session.get(SubeventORM, owner_id)
                if not sub:
                    raise NotFound("Subevent not found")
                ev = session.get(EventORM, sub.event_id)
                season_id = ev.season_id if ev else None
                series_id = sub.report_series_id
                can_create = self.is_subevent_leader(user_id, owner_id) or self.is_subevent_leader_deputy(user_id, owner_id) or is_service_id(user_id)
                s = session.get(SeasonORM, season_id)
                if s and s.state == "closed":raise season_closed("Conflict: cannot create new reports in a closed season")
                if not can_create:
                    raise Forbidden("Forbidden: cannot create report for this subevent")
            else:
                raise InvalidInput(f"Invalid owner_kind '{owner_kind}'")

            if kind != "final":
                from access import require_event_write
                require_event_write(user_id, owner_kind, owner_id)
            if kind == "final":
                existing_final = session.query(ReportORM).filter(
                    ReportORM.owner_kind == owner_kind,
                    ReportORM.owner_id == owner_id,
                    ReportORM.kind == "final",
                ).first()
                if existing_final:
                    raise Conflict("Conflict: a final report already exists for this instance", "final_report_exists")

            now_str = datetime.now(timezone.utc).isoformat()
            r = ReportORM(
                report_id=f"report-{uuid.uuid4()}",
                owner_kind=owner_kind,
                owner_id=owner_id,
                report_series_id=series_id,
                season_id=season_id,
                kind=kind,
                title=title,
                content_json=content,
                files_json=json.dumps(file_ids),
                draft_title=title,
                draft_content_json=content,
                draft_files_json=json.dumps(file_ids),
                state="draft",
                published_at=None,
                published_version=None,
                revision=1,
                created_by_user_id=user_id,
                created_at=now_str,
            )
            session.add(r)
            session.commit()
            return _report_orm_to_dc(session, r, user_id, is_editor=True)

    def get_report(self, report_id: str, current_user_id: int) -> Optional[ReportDC]:
        with self._session() as session:
            r = session.get(ReportORM, report_id)
            if not r:
                return None
            is_editor = self.is_report_editor(current_user_id, r, session)
            if not is_editor and not self.can_read_report(current_user_id, r, session):
                raise NotFound("Report not found")
            return _report_orm_to_dc(session, r, current_user_id, is_editor=is_editor)

    def list_reports(
        self,
        season_id: Optional[str] = None,
        owner_kind: Optional[str] = None,
        owner_id: Optional[str] = None,
        report_series_id: Optional[str] = None,
        kind: Optional[str] = None,
        state: Optional[str] = None,
        current_user_id: Optional[int] = None,
    ) -> list[ReportDC]:
        with self._session() as session:
            q = session.query(ReportORM)
            if season_id:
                q = q.filter(ReportORM.season_id == season_id)
            if owner_kind:
                q = q.filter(ReportORM.owner_kind == owner_kind)
            if owner_id:
                q = q.filter(ReportORM.owner_id == owner_id)
            if report_series_id:
                q = q.filter(ReportORM.report_series_id == report_series_id)
            if kind:
                q = q.filter(ReportORM.kind == kind)
            if state:
                q = q.filter(ReportORM.state == state)

            reports = q.all()
            res = []
            for r in reports:
                is_ed = self.is_report_editor(current_user_id, r, session) if current_user_id else False
                can_rd = self.can_read_report(current_user_id, r, session) if current_user_id else False
                if is_ed or can_rd:
                    res.append(_report_orm_to_dc(session, r, current_user_id, is_editor=is_ed))
            return res

    def patch_report(
        self,
        report_id: str,
        expected_revision: int,
        title: Optional[str],
        content: Optional[str],
        file_ids: Optional[list[str]],
        user_id: int,
    ) -> ReportDC:
        with self._session() as session:
            r = session.get(ReportORM, report_id)
            if not r:
                raise NotFound("Report not found")
            if not self.is_report_editor(user_id, r, session):
                if not self.can_read_report(user_id, r, session):
                    raise NotFound("Report not found")  # like its GET (GL-24)
                raise Forbidden("Forbidden: cannot edit this report")
            if r.revision != expected_revision:
                raise revision_conflict()

            if file_ids is not None:
                from file_access import check_attachments
                check_attachments(session,file_ids,"report",report_id,user_id)
            if r.state == "published":
                if title is not None:
                    r.draft_title = title
                if content is not None:
                    r.draft_content_json = content
                if file_ids is not None:
                    r.draft_files_json = json.dumps(file_ids)
            else:
                if title is not None:
                    r.title = title
                    r.draft_title = title
                if content is not None:
                    r.content_json = content
                    r.draft_content_json = content
                if file_ids is not None:
                    r.files_json = json.dumps(file_ids)
                    r.draft_files_json = json.dumps(file_ids)

            r.revision += 1
            session.commit()
            return _report_orm_to_dc(session, r, user_id, is_editor=True)

    def publish_report(
        self,
        report_id: str,
        expected_revision: int,
        user_id: int,
    ) -> ReportDC:
        with self._session() as session:
            r = session.get(ReportORM, report_id)
            if not r:
                raise NotFound("Report not found")
            if not self.is_report_editor(user_id, r, session):
                if not self.can_read_report(user_id, r, session):
                    raise NotFound("Report not found")  # like its GET (GL-24)
                raise Forbidden("Forbidden: cannot publish this report")
            if r.revision != expected_revision:
                raise revision_conflict()

            new_title = r.draft_title if r.draft_title is not None else r.title
            new_content = r.draft_content_json if r.draft_content_json is not None else r.content_json
            new_files = r.draft_files_json if r.draft_files_json is not None else r.files_json

            from file_access import check_attachments
            check_attachments(session,json.loads(new_files or "[]"),"report",report_id,user_id)
            if not new_content.strip() and not json.loads(new_files or "[]"):raise InvalidInput("Report content or attachment is required")
            # Idempotent: duplicate publish without edits does not create new version
            if (
                r.state == "published"
                and new_title == r.title
                and new_content == r.content_json
                and new_files == r.files_json
            ):
                return _report_orm_to_dc(session, r, user_id, is_editor=True)

            now_str = datetime.now(timezone.utc).isoformat()
            new_ver = (r.published_version or 0) + 1
            r.state = "published"
            r.published_at = now_str
            r.published_version = new_ver
            r.title = new_title
            r.content_json = new_content
            r.files_json = new_files
            r.draft_title = None
            r.draft_content_json = None
            r.draft_files_json = None
            r.revision += 1

            session.add(
                ReportVersionORM(
                    report_id=r.report_id,
                    version=new_ver,
                    title=new_title,
                    content_json=new_content,
                    files_json=new_files,
                    published_at=now_str,
                    published_by_user_id=user_id,
                )
            )
            from notifications import report_published
            report_published(session,r,user_id)
            session.commit()
            return _report_orm_to_dc(session, r, user_id, is_editor=True)

    def list_report_versions(self, report_id: str, current_user_id: int) -> list[ReportVersionDC]:
        with self._session() as session:
            r = session.get(ReportORM, report_id)
            if not r:
                raise NotFound("Report not found")
            if not (self.can_read_report(current_user_id, r, session) or self.is_report_editor(current_user_id, r, session)):
                raise NotFound("Report not found")
            versions = session.query(ReportVersionORM).filter(
                ReportVersionORM.report_id == report_id
            ).order_by(ReportVersionORM.version.asc()).all()
            return [_report_version_orm_to_dc(session, rv) for rv in versions]

    def list_report_history(self, series_id: str, year: Optional[int], current_user_id: int) -> list[ReportDC]:
        with self._session() as session:
            series = session.get(ReportSeriesORM, series_id)
            if not series:
                raise NotFound("Report series not found")

            from report_access import series_reader
            if not series_reader(session, series_id, current_user_id):
                raise NotFound("Report series not found")

            q = session.query(ReportORM).filter(
                ReportORM.report_series_id == series_id,
                ReportORM.state == "published",
            )
            reports = q.order_by(ReportORM.published_at.desc()).all()
            res = []
            for r in reports:
                # The year of an instance is the Moscow year its season starts in, not the
                # date of its latest publication (A-EVT-5).
                if year is not None and moscow_year(session.get(SeasonORM, r.season_id).starts_at) != year:
                    continue
                if self.can_read_report(current_user_id, r, session) or self.is_report_editor(current_user_id, r, session):
                    is_ed = self.is_report_editor(current_user_id, r, session)
                    res.append(_report_orm_to_dc(session, r, current_user_id, is_editor=is_ed))
            return res

    def get_dashboard(self, current_user_id: int) -> dict:
        from workspace import dashboard
        return dashboard(current_user_id)

    def get_calendar(self, from_date: str, to_date: str, current_user_id: int) -> list[dict]:
        from workspace import calendar,date_range
        return calendar(current_user_id,*date_range(from_date,to_date))

    def list_notifications(self, current_user_id: int) -> list[NotificationDC]:
        from workspace import notifications
        return notifications(current_user_id)

    def mark_notification_read(self, notification_id: str, current_user_id: int) -> bool:
        with self._session() as session:
            n = session.get(NotificationORM, notification_id)
            if not n:
                raise NotFound("Notification not found")
            if n.user_id != current_user_id:
                raise NotFound("Notification not found")
            if not n.is_read:n.read_at=datetime.now(timezone.utc).isoformat()
            n.is_read = True
            session.commit()
            return True

    def mark_all_notifications_read(self, current_user_id: int) -> int:
        with self._session() as session:
            rows = session.query(NotificationORM).filter(
                NotificationORM.user_id == current_user_id,
                NotificationORM.is_read == False,
            ).all()
            count = len(rows)
            for r in rows:
                r.is_read = True
                r.read_at=datetime.now(timezone.utc).isoformat()
            session.commit()
            return count

    # ─────────────────────────────────────────────────────────────
    #  BE-02: EVENTS & SUBEVENTS
    # ─────────────────────────────────────────────────────────────

    def create_event(
        self,
        season_id: str,
        title: str,
        description: str,
        starts_at: Optional[str] = None,
        ends_at: Optional[str] = None,
        report_series_id: Optional[str] = None,
        *, all_day: bool = False,
    ) -> EventDC:
        with self._session() as session:
            season = session.get(SeasonORM, season_id)
            if not season:
                raise NotFound("Season not found")
            if season.state in ("summarizing", "closed"):
                raise Conflict(f"Cannot create event in {season.state} season")
            from event_rules import dates
            starts_at,ends_at=dates(season,starts_at,ends_at)
            if not title.strip():raise InvalidInput("Title is required")
            if report_series_id:
                rs = session.get(ReportSeriesORM, report_series_id)
                if not rs or rs.owner_kind != "event":
                    raise InvalidInput("Invalid report_series_id for event")
            else:
                rs = ReportSeriesORM(
                    series_id=str(uuid.uuid4()),
                    owner_kind="event",
                    title=title,
                    parent_series_id=None,
                )
                session.add(rs)
                session.flush()
                report_series_id = rs.series_id

            ev = EventORM(
                event_id=str(uuid.uuid4()),
                season_id=season_id,
                title=title,
                description=description,
                report_series_id=report_series_id,
                starts_at=starts_at,
                ends_at=ends_at,
                revision=1,
            )
            session.add(ev)
            session.flush()
            from event_workspace import save_metadata
            save_metadata(session, "event", ev.event_id, all_day=all_day, supplied={"all_day"})
            session.commit()
            return _event_orm_to_dc(session, ev)

    def get_event(self, event_id: str) -> Optional[EventDC]:
        with self._session() as session:
            ev = session.get(EventORM, event_id)
            return _event_orm_to_dc(session, ev) if ev else None

    def list_events(self, season_id: Optional[str] = None) -> list[EventDC]:
        with self._session() as session:
            q = session.query(EventORM)
            if season_id:
                q = q.filter(EventORM.season_id == season_id)
            return [_event_orm_to_dc(session, ev) for ev in q.all()]

    def patch_event(
        self,
        event_id: str,
        expected_revision: int,
        title: Optional[str] = None,
        description: Optional[str] = None,
        starts_at: Optional[str] = None,
        ends_at: Optional[str] = None,
        clear_starts_at: bool = False,
        clear_ends_at: bool = False,
        all_day: Optional[bool] = None,
    ) -> EventDC:
        with self._session() as session:
            ev = session.get(EventORM, event_id)
            if not ev:
                raise NotFound("Event not found")
            season=session.get(SeasonORM,ev.season_id)
            if season.state=="closed":raise season_closed("Conflict: closed event metadata is immutable")
            from event_rules import dates
            changing_dates = clear_starts_at or clear_ends_at or starts_at is not None or ends_at is not None or all_day is not None
            normalized_start, normalized_end = (
                dates(
                    season,
                    None
                    if clear_starts_at
                    else starts_at
                    if starts_at is not None
                    else ev.starts_at,
                    None if clear_ends_at else ends_at if ends_at is not None else ev.ends_at,
                )
                if changing_dates
                else (ev.starts_at, ev.ends_at)
            )
            if starts_at is not None:starts_at=normalized_start
            if ends_at is not None:ends_at=normalized_end
            if title is not None and not title.strip():raise InvalidInput("Title is required")
            if ev.revision != expected_revision:
                raise revision_conflict()
            if title is not None:
                ev.title = title
            if description is not None:
                ev.description = description
            if clear_starts_at or starts_at is not None:
                ev.starts_at = normalized_start
            if clear_ends_at or ends_at is not None:
                ev.ends_at = normalized_end
            if changing_dates:
                from event_workspace import save_metadata
                save_metadata(session, "event", ev.event_id, all_day=all_day, supplied={"starts_at", "ends_at"} | ({"all_day"} if all_day is not None else set()))
            ev.revision += 1
            session.commit()
            return _event_orm_to_dc(session, ev)

    def create_subevent(
        self,
        event_id: str,
        title: str,
        description: str,
        report_series_id: Optional[str] = None,
        *, starts_at: Optional[str] = None, ends_at: Optional[str] = None,
        all_day: bool = False, announcement: str = "",
        queue_name: Optional[str] = None, queue_key: Optional[str] = None, responsible_user_id: Optional[int] = None,
    ) -> SubeventDC:
        with self.atomic(), self._session() as session:
            ev = session.get(EventORM, event_id)
            if not ev:
                raise NotFound("Event not found")
            season = session.get(SeasonORM, ev.season_id)
            if season and season.state in ("summarizing", "closed"):
                raise Conflict(f"Cannot create subevent in {season.state} season")
            from event_rules import series_already_used
            from access import actor_id, require_event_write
            require_event_write(actor_id.get(), "event", event_id)
            if report_series_id:
                rs = session.get(ReportSeriesORM, report_series_id)
                if not rs or rs.owner_kind != "subevent" or rs.parent_series_id != ev.report_series_id:
                    raise InvalidInput("Invalid report_series_id for subevent: must be child series of parent event")
                # The write transaction holds BEGIN IMMEDIATE through queue creation.
                if session.query(SubeventORM.subevent_id).filter_by(
                    event_id=event_id, report_series_id=report_series_id
                ).first():
                    raise series_already_used()
            else:
                rs = ReportSeriesORM(
                    series_id=str(uuid.uuid4()),
                    owner_kind="subevent",
                    title=title,
                    parent_series_id=ev.report_series_id,
                )
                session.add(rs)
                session.flush()
                report_series_id = rs.series_id

            sub = SubeventORM(
                subevent_id=str(uuid.uuid4()),
                event_id=event_id,
                title=title,
                description=description,
                report_series_id=report_series_id,
                organizer_user_ids_json="[]",
                revision=1,
            )
            session.add(sub)
            session.flush()
            from event_workspace import save_metadata
            save_metadata(session, "subevent", sub.subevent_id, starts_at=starts_at, ends_at=ends_at, all_day=all_day, announcement=announcement, supplied={"starts_at", "ends_at", "all_day"})
            if responsible_user_id is not None:
                self.set_subevent_leaders(sub.subevent_id,[responsible_user_id],sub.revision)
            from task_queues import default_queue, now
            default_queue(session,"subevent",sub.subevent_id,name=queue_name,key=queue_key,created_at=now())
            session.commit()
            return _subevent_orm_to_dc(session, sub)

    @memoized("database.subevent")
    def get_subevent(self, subevent_id: str) -> Optional[SubeventDC]:
        with self._session() as session:
            sub = session.get(SubeventORM, subevent_id)
            return _subevent_orm_to_dc(session, sub) if sub else None

    @memoized("database.subevents")
    def list_subevents(self, event_id: str) -> list[SubeventDC]:
        with self._session() as session:
            rows = session.query(SubeventORM).filter(SubeventORM.event_id == event_id).all()
            return [_subevent_orm_to_dc(session, s) for s in rows]

    def patch_subevent(
        self,
        subevent_id: str,
        expected_revision: int,
        title: Optional[str] = None,
        description: Optional[str] = None,
        *, starts_at: Optional[str] = None, ends_at: Optional[str] = None,
        all_day: Optional[bool] = None, announcement: Optional[str] = None,
        supplied=frozenset(),
    ) -> SubeventDC:
        with self._session() as session:
            sub = session.get(SubeventORM, subevent_id)
            if not sub:
                raise NotFound("Subevent not found")
            if session.get(SeasonORM,session.get(EventORM,sub.event_id).season_id).state=="closed":raise season_closed("Conflict: closed subevent metadata is immutable")
            if title is not None and not title.strip():raise InvalidInput("Title is required")
            if sub.revision != expected_revision:
                raise revision_conflict()
            if title is not None:
                sub.title = title
            if description is not None:
                sub.description = description
            from event_workspace import save_metadata
            save_metadata(session, "subevent", sub.subevent_id, starts_at=starts_at, ends_at=ends_at, all_day=all_day, announcement=announcement, supplied=supplied)
            sub.revision += 1
            session.commit()
            return _subevent_orm_to_dc(session, sub)

    def copy_event_structure(
        self,
        source_event_id: str,
        target_season_id: str,
        title: str,
        starts_at: Optional[str] = None,
        ends_at: Optional[str] = None,
    ) -> tuple[EventDC, list[SubeventDC]]:
        with self._session() as session:
            ev = session.get(EventORM, source_event_id)
            if not ev:
                raise NotFound("Event not found")
            target_season = session.get(SeasonORM, target_season_id)
            if not target_season:
                raise NotFound("Target season not found")
            if target_season.state not in ("planned", "open"):
                raise Conflict(f"Cannot copy event to season with state '{target_season.state}'")

            from event_rules import dates, series_already_used
            starts_at,ends_at=dates(target_season,starts_at,ends_at)
            subs = session.query(SubeventORM).filter_by(event_id=source_event_id).all()
            # Do not propagate a legacy collision or silently split report history.
            series_ids = [s.report_series_id for s in subs if s.report_series_id]
            if len(series_ids) != len(set(series_ids)):
                raise series_already_used()
            new_ev = EventORM(
                event_id=str(uuid.uuid4()),
                season_id=target_season_id,
                title=title,
                description=ev.description,
                report_series_id=ev.report_series_id,
                starts_at=starts_at,
                ends_at=ends_at,
                revision=1,
            )
            session.add(new_ev)
            session.flush()

            from task_queues import default_queue, now
            new_sub_dcs = []
            for s in subs:
                new_sub = SubeventORM(
                    subevent_id=str(uuid.uuid4()),
                    event_id=new_ev.event_id,
                    title=s.title,
                    description=s.description,
                    report_series_id=s.report_series_id,
                    organizer_user_ids_json="[]",
                    revision=1,
                )
                session.add(new_sub)
                session.flush()
                default_queue(session,"subevent",new_sub.subevent_id,created_at=now())
                new_sub_dcs.append(_subevent_orm_to_dc(session, new_sub))

            session.commit()
            return _event_orm_to_dc(session, new_ev), new_sub_dcs

    # ─────────────────────────────────────────────────────────────
    #  BE-02: LEADERS, DEPUTIES, ORGANIZERS
    # ─────────────────────────────────────────────────────────────

    def set_event_leaders(self, event_id: str, user_ids: list[int], expected_revision: int) -> EventDC:
        with self._session() as session:
            ev = session.get(EventORM, event_id)
            if not ev:
                raise NotFound("Event not found")
            if session.get(SeasonORM,ev.season_id).state=="closed":raise season_closed("Conflict: closed roster is immutable")
            if ev.revision != expected_revision:
                raise revision_conflict()
            for uid in user_ids:
                _roster_candidate(session, uid)

            existing = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "event",
                RoleAssignmentORM.scope_id == event_id,
                RoleAssignmentORM.role == "event_leader",
            ).all()
            existing_by_uid = {r.user_id: r for r in existing}
            # The same roster is a no-op: no new revision for other open forms.
            if set(user_ids) == set(existing_by_uid):
                return _event_orm_to_dc(session, ev)

            # Remove leaders not in user_ids and their deputies
            for uid, r in existing_by_uid.items():
                if uid not in user_ids:
                    session.query(RoleAssignmentORM).filter(
                        RoleAssignmentORM.principal_assignment_id == r.role_assignment_id
                    ).delete(synchronize_session=False)
                    session.delete(r)

            # Add newly assigned leaders
            for uid in user_ids:
                if uid not in existing_by_uid:
                    session.add(RoleAssignmentORM(
                        role_assignment_id=str(uuid.uuid4()),
                        user_id=uid,
                        role="event_leader",
                        scope_kind="event",
                        scope_id=event_id,
                        revision=1,
                    ))
                    session.add(NotificationORM(
                        notification_id=str(uuid.uuid4()),
                        user_id=uid,
                        kind="event_leader_assignment",
                        payload_json=json.dumps({"event_id": event_id, "title": ev.title}),
                        is_read=False,
                        created_at=datetime.now(timezone.utc).isoformat(),
                    ))

            ev.revision += 1
            from participation import record_roster
            record_roster(session,"event",event_id)
            session.commit()
            return _event_orm_to_dc(session, ev)

    def set_subevent_leaders(self, subevent_id: str, user_ids: list[int], expected_revision: int) -> SubeventDC:
        with self._session() as session:
            sub = session.get(SubeventORM, subevent_id)
            if not sub:
                raise NotFound("Subevent not found")
            if session.get(SeasonORM,session.get(EventORM,sub.event_id).season_id).state=="closed":raise season_closed("Conflict: closed roster is immutable")
            if sub.revision != expected_revision:
                raise revision_conflict()
            for uid in user_ids:
                _roster_candidate(session, uid)

            existing = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "subevent",
                RoleAssignmentORM.scope_id == subevent_id,
                RoleAssignmentORM.role == "subevent_leader",
            ).all()
            existing_by_uid = {r.user_id: r for r in existing}
            incoming = set(user_ids)
            outgoing = set(existing_by_uid) - incoming
            organizers = _subevent_organizer_ids(sub)
            former_leaders = sorted(outgoing - set(organizers))
            people = [uid for uid in organizers if uid not in incoming] + former_leaders
            if incoming == set(existing_by_uid) and people == organizers:
                return _subevent_orm_to_dc(session, sub)

            for uid in outgoing:
                r = existing_by_uid[uid]
                session.query(RoleAssignmentORM).filter(
                    RoleAssignmentORM.principal_assignment_id == r.role_assignment_id
                ).delete(synchronize_session=False)
                session.delete(r)

            for uid in user_ids:
                if uid not in existing_by_uid:
                    session.add(RoleAssignmentORM(
                        role_assignment_id=str(uuid.uuid4()),
                        user_id=uid,
                        role="subevent_leader",
                        scope_kind="subevent",
                        scope_id=subevent_id,
                        revision=1,
                    ))
                    session.add(NotificationORM(
                        notification_id=str(uuid.uuid4()),
                        user_id=uid,
                        kind="subevent_leader_assignment",
                        payload_json=json.dumps({"subevent_id": subevent_id, "title": sub.title}),
                        is_read=False,
                        created_at=datetime.now(timezone.utc).isoformat(),
                    ))

            if people != organizers:
                sub.organizer_user_ids_json = json.dumps(people)
            sub.revision += 1
            from participation import record_roster
            record_roster(session,"subevent",subevent_id)
            # queue_ownership reconciles every team queue together at the outer commit.
            session.commit()
            return _subevent_orm_to_dc(session, sub)

    def set_subevent_organizers(self, subevent_id: str, user_ids: list[int], expected_revision: int) -> SubeventDC:
        with self._session() as session:
            sub = session.get(SubeventORM, subevent_id)
            if not sub:
                raise NotFound("Subevent not found")
            if session.get(SeasonORM,session.get(EventORM,sub.event_id).season_id).state=="closed":raise season_closed("Conflict: closed roster is immutable")
            if sub.revision != expected_revision:
                raise revision_conflict()
            for uid in user_ids:
                _roster_candidate(session, uid)

            overlap = session.query(RoleAssignmentORM.user_id).filter_by(
                scope_kind="subevent", scope_id=subevent_id, role="subevent_leader",
            ).filter(RoleAssignmentORM.user_id.in_(user_ids)).first()
            if overlap:
                raise Conflict("Действующий ответственный уже руководит подмероприятием", "active_subevent_leader")

            old_list = _subevent_organizer_ids(sub)
            # The same ordered roster is a no-op: no new revision for other open forms.
            if old_list == list(user_ids):
                return _subevent_orm_to_dc(session, sub)
            old_ids = set(old_list)
            new_ids = set(user_ids) - old_ids
            for uid in new_ids:
                session.add(NotificationORM(
                    notification_id=str(uuid.uuid4()),
                    user_id=uid,
                    kind="subevent_organizer_assignment",
                    payload_json=json.dumps({"subevent_id": subevent_id, "title": sub.title}),
                    is_read=False,
                    created_at=datetime.now(timezone.utc).isoformat(),
                ))

            sub.organizer_user_ids_json = json.dumps(user_ids)
            sub.revision += 1
            from participation import record_roster
            record_roster(session,"subevent",subevent_id)
            session.commit()
            return _subevent_orm_to_dc(session, sub)

    def set_block_leader(self, block_name: str, user_id: int, expected_revision: Optional[int] = None, *,
                         actor_user_id: Optional[int] = None) -> BlockDC:
        with self.atomic(), self._session() as session:
            from block_lifecycle import require_active
            require_active(session, block_name)
            b = session.get(BlockORM, block_name)
            if not b:
                raise NotFound(f"Block '{block_name}' not found")
            _roster_candidate(session, user_id)
            contact = session.get(ContactInfoORM, user_id)
            if not contact or not contact.in_profcom:
                raise Conflict("Only a Profkom member can lead a block", "profcom_membership_required")

            old_a = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "block",
                RoleAssignmentORM.scope_id == block_name,
                RoleAssignmentORM.role == "master",
            ).first()
            previous_ids = {b.master_user_id}
            if old_a:
                previous_ids.add(old_a.user_id)
            if old_a and old_a.user_id != user_id:
                session.query(RoleAssignmentORM).filter(
                    RoleAssignmentORM.principal_assignment_id == old_a.role_assignment_id
                ).delete(synchronize_session=False)
                session.delete(old_a)
                session.flush()

            b.master_user_id = user_id
            parts = [contact.surname, contact.name, contact.patronymic]
            display_name = " ".join(p for p in parts if p).strip() or contact.kkr_name
            b.master = display_name or f"User #{user_id}"

            if not old_a or old_a.user_id != user_id:
                session.add(RoleAssignmentORM(
                    role_assignment_id=str(uuid.uuid4()),
                    user_id=user_id,
                    role="master",
                    scope_kind="block",
                    scope_id=block_name,
                    revision=1,
                ))
            from membership import meta_for, transfer_master_membership
            transfer_master_membership(session, meta_for(session, block_name).block_id, previous_ids, user_id, actor_user_id)
            from participation import record_roster
            record_roster(session,"block",block_name)
            session.commit()
            return self.get_block(block_name)

    def set_deputies(self, role_assignment_id: str, deputy_user_ids: list[int], expected_revision: int) -> LeaderDC:
        with self._session() as session:
            assignment = session.get(RoleAssignmentORM, role_assignment_id)
            if not assignment:
                raise NotFound("Role assignment not found")
            if assignment.scope_kind == "block":
                from block_lifecycle import require_active
                require_active(session, assignment.scope_id)
            if assignment.role not in ("master","event_leader","subevent_leader"):raise InvalidInput("Only principal leaders can have deputies")
            if assignment.scope_kind in ("event","subevent"):
                ev=session.get(EventORM,assignment.scope_id) if assignment.scope_kind=="event" else session.get(EventORM,session.get(SubeventORM,assignment.scope_id).event_id)
                if session.get(SeasonORM,ev.season_id).state=="closed":raise season_closed("Conflict: closed roster is immutable")
            if assignment.revision != expected_revision:
                raise revision_conflict()
            if len(deputy_user_ids) > 2:
                raise InvalidInput("At most 2 deputies allowed per leader", "deputy_limit", limit=2)
            if len(set(deputy_user_ids)) != len(deputy_user_ids):
                raise InvalidInput("Deputy user IDs must be unique", "duplicate_users")
            if assignment.user_id in deputy_user_ids:
                raise InvalidInput("Leader cannot be appointed as own deputy", "self_deputy")
            for uid in deputy_user_ids:
                _roster_candidate(session, uid)
                if assignment.role == "master" and not self.is_block_member(uid, assignment.scope_id):
                    raise Conflict(
                        "The deputy must join this block first", "block_membership_required"
                    )

            existing = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.principal_assignment_id == role_assignment_id
            ).all()
            existing_by_uid = {d.user_id: d for d in existing}

            for uid, d in existing_by_uid.items():
                if uid not in deputy_user_ids:
                    session.delete(d)

            deputy_role = f"deputy_{assignment.role}"
            for uid in deputy_user_ids:
                if uid not in existing_by_uid:
                    session.add(RoleAssignmentORM(
                        role_assignment_id=str(uuid.uuid4()),
                        user_id=uid,
                        role=deputy_role,
                        scope_kind=assignment.scope_kind,
                        scope_id=assignment.scope_id,
                        principal_assignment_id=role_assignment_id,
                        revision=1,
                    ))
                    session.add(NotificationORM(
                        notification_id=str(uuid.uuid4()),
                        user_id=uid,
                        kind=f"{deputy_role}_assignment",
                        payload_json=json.dumps({"scope_kind": assignment.scope_kind, "scope_id": assignment.scope_id}),
                        is_read=False,
                        created_at=datetime.now(timezone.utc).isoformat(),
                    ))

            from participation import record_roster
            record_roster(session,assignment.scope_kind,assignment.scope_id)
            assignment.revision += 1
            session.commit()

            u = session.get(UserORM, assignment.user_id)
            user_ref = _user_to_ref_dc(u) or UserRefDC(user_id=None,display_name="Обезличенный участник",avatar_url=None)
            return LeaderDC(
                role_assignment_id=assignment.role_assignment_id,
                user=user_ref,
                deputy_user_ids=deputy_user_ids,
                revision=assignment.revision,
                capabilities=["manage_deputies"],
            )

    # ─────────────────────────────────────────────────────────────
    #  BE-02: MEETINGS (СОЗВОНЫ)
    # ─────────────────────────────────────────────────────────────

    def get_meeting(self, owner_kind: str, owner_id: str) -> Optional[MeetingDC]:
        with self._session() as session:
            event=session.get(EventORM,owner_id) if owner_kind=="event" else session.get(EventORM,session.get(SubeventORM,owner_id).event_id) if session.get(SubeventORM,owner_id) else None
            if not event:raise NotFound("Meeting owner not found")
            if session.get(SeasonORM,event.season_id).state=="closed":return None
            row = session.query(MeetingORM).filter(
                MeetingORM.owner_kind == owner_kind,
                MeetingORM.owner_id == owner_id,
            ).first()
            return _meeting_orm_to_dc(row) if row else None

    def set_meeting(
        self,
        owner_kind: str,
        owner_id: str,
        title: str,
        starts_at: str,
        join_url: str,
        expected_revision: Optional[int] = None,
        expected_meeting_id: Optional[str] = None,
    ) -> MeetingDC:
        with self._session() as session:
            event=session.get(EventORM,owner_id) if owner_kind=="event" else session.get(EventORM,session.get(SubeventORM,owner_id).event_id) if session.get(SubeventORM,owner_id) else None
            if not event:raise NotFound("Meeting owner not found")
            if session.get(SeasonORM,event.season_id).state=="closed":raise season_closed("Conflict: closed meetings are not available")
            from validation import timestamp
            from urllib.parse import urlsplit
            starts_at=timestamp(starts_at)
            url=urlsplit(join_url)
            if url.scheme not in ("https","http") or not url.hostname:raise InvalidInput("Invalid meeting URL")
            row = session.query(MeetingORM).filter(
                MeetingORM.owner_kind == owner_kind,
                MeetingORM.owner_id == owner_id,
            ).first()
            if row:
                # A replacement announcement starts at revision 1 again.
                if row.meeting_id != expected_meeting_id or row.revision != expected_revision:
                    raise revision_conflict()
                if (row.title,row.starts_at,row.join_url)==(title,starts_at,join_url):return _meeting_orm_to_dc(row)
                row.title = title
                row.starts_at = starts_at
                row.join_url = join_url
                row.revision += 1
            else:
                if expected_revision is not None or expected_meeting_id is not None:
                    raise revision_conflict()
                row = MeetingORM(
                    meeting_id=str(uuid.uuid4()),
                    owner_kind=owner_kind,
                    owner_id=owner_id,
                    title=title,
                    starts_at=starts_at,
                    join_url=join_url,
                    revision=1,
                )
                session.add(row)
            from notifications import meeting_changed
            import access
            meeting_changed(session,row,access.actor_id.get())
            session.commit()
            return _meeting_orm_to_dc(row)

    def delete_meeting(self, owner_kind: str, owner_id: str, expected_revision: int, expected_meeting_id: str) -> bool:
        with self._session() as session:
            event=session.get(EventORM,owner_id) if owner_kind=="event" else session.get(EventORM,session.get(SubeventORM,owner_id).event_id) if session.get(SubeventORM,owner_id) else None
            if not event:raise NotFound("Meeting owner not found")
            if session.get(SeasonORM,event.season_id).state=="closed":raise season_closed("Conflict: closed meetings are not available")
            current = session.query(MeetingORM).filter_by(owner_kind=owner_kind, owner_id=owner_id)
            deleted = current.filter_by(meeting_id=expected_meeting_id, revision=expected_revision).delete()
            # Repeating a removal is harmless, unless another announcement now occupies the slot.
            if not deleted and current.first() is not None:
                raise revision_conflict()
            session.commit()
            return deleted > 0

    # ─────────────────────────────────────────────────────────────
    #  BE-02: SEASON CORRECTIONS
    # ─────────────────────────────────────────────────────────────

    def correct_season(
        self,
        object_kind: str,
        object_id: str,
        expected_revision: int,
        target_season_id: str,
        reason: str,
        user_id: int,
    ) -> SeasonCorrectionResultDC:
        from season_corrections import correct
        return correct(object_kind,object_id,expected_revision,target_season_id,reason,user_id)

    # ─────────────────────────────────────────────────────────────
    #  BE-02: ROLE & PERMISSION HELPERS
    # ─────────────────────────────────────────────────────────────

    def is_event_leader(self, user_id: int, event_id: str) -> bool:
        with self._session() as session:
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "event",
                RoleAssignmentORM.scope_id == event_id,
                RoleAssignmentORM.role == "event_leader",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_event_leader_deputy(self, user_id: int, event_id: str) -> bool:
        with self._session() as session:
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "event",
                RoleAssignmentORM.scope_id == event_id,
                RoleAssignmentORM.role == "deputy_event_leader",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_subevent_leader(self, user_id: int, subevent_id: str) -> bool:
        with self._session() as session:
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "subevent",
                RoleAssignmentORM.scope_id == subevent_id,
                RoleAssignmentORM.role == "subevent_leader",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_subevent_leader_deputy(self, user_id: int, subevent_id: str) -> bool:
        with self._session() as session:
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "subevent",
                RoleAssignmentORM.scope_id == subevent_id,
                RoleAssignmentORM.role == "deputy_subevent_leader",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_subevent_organizer(self, user_id: int, subevent_id: str) -> bool:
        with self._session() as session:
            sub = session.get(SubeventORM, subevent_id)
            if not sub or not sub.organizer_user_ids_json:
                return False
            try:
                org_ids = json.loads(sub.organizer_user_ids_json)
                return user_id in org_ids
            except Exception:
                return False

    @memoized("database.is_block_master_deputy", copy_result=False)
    def is_block_master_deputy(self, user_id: int, block_name: str) -> bool:
        with self._session() as session:
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "block",
                RoleAssignmentORM.scope_id == block_name,
                RoleAssignmentORM.role == "deputy_master",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_block_master(self, user_id: int, block_name: str) -> bool:
        with self._session() as session:
            b = session.get(BlockORM, block_name)
            if b and b.master_user_id == user_id:
                return True
            count = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.scope_kind == "block",
                RoleAssignmentORM.scope_id == block_name,
                RoleAssignmentORM.role == "master",
                RoleAssignmentORM.user_id == user_id,
            ).count()
            return count > 0

    def is_block_member(self, user_id: int, block_name: str) -> bool:
        with self._session() as session:
            b = session.get(BlockORM, block_name)
            if not b or not b.arr_of_human:
                return False
            try:
                member_ids = json.loads(b.arr_of_human)
                return user_id in member_ids
            except Exception:
                return False

    def can_manage_scope(self, user_id: int, scope_kind: str, scope_id: str) -> bool:
        """Original area-lead permission to assign other people, distinct from self-create."""
        import access
        return access.allowed(user_id, "task.assign_others", scope_kind, scope_id)

    def can_view_scope(self, user_id: int, scope_kind: str, scope_id: str) -> bool:
        import access
        return access.allowed(user_id, "task.view", scope_kind, scope_id)

    def can_read_task(self,user_id,t,session=None):
        from task_queues import task_read
        if session is not None:return task_read(session,t,user_id)
        with self._session() as current:return task_read(current,t,user_id)

    def require_task_right(self, user_id: int, action: str, t, state, denied: str, closed_denied: str) -> None:
        """Raises the 403 for `action` on task `t`; a closed season has its own message."""
        import access
        if not self.can_read_task(user_id,t):raise NotFound("Task not found")  # like its GET (GL-24)
        if action in {"task.inputs.view", "task.inputs.edit", "task.review", "task.add_assignment", "task.dates.edit"}:
            with self._session() as session:
                self.require_accountable_task(session, t)
        if t.scope_kind == "queue" and action in {
            "task.inputs.view",
            "task.inputs.edit",
            "task.review",
            "task.add_assignment",
            "task.dates.edit",
        }:
            raise InvalidInput("Independent tasks have no accounting source")
        if action=="task.edit":
            from tracker import can_edit_public
            with self._session() as session:permitted=can_edit_public(session,t,user_id)
        else:permitted=access.allowed(user_id, action, t.scope_kind, t.scope_id, state=state)
        if not permitted:
            raise Forbidden(closed_denied if state == "closed" else denied)

    def require_accountable_task(self, session, task):
        from tracker import is_control_task
        from tracker_status import BACKLOG
        if is_control_task(session, task.task_id):
            raise InvalidInput("Administrative control epics have no accounting inputs", "control_epic_managed")
        meta = session.query(TaskTrackerORM).filter_by(task_id=task.task_id).one_or_none()
        if meta and meta.task_type == BACKLOG:
            raise InvalidInput("Backlogs have no accounting inputs", "backlog_not_accountable")
        if meta and meta.status == "cancelled":
            raise Conflict("A cancelled task has no accounting inputs", "task_cancelled")

    def is_member_or_leader_in_scope(self, user_id: int, scope_kind: str, scope_id: str) -> bool:
        if scope_kind == "block":
            return self.is_block_member(user_id, scope_id) or self.is_block_master(user_id, scope_id) or self.is_block_master_deputy(user_id, scope_id)
        elif scope_kind == "subevent":
            if self.is_subevent_organizer(user_id, scope_id) or self.is_subevent_leader(user_id, scope_id) or self.is_subevent_leader_deputy(user_id, scope_id):
                return True
        elif scope_kind == "event":
            if self.is_event_leader(user_id, scope_id) or self.is_event_leader_deputy(user_id, scope_id):
                return True
            with self._session() as session:
                children = [r[0] for r in session.query(SubeventORM.subevent_id).filter_by(event_id=scope_id)]
            return any(self.is_member_or_leader_in_scope(user_id, "subevent", sid) for sid in children)
        elif scope_kind == "chair":
            return scope_id == "chair" and (self.is_chair(user_id) or self.is_deputy_chair(user_id))
        return False

    def get_scope_leads(self, scope_kind: str, scope_id: str) -> list[int]:
        with self._session() as session:
            uids = set()
            if scope_kind == "block":
                b = session.get(BlockORM, scope_id)
                if b and b.master_user_id:
                    uids.add(b.master_user_id)
                rows = session.query(RoleAssignmentORM).filter(
                    RoleAssignmentORM.scope_kind == "block",
                    RoleAssignmentORM.scope_id == scope_id,
                    RoleAssignmentORM.role.in_(("master", "deputy_master")),
                ).all()
                for r in rows:
                    uids.add(r.user_id)
            elif scope_kind == "subevent":
                rows = session.query(RoleAssignmentORM).filter(
                    RoleAssignmentORM.scope_kind == "subevent",
                    RoleAssignmentORM.scope_id == scope_id,
                    RoleAssignmentORM.role.in_(("subevent_leader", "deputy_subevent_leader")),
                ).all()
                for r in rows:
                    uids.add(r.user_id)
                sub=session.get(SubeventORM,scope_id)
                if sub:
                    uids.update(
                        r.user_id
                        for r in session.query(RoleAssignmentORM).filter(
                            RoleAssignmentORM.scope_kind == "event",
                            RoleAssignmentORM.scope_id == sub.event_id,
                            RoleAssignmentORM.role.in_(("event_leader", "deputy_event_leader")),
                        )
                    )
            elif scope_kind == "event":
                uids.update(r.user_id for r in session.query(RoleAssignmentORM).filter_by(scope_kind="event", scope_id=scope_id) if r.role in {"event_leader", "deputy_event_leader"})
            elif scope_kind == "chair":
                leadership = session.get(LeadershipORM, 1)
                if leadership and leadership.chair_user_id:
                    uids.add(leadership.chair_user_id)
                if leadership:
                    uids.update(json.loads(leadership.deputies_json or "[]"))
                uids.update(r.user_id for r in session.query(RoleAssignmentORM).filter_by(scope_kind="global") if r.role in {"chair", "deputy_chair"})
            return sorted(uids)

    # ─────────────────────────────────────────────────────────────
    #  BE-03: TASKS
    # ─────────────────────────────────────────────────────────────

    def create_task(
        self,
        season_id: Optional[str],
        scope_kind: str,
        scope_id: str,
        title: str,
        description: str,
        deadline_at: str,
        criteria_dict: dict,
        assignees: list[dict],
        created_by_user_id: int,
        queue_id: Optional[str] = None,
        parent_task_id: Optional[str] = None,
        watcher_user_ids: Optional[list[int]] = None,
        file_ids: Optional[list[str]] = None,
        planning: Optional[dict] = None,
        deadline_all_day: bool = False,
        historical_entry: bool = False,
    ) -> TaskPublicDC:
        with self._session() as session:
            from tracker_status import BACKLOG
            planning = planning or {}
            from task_queues import default_queue,can_read,validate_parent
            queue=session.get(TaskQueueORM,queue_id) if queue_id else None
            if queue_id and (not queue or queue.deleted_at):raise NotFound("Queue not found")
            if queue:
                if not can_read(session,queue,created_by_user_id):raise Forbidden("Queue access is required")
                if scope_kind and (scope_kind!=queue.scope_kind or scope_id!=queue.scope_id):raise InvalidInput("Queue scope mismatch")
                scope_kind,scope_id=queue.scope_kind,queue.scope_id
            from access import require_event_write
            require_event_write(created_by_user_id, scope_kind, scope_id)
            season = session.get(SeasonORM, season_id) if season_id is not None else None
            if season is None and (season_id is not None or scope_kind != "block"):
                raise NotFound("Season not found")
            if scope_kind == "block":
                block = session.get(BlockORM, scope_id)
                if not block:
                    raise NotFound("Block not found")
                from block_lifecycle import require_active
                require_active(session, scope_id)
                if season is not None and season.state not in ("planned", "open", "summarizing"):
                    raise season_closed("Block tasks cannot be created in a closed season")
            elif scope_kind == "subevent":
                sub = session.get(SubeventORM, scope_id)
                if not sub:
                    raise NotFound("Subevent not found")
                ev = session.get(EventORM, sub.event_id)
                if not ev or ev.season_id != season_id:
                    raise InvalidInput("Subevent season mismatch")
                if season.state not in ("planned", "open"):
                    raise Conflict("Tasks cannot be created in summarizing or closed season")
            elif scope_kind == "event":
                event = session.get(EventORM, scope_id)
                if not event or event.season_id != season_id:
                    raise InvalidInput("Event season mismatch")
                if season.state not in ("planned", "open"):
                    raise Conflict("Tasks cannot be created in summarizing or closed season")
            elif scope_kind == "chair":
                if scope_id != "chair":
                    raise InvalidInput("Unknown chair work scope")
                if season.state != "open":
                    raise Conflict("Chair work requires an open season")
            elif scope_kind=="queue" and queue:
                if season.state not in ("planned","open"):raise Conflict("Tasks cannot be created in summarizing or closed season")
            else:
                raise InvalidInput(f"Unsupported scope_kind '{scope_kind}'")

            queue=queue or default_queue(session,scope_kind,scope_id)
            if not queue:raise NotFound("Queue not found")
            if queue.key == "KKR":
                raise Conflict("Accounting control queue is managed automatically", "control_epic_managed")
            if not can_read(session,queue,created_by_user_id):raise Forbidden("Queue access is required")
            from support import is_support_queue
            if is_support_queue(session, queue):
                raise Forbidden("Support tickets must be created through the feedback forms")
            if queue.scope_kind!=scope_kind or queue.scope_id!=scope_id:raise InvalidInput("Queue scope mismatch")
            validate_parent(session,None,season_id,parent_task_id,created_by_user_id)

            from validation import task_time, hours as check_hours
            from task_seasons import period
            from participation import dt
            import access

            current = datetime.now(timezone.utc)
            now_str = current.isoformat()
            deadline_at = task_time(deadline_at, all_day=deadline_all_day, end=True)
            if planning.get("task_type") == BACKLOG and (
                assignees or deadline_at is not None or deadline_all_day or
                historical_entry or any((criteria_dict or {}).values())
            ):
                raise InvalidInput("Backlogs do not have assignees, deadlines or accounting inputs", "backlog_work_fields")
            assigned_at = now_str
            validation_start = assigned_at
            if historical_entry:
                from task_queues import can_record_historical_task
                if not can_record_historical_task(created_by_user_id, scope_kind, scope_id, season, current):
                    raise Forbidden("Recording past tasks is unavailable", "task_backdating_disabled")
                dates = planning or {}
                start = task_time(dates.get("starts_at"), all_day=bool(dates.get("starts_all_day")))
                if not start or not deadline_at or dt(deadline_at) >= current or dt(start) > dt(deadline_at):
                    raise InvalidInput("Past work requires a start and a past deadline on or after it", "invalid_historical_dates")
                if season is not None and dt(deadline_at) < dt(season.starts_at):
                    raise InvalidInput("Past deadline must fall within the selected season", "invalid_historical_dates")
                if season is not None and dt(start) < dt(season.starts_at):
                    raise InvalidInput("Past assignment must fall within the selected season", "invalid_historical_dates")
                assigned_at = validation_start = start
            if deadline_at is not None:
                period(validation_start, deadline_at, season, start="assigned_at" if historical_entry else None)
            if len({a.get("user_id") for a in assignees})!=len(assignees):raise InvalidInput("Duplicate assignees", "duplicate_users")
            for item in assignees:check_hours(item.get("hours",0))
            can_set_inputs=scope_kind!="queue" and access.allowed(created_by_user_id,"task.inputs.edit",scope_kind,scope_id,state=season.state if season else None)
            if not can_set_inputs and (any(item.get("hours",0) not in (0,None) for item in assignees) or any((criteria_dict or {}).values())):
                raise Forbidden("Private accounting inputs require the original accounting permission")

            watcher_user_ids=watcher_user_ids or [];file_ids=file_ids or []
            if len(watcher_user_ids)!=len(set(watcher_user_ids)):raise InvalidInput("Duplicate watchers","duplicate_users")
            can_assign_others=scope_kind!="queue" and self.can_manage_scope(created_by_user_id,scope_kind,scope_id)
            selected={a.get("user_id") for a in assignees}|set(watcher_user_ids)
            if not can_assign_others and selected-{created_by_user_id}:raise Forbidden("Only self-assignment is allowed")
            from service_account import refuse_all
            refuse_all(session,selected)  # never an assignee or watcher (owner, 2026-11-08)
            for uid in watcher_user_ids:
                if not can_read(session,queue,uid):raise InvalidInput("Participant must have access to this queue")
                if uid!=created_by_user_id and not self.is_member_or_leader_in_scope(uid,scope_kind,scope_id):raise InvalidInput("Participant is outside the original scope")
            from file_access import check_attachments
            check_attachments(session,file_ids,"task",None,created_by_user_id)
            if any(session.get(FileRecordORM,fid).purpose!="attachment" for fid in file_ids):raise Forbidden("Invalid task attachment purpose")

            invitees = []
            for a in assignees:
                uid = a.get("user_id")
                u = session.get(UserORM, uid)
                if not u or u.banned or getattr(u, "account_state", "active") != "active":
                    raise InvalidInput(f"Invalid assignee user {uid}: user must be active and approved", "inactive_user")
                if not can_read(session, queue, uid):
                    invitees.append(uid)

            task_id = f"task-{uuid.uuid4()}"
            t = TaskORM(
                task_id=task_id,
                season_id=season_id,
                scope_kind=scope_kind,
                scope_id=scope_id,
                title=title,
                description_json=json.dumps({"format": "markdown", "body": description}),
                deadline_at=deadline_at,
                assigned_at=assigned_at,
                criteria_json=json.dumps(criteria_dict or {}),
                created_by_user_id=created_by_user_id,
                created_at=now_str,
                revision=1,
            )
            session.add(t)
            from tracker import metadata
            meta=metadata(session,t,queue)
            meta.deadline_all_day = deadline_all_day
            meta.historical_entry = historical_entry
            meta.parent_task_id=parent_task_id
            meta.roster_initialized=True
            meta.files_json=json.dumps(file_ids)
            for fid in file_ids:session.get(FileRecordORM,fid).owner_id=task_id
            if planning:
                from tracker_stage2 import apply_fields
                apply_fields(session, t, planning, created_by_user_id, initial=True)
            if historical_entry:
                session.add(AuditLogORM(target_kind="task", target_id=task_id, changed_by_user_id=created_by_user_id,
                    reason="Внесена задача за прошедший период", old_values_json="{}",
                    new_values_json=json.dumps({"assigned_at": assigned_at, "deadline_at": deadline_at}),
                    created_at=now_str))

            from notifications import task_assigned
            from task_roster import add_initial_assignee
            if invitees:
                # The author grants only this task, just as when adding an assignee later.
                from tracker_collaboration import approve_assignment_access
                for uid in invitees:
                    approve_assignment_access(session, t, uid, created_by_user_id)
                session.flush()
            for a in assignees:
                uid = a.get("user_id")
                assignment_id = add_initial_assignee(session, task_id, uid, now_str, hours=a.get("hours", 0.0))
                task_assigned(session, t, uid, assignment_id)

            for uid in set(watcher_user_ids)-{a.get("user_id") for a in assignees}:
                session.add(TaskRosterORM(task_id=task_id,user_id=uid,role="watcher",created_at=now_str))
            meta.public_statuses_json=json.dumps({a.assignment_id:"open" for a in session.new if isinstance(a,AssignmentORM) and a.task_id==task_id})
            meta.public_revisions_json=json.dumps({a.assignment_id:1 for a in session.new if isinstance(a,AssignmentORM) and a.task_id==task_id})
            session.commit()
            return self.get_task(task_id, created_by_user_id)

    def get_task(self, task_id: str, current_user_id: Optional[int] = None, *, allow_key: bool = False) -> Optional[TaskPublicDC]:
        with self._session() as session:
            t = session.get(TaskORM, task_id)
            if not t and allow_key:
                from task_queues import task_id_for_key

                resolved = task_id_for_key(session, task_id)
                t = session.get(TaskORM, resolved) if resolved else None
            if not t:
                return None
            if current_user_id is not None:
                if not (self.can_read_task(current_user_id,t,session)):
                    raise NotFound("Task not found")
            return _task_orm_to_dc(session, t, current_user_id)

    def list_tasks(
        self,
        season_id: Optional[str] = None,
        scope_kind: Optional[str] = None,
        scope_id: Optional[str] = None,
        mine_user_id: Optional[int] = None,
        status: Optional[str] = None,
        sort: Optional[str] = None,
        current_user_id: Optional[int] = None,
    ) -> list[TaskPublicDC]:
        with self._session() as session:
            if current_user_id is not None and scope_kind and scope_id:
                if scope_kind!="queue" and not (self.can_view_scope(current_user_id, scope_kind, scope_id)):
                    from access import all_queue_reader
                    if not all_queue_reader(current_user_id):raise Forbidden("Forbidden: cannot view tasks for this scope")

            query = session.query(TaskORM)
            if season_id:
                query = query.filter(TaskORM.season_id == season_id)
            if scope_kind:
                query = query.filter(TaskORM.scope_kind == scope_kind)
            if scope_id:
                query = query.filter(TaskORM.scope_id == scope_id)
            if mine_user_id is not None:
                task_ids = [
                    a.task_id
                    for a in session.query(AssignmentORM.task_id)
                    .filter(AssignmentORM.assignee_user_id == mine_user_id)
                    .all()
                ]
                query = query.filter(TaskORM.task_id.in_(task_ids))
            if sort == "deadline":
                query = query.order_by(TaskORM.deadline_at.asc())
            else:
                query = query.order_by(TaskORM.created_at.desc())

            rows = query.all()
            if current_user_id is not None:
                filtered_rows = []
                for r in rows:
                    if self.can_read_task(current_user_id,r,session):
                        filtered_rows.append(r)
                rows = filtered_rows
            from tracker import participants,metadata as tracker_metadata
            if mine_user_id is not None:
                rows=[task for task in rows if any(a.assignee_user_id==mine_user_id for a in participants(session,task.task_id))]
            if status:
                rows=[task for task in rows if tracker_metadata(session,task).status==status]
            return [_task_orm_to_dc(session, r, current_user_id) for r in rows]

    def patch_task(
        self,
        task_id: str,
        expected_revision: int,
        title: Optional[str],
        description: Optional[str],
        user_id: int,
        parent_task_id: Optional[str] = None,
        parent_supplied: bool = False,
        build_response: bool = True,
    ) -> Optional[TaskPublicDC]:
        """``build_response=False``: a caller that builds its own final DTO (one mixed
        PATCH) skips this intermediate one; checks and writes are unchanged."""
        with self._session() as session:
            t = session.get(TaskORM, task_id)
            if not t or not self.can_read_task(user_id,t,session):
                raise NotFound("Task not found")  # FIX_PLAN 0.1: no hint that the task exists
            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            from tracker import can_edit_description,metadata,activity
            if title is not None or parent_supplied or description is None:
                self.require_task_right(user_id, "task.edit", t, season and season.state,
                                        "Forbidden: cannot edit this task",
                                        "Forbidden: only the chair, deputies and HR master can edit tasks in a closed season")
            elif not can_edit_description(session,t,user_id):raise Forbidden("Cannot edit task description")
            if t.revision != expected_revision:
                raise revision_conflict()
            session.info["tracker_actor"]=user_id

            if parent_supplied:
                from task_queues import validate_parent
                validate_parent(session,task_id,t.season_id,parent_task_id,user_id)
                meta=metadata(session,t)
                if meta.parent_task_id!=parent_task_id:
                    # A direct PATCH must respect the same two-card access checks
                    # as /relations, including when removing a hidden parent.
                    from tracker import can_edit_public, visible_task
                    for endpoint in (meta.parent_task_id, parent_task_id):
                        if endpoint:
                            parent = visible_task(session, endpoint, user_id, write=True)
                            if not can_edit_public(session, t, user_id, relation_target=parent):
                                raise Forbidden("Cannot edit the task's parent")
                    before=meta.parent_task_id;meta.parent_task_id=parent_task_id
                    activity(session,t,"task_updated",user_id,"Изменена родительская задача",
                        changes=[dict(field="parent_task_id",label="Родительская задача",before=before,after=parent_task_id)])
            if title is not None:
                t.title = title
            if description is not None:
                t.description_json = json.dumps({"format": "markdown", "body": description})
            t.revision += 1
            session.commit()
            return _task_orm_to_dc(session, t, user_id) if build_response else None

    # ─────────────────────────────────────────────────────────────
    #  BE-03: ASSIGNMENT ACTIONS
    # ─────────────────────────────────────────────────────────────

    def start_assignment(self, assignment_id: str, expected_revision: int, user_id: int) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            task=session.get(TaskORM,a.task_id)
            if not task or not self.can_read_task(user_id,task,session):raise NotFound("Assignment not found")  # like its GET (GL-24)
            self.require_accountable_task(session, task)
            if task.season_id and session.get(SeasonORM,task.season_id).state=="closed":raise season_closed()
            if a.assignee_user_id != user_id:
                raise Forbidden("Forbidden: only assignee can start assignment")
            if a.revision != expected_revision:
                raise revision_conflict()
            if a.status != "assigned":
                raise Conflict(f"Cannot start assignment with status '{a.status}'")

            a.status = "in_progress"
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()
            session.commit()
            return _assignment_orm_to_dc(session, a, user_id)

    def request_help_assignment(
        self, assignment_id: str, expected_revision: int, user_id: int, message: Optional[str] = None
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            task=session.get(TaskORM,a.task_id)
            if not task or not self.can_read_task(user_id,task,session):raise NotFound("Assignment not found")  # like its GET (GL-24)
            self.require_accountable_task(session, task)
            if task.season_id and session.get(SeasonORM,task.season_id).state=="closed":raise season_closed()
            if a.assignee_user_id != user_id:
                raise Forbidden("Forbidden: only assignee can request help")
            if a.revision != expected_revision:
                raise revision_conflict()
            if a.status not in ("assigned", "in_progress", "needs_revision"):
                raise Conflict(f"Cannot request help in status '{a.status}'")

            now_str = datetime.now(timezone.utc).isoformat()
            a.status = "help_required"
            a.revision += 1
            a.updated_at = now_str

            if message and message.strip():
                comm = CommentORM(
                    comment_id=f"comment-{uuid.uuid4()}",
                    task_id=a.task_id,
                    author_user_id=user_id,
                    content_json=json.dumps({"format": "markdown", "body": message}),
                    history_json="[]",
                    created_at=now_str,
                )
                session.add(comm)

            t = session.get(TaskORM, a.task_id)
            if t:
                leads = self.get_scope_leads(t.scope_kind, t.scope_id)
                for lead_uid in leads:
                    if lead_uid != user_id:
                        session.add(
                            NotificationORM(
                                notification_id=str(uuid.uuid4()),
                                user_id=lead_uid,
                                kind="task_help_required",
                                payload_json=json.dumps({
                                    "task_id": t.task_id,
                                    "assignment_id": a.assignment_id,
                                    "assignee_user_id": user_id,
                                    "title": t.title,
                                }),
                                is_read=False,
                                created_at=now_str,
                            )
                        )

            session.commit()
            return _assignment_orm_to_dc(session, a, user_id)

    def resume_assignment(self, assignment_id: str, expected_revision: int, user_id: int) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            task=session.get(TaskORM,a.task_id)
            if not task or not self.can_read_task(user_id,task,session):raise NotFound("Assignment not found")  # like its GET (GL-24)
            self.require_accountable_task(session, task)
            if task.season_id and session.get(SeasonORM,task.season_id).state=="closed":raise season_closed()
            if a.assignee_user_id != user_id:
                raise Forbidden("Forbidden: only assignee can resume assignment")
            if a.revision != expected_revision:
                raise revision_conflict()
            if a.status != "help_required":
                raise Conflict(f"Cannot resume assignment in status '{a.status}'")

            a.status = "in_progress"
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()
            session.commit()
            return _assignment_orm_to_dc(session, a, user_id)

    def submit_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        user_id: int,
        text: str,
        links: list[str],
        file_ids: list[str],
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            task=session.get(TaskORM,a.task_id)
            if not task or not self.can_read_task(user_id,task,session):raise NotFound("Assignment not found")  # like its GET (GL-24)
            self.require_accountable_task(session, task)
            if task.season_id and session.get(SeasonORM,task.season_id).state=="closed":raise season_closed()
            if a.assignee_user_id != user_id:
                raise Forbidden("Forbidden: only assignee can submit assignment")
            if a.revision != expected_revision:
                raise revision_conflict()
            if a.status not in ("assigned", "in_progress", "help_required", "needs_revision"):
                raise Conflict(f"Cannot submit in status '{a.status}'")

            from file_access import check_attachments
            check_attachments(session,file_ids,"assignment",assignment_id,user_id)
            if any(not link.startswith(("https://","http://")) for link in links):raise InvalidInput("Invalid result link")
            now_str = datetime.now(timezone.utc).isoformat()
            sub = SubmissionORM(
                submission_id=f"submission-{uuid.uuid4()}",
                assignment_id=a.assignment_id,
                submitted_at=now_str,
                text_json=json.dumps({"format": "markdown", "body": text}),
                links_json=json.dumps(links or []),
                files_json=json.dumps(file_ids or []),
                created_by_user_id=user_id,
            )
            session.add(sub)

            a.status = "submitted"
            a.effective_completed_at = now_str
            a.revision += 1
            a.updated_at = now_str
            session.commit()
            return _assignment_orm_to_dc(session, a, user_id)

    def accept_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        evaluation: float,
        review_note: Optional[str],
        reviewer_user_id: int,
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")

            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(reviewer_user_id, "task.review", t, season and season.state,
                                    "Forbidden: cannot accept assignment for this scope",
                                    "Forbidden: only the chair, deputies and HR master can accept/evaluate in a closed season")

            if a.revision != expected_revision:
                raise revision_conflict()

            if a.status != "submitted":raise Conflict("Conflict: only submitted assignments can be accepted")
            if evaluation not in (1.0, 1.5):
                raise InvalidInput("Evaluation for accepted assignment must be 1.0 or 1.5")

            if a.hours is None:
                raise InvalidInput("Hours must be set before accepting assignment")

            if not a.effective_completed_at:
                last_sub = (
                    session.query(SubmissionORM)
                    .filter(SubmissionORM.assignment_id == a.assignment_id)
                    .order_by(SubmissionORM.submitted_at.desc())
                    .first()
                )
                if not last_sub:raise InvalidInput("Submission required")
                a.effective_completed_at = last_sub.submitted_at

            a.status = "accepted"
            a.evaluation = evaluation
            a.review_note = review_note
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()

            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=a.assignment_id,
                    changed_by_user_id=reviewer_user_id,
                    reason=review_note or "Assignment accepted",
                    old_values_json=json.dumps({"status": "submitted"}),
                    new_values_json=json.dumps({"status": "accepted", "evaluation": evaluation}),
                    created_at=a.updated_at,
                )
            )
            _recalculate_assignment_contribution(session, a, t)
            from season_summaries import refresh
            refresh(session,t.season_id,reviewer_user_id,review_note or "Assignment accepted")
            from notifications import emit
            emit(session,[a.assignee_user_id],"task_accepted",dict(task_id=t.task_id,title=t.title),"accepted:"+a.assignment_id+":"+str(a.revision),reviewer_user_id)
            session.commit()
            return _assignment_orm_to_dc(session, a, reviewer_user_id)

    def request_revision_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        review_note: str,
        reviewer_user_id: int,
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")

            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(reviewer_user_id, "task.review", t, season and season.state,
                                    "Forbidden: cannot review assignment for this scope",
                                    "Forbidden: only the chair, deputies and HR master can request revision in a closed season")

            if a.revision != expected_revision:
                raise revision_conflict()

            if a.status not in ("submitted","accepted"):raise Conflict("Conflict: assignment has no reviewable result")
            if not review_note or not review_note.strip():
                raise InvalidInput("Review note is required")

            a.status = "needs_revision"
            a.review_note = review_note
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()

            session.add(
                NotificationORM(
                    notification_id=str(uuid.uuid4()),
                    user_id=a.assignee_user_id,
                    kind="task_revision_requested",
                    payload_json=json.dumps({
                        "task_id": t.task_id,
                        "assignment_id": a.assignment_id,
                        "title": t.title,
                        "review_note": review_note,
                    }),
                    is_read=False,
                    created_at=a.updated_at,
                )
            )

            _recalculate_assignment_contribution(session, a, t)
            from season_summaries import refresh
            refresh(session,t.season_id,reviewer_user_id,review_note)
            session.commit()
            return _assignment_orm_to_dc(session, a, reviewer_user_id)

    def not_complete_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        evaluation: float,
        reason: str,
        reviewer_user_id: int,
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")

            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(reviewer_user_id, "task.review", t, season and season.state,
                                    "Forbidden: cannot manage assignment for this scope",
                                    "Forbidden: only the chair, deputies and HR master can mark not completed in a closed season")

            if a.revision != expected_revision:
                raise revision_conflict()
            # A final outcome changes only through assessment inputs (A-TSK-2).
            if a.status not in UNRESOLVED_STATUSES:
                raise Conflict("Conflict: only unresolved assignments can be marked not completed")

            if evaluation not in (0.0, -1.0):
                raise InvalidInput("Evaluation for not completed assignment must be 0 or -1")

            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")

            old = {"status": a.status, "evaluation": a.evaluation}
            a.status = "not_completed"
            a.evaluation = evaluation
            a.review_note = reason
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()
            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=a.assignment_id,
                    changed_by_user_id=reviewer_user_id,
                    reason=reason,
                    old_values_json=json.dumps(old),
                    new_values_json=json.dumps({"status": "not_completed", "evaluation": evaluation}),
                    created_at=a.updated_at,
                )
            )

            _recalculate_assignment_contribution(session, a, t)
            from season_summaries import refresh
            refresh(session,t.season_id,reviewer_user_id,reason)
            session.commit()
            return _assignment_orm_to_dc(session, a, reviewer_user_id)

    def cancel_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        reason: str,
        reviewer_user_id: int,
    ) -> AssignmentPublicDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")

            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(reviewer_user_id, "task.review", t, season and season.state,
                                    "Forbidden: cannot cancel assignment for this scope",
                                    "Forbidden: only the chair, deputies and HR master can cancel assignment in a closed season")

            if a.revision != expected_revision:
                raise revision_conflict()
            if a.status not in UNRESOLVED_STATUSES:
                raise Conflict("Conflict: only unresolved assignments can be cancelled")

            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")

            old_status, old_evaluation = a.status, a.evaluation
            a.status = "cancelled"
            # Cancelled is "without an evaluation": a revision request may have left one.
            a.evaluation = None
            a.review_note = reason
            a.revision += 1
            a.updated_at = datetime.now(timezone.utc).isoformat()

            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=a.assignment_id,
                    changed_by_user_id=reviewer_user_id,
                    reason=reason,
                    old_values_json=json.dumps({"status": old_status, "evaluation": old_evaluation}),
                    new_values_json=json.dumps({"status": "cancelled", "evaluation": None}),
                    created_at=a.updated_at,
                )
            )

            _recalculate_assignment_contribution(session, a, t)
            from season_summaries import refresh
            refresh(session,t.season_id,reviewer_user_id,reason)
            session.commit()
            return _assignment_orm_to_dc(session, a, reviewer_user_id)

    def list_unresolved_assignments(
        self,
        season_id: Optional[str] = None,
        scope_kind: Optional[str] = None,
        scope_id: Optional[str] = None,
        orphaned_only: bool = False,
        current_user_id: Optional[int] = None,
        select=None,
    ) -> list[UnresolvedAssignmentDC]:
        """Unresolved assignments the reader may review, optionally one selected page.

        The reader's task access and task.review run over every candidate first.
        ``select`` then receives these lightweight rows (``deadline_at`` and
        ``assignment_id``) and returns the ones to build, in response order, e.g. a
        keyset page. Assignment DTOs, submissions and the assignees' own task access
        are computed only for the selected rows; orphaned_only depends on the
        assignee's access, so it is evaluated for every candidate before ``select``.
        """
        with self._session() as session:
            active_statuses = UNRESOLVED_STATUSES
            query = (
                session.query(AssignmentORM, TaskORM, TaskTrackerORM.roster_initialized,
                              TaskRosterORM.assignment_id)
                .join(TaskORM, AssignmentORM.task_id == TaskORM.task_id)
                .outerjoin(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
                .outerjoin(TaskRosterORM, (TaskRosterORM.task_id == TaskORM.task_id)
                           & (TaskRosterORM.user_id == AssignmentORM.assignee_user_id)
                           & (TaskRosterORM.role == "assignee"))
                .filter(or_(TaskTrackerORM.status.is_(None), TaskTrackerORM.status != "cancelled"))
            )
            if season_id:
                query = query.filter(TaskORM.season_id == season_id)
            if scope_kind:
                query = query.filter(TaskORM.scope_kind == scope_kind)
            if scope_id:
                query = query.filter(TaskORM.scope_id == scope_id)

            pairs = query.all()
            # Removed assignments still need a KKR decision. A new assignment for
            # the same user must not make their previous one reassignable again.
            former = {a.assignment_id for a, _, initialized, current_id in pairs
                      if initialized and current_id != a.assignment_id}
            from tracker import is_control_task
            # The central batch task ACL records the same task_read decisions the
            # per-row checks below use (a no-op outside a clean read UOW).
            from task_queues import readable_tasks_many
            import access
            candidates = [(a, t) for a, t, _, _ in pairs
                          if t.scope_kind != "queue" and a.status in active_statuses and not is_control_task(session, t.task_id)]
            if current_user_id is not None:
                readable_tasks_many(session, {current_user_id: list({t.task_id: t for _, t in candidates}.values())})
            reviewable = {}
            visible = []
            for a, t in candidates:
                if current_user_id is not None:
                    if not self.can_read_task(current_user_id,t,session):continue
                    key = (t.scope_kind, t.scope_id, t.season_id)
                    if key not in reviewable:
                        reviewable[key] = access.allowed(current_user_id, "task.review", t.scope_kind, t.scope_id,
                                                         state=access.season_state(t.season_id))
                    if not reviewable[key]:
                        continue
                visible.append((a, t))

            def assignee_access(rows):
                by_user = {}
                for a, t in rows:
                    by_user.setdefault(a.assignee_user_id, {})[t.task_id] = t
                readable_tasks_many(session, {uid: list(tasks.values()) for uid, tasks in by_user.items()})

            def unavailable(a, t):
                _note_user(a.assignee_user_id)
                u = session.get(UserORM, a.assignee_user_id)
                if not u or u.banned or getattr(u, "account_state", "active") != "active":
                    return "archived"
                if not self.can_read_task(a.assignee_user_id,t,session):
                    return "left_scope"
                return None

            reasons = {}
            if orphaned_only:
                assignee_access(visible)
                for a, t in visible:
                    reasons[a.assignment_id] = unavailable(a, t)
                visible = [(a, t) for a, t in visible if reasons[a.assignment_id] is not None]
            rows = [_UnresolvedCandidate(a, t) for a, t in visible]
            if select is not None:
                rows = select(rows)
            selected = [(row.assignment, row.task) for row in rows]
            if not orphaned_only:
                assignee_access(selected)
            _prime_assignment_details(session, [a for a, _ in selected])
            from read_context import reusable
            subevent_ids = sorted({t.scope_id for _, t in selected if t.scope_kind == "subevent" and t.scope_id})
            if subevent_ids and reusable(session):
                # The selected rows' scope titles; the read UOW holds these rows.
                session.query(SubeventORM).filter(SubeventORM.subevent_id.in_(subevent_ids)).all()
            results = []
            for a, t in selected:
                unavail = reasons[a.assignment_id] if orphaned_only else unavailable(a, t)
                a_dc=_assignment_orm_to_dc(session,a,current_user_id)
                a_dc.assignee_unavailable_reason = unavail
                if a.assignment_id in former and "reassign_assignment" in a_dc.capabilities:
                    a_dc.capabilities.remove("reassign_assignment")
                results.append(
                    UnresolvedAssignmentDC(
                        assignment=a_dc,
                        task_id=t.task_id,
                        task_title=t.title,
                        season_id=t.season_id,
                        scope=ScopeRefDC(kind=t.scope_kind, id=t.scope_id),
                        deadline_at=t.deadline_at,
                    )
                )
            return results

    def reassign_assignment(
        self,
        assignment_id: str,
        expected_revision: int,
        new_assignee_user_id: int,
        hours: float,
        previous_outcome: str,
        evaluation: Optional[float],
        reason: str,
        manager_user_id: int,
    ) -> tuple[AssignmentPublicDC, AssignmentPublicDC]:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")

            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(manager_user_id, "task.add_assignment", t, season and season.state,
                                    "Forbidden: cannot manage assignments for this scope",
                                    "Forbidden: only the chair, deputies and HR master can reassign in a closed season")

            if a.inputs_revision != expected_revision:
                raise revision_conflict()

            from tracker import metadata as tracker_metadata, participants
            shared_meta = tracker_metadata(session, t)
            if shared_meta.status == "cancelled":
                raise Conflict("A cancelled task cannot be reassigned", "task_cancelled")
            if a.status not in UNRESOLVED_STATUSES or a.assignment_id not in {row.assignment_id for row in participants(session,t.task_id)}:
                raise Conflict("Conflict: only current unresolved task participants can be reassigned")
            from validation import hours as check_hours
            check_hours(hours)
            if previous_outcome not in ("cancelled", "not_completed"):
                raise InvalidInput("previous_outcome must be 'cancelled' or 'not_completed'")

            if previous_outcome == "not_completed":
                from task_seasons import require_season
                require_season(t)
                if evaluation not in (0.0, -1.0):
                    raise InvalidInput("evaluation of 0 or -1 is required when outcome is not_completed")
            elif previous_outcome == "cancelled":
                if evaluation is not None:
                    raise InvalidInput("evaluation must not be provided when outcome is cancelled")

            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")

            # Check new assignee
            from service_account import refuse
            refuse(session, new_assignee_user_id)
            new_u = session.get(UserORM, new_assignee_user_id)
            if not new_u or new_u.banned or getattr(new_u, "account_state", "active") != "active":
                raise InvalidInput(f"Invalid new assignee {new_assignee_user_id}: user must be active and approved", "inactive_user")
            if not self.can_read_task(new_assignee_user_id,t,session):raise InvalidInput("New assignee must have queue access")
            if not self.is_member_or_leader_in_scope(new_assignee_user_id, t.scope_kind, t.scope_id):
                raise InvalidInput(f"New assignee {new_assignee_user_id} is not in scope")

            # Current joint participation is independent of private personal outcomes.
            if any(row.assignee_user_id == new_assignee_user_id for row in participants(session,t.task_id)):
                raise Conflict("New assignee already has an active assignment on this task")

            before_assignees=[str(row.assignee_user_id) for row in participants(session,t.task_id)]
            shared_status = shared_meta.status
            now_str = datetime.now(timezone.utc).isoformat()
            old_status = a.status
            a.status = previous_outcome
            a.evaluation = evaluation
            a.review_note = reason
            a.revision += 1
            a.updated_at = now_str
            _recalculate_assignment_contribution(session, a, t)

            new_asgn = AssignmentORM(
                assignment_id=f"assignment-{uuid.uuid4()}",
                task_id=t.task_id,
                assignee_user_id=new_assignee_user_id,
                status="assigned",
                hours=hours,
                effective_completed_at=None,
                revision=1,
                created_at=now_str,
            )
            t.revision += 1
            public_statuses=json.loads(shared_meta.public_statuses_json or "{}")
            public_statuses[a.assignment_id]="closed"
            public_statuses[new_asgn.assignment_id]=shared_status
            shared_meta.public_statuses_json=json.dumps(public_statuses)
            revisions=json.loads(shared_meta.public_revisions_json or "{}")
            revisions[a.assignment_id]=revisions.get(a.assignment_id,1)+1
            revisions[new_asgn.assignment_id]=1
            shared_meta.public_revisions_json=json.dumps(revisions)
            session.add(new_asgn)
            from tracker import roster
            old_member=next((m for m in roster(session,t.task_id) if m.user_id==a.assignee_user_id),None)
            if old_member:old_member.role="watcher";old_member.updated_at=now_str
            new_member=next((m for m in roster(session,t.task_id) if m.user_id==new_assignee_user_id),None)
            if not new_member:
                new_member=TaskRosterORM(task_id=t.task_id,user_id=new_assignee_user_id,role="assignee",created_at=now_str);session.add(new_member)
            new_member.role="assignee";new_member.assignment_id=new_asgn.assignment_id;new_member.updated_at=now_str
            from notifications import task_assigned
            task_assigned(session, t, new_assignee_user_id, new_asgn.assignment_id)
            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=a.assignment_id,
                    changed_by_user_id=manager_user_id,
                    reason=reason,
                    old_values_json=json.dumps({"status": old_status, "assignee_user_id": a.assignee_user_id}),
                    new_values_json=json.dumps({"status": a.status, "evaluation": a.evaluation, "new_assignment_id": new_asgn.assignment_id, "new_assignee_user_id": new_assignee_user_id}),
                    created_at=now_str,
                )
            )
            from tracker import activity
            activity(session,t,"assignee_changed",manager_user_id,"Изменён состав исполнителей",at=now_str,
                changes=[dict(field="assignees",label="Исполнители (ID)",before=before_assignees,after=[str(row.assignee_user_id) for row in participants(session,t.task_id)])])
            from season_summaries import refresh
            refresh(session,t.season_id,manager_user_id,reason)
            session.commit()

            old_dc = _assignment_orm_to_dc(session, a, manager_user_id)
            new_dc = _assignment_orm_to_dc(session, new_asgn, manager_user_id)
            return old_dc, new_dc

    def get_task_assessment_inputs(self, task_id: str, current_user_id: int) -> TaskInputsDC:
        with self._session() as session:
            t = session.get(TaskORM, task_id)
            if not t:
                raise NotFound("Task not found")
            # Not readable at all: the same answer as a missing task (A-SEC-6).
            if not self.can_read_task(current_user_id,t,session):
                raise NotFound("Task not found")
            self.require_accountable_task(session, t)
            if t.scope_kind=="queue":raise InvalidInput("Independent tasks have no accounting source")
            import access
            if not access.scope_inputs(current_user_id, t.scope_kind, t.scope_id, t.season_id):
                raise Forbidden("Forbidden: cannot view task assessment inputs")
            crit = CriteriaDC(**criteria_flags(t.criteria_json))
            from tracker import metadata
            meta = metadata(session, t)
            return TaskInputsDC(
                task_id=t.task_id,
                assigned_at=t.assigned_at,
                starts_at=meta.starts_at,
                starts_all_day=bool(meta.starts_all_day),
                deadline_at=t.deadline_at,
                deadline_all_day=bool(meta.deadline_all_day),
                criteria=crit,
                public_revision=t.revision,
                revision=meta.assessment_revision or 1,
                capabilities=access.inputs_caps(current_user_id, t.scope_kind, t.scope_id, t.season_id),
            )

    def require_dates_right(self, user_id: int, t, state, changes) -> None:
        """Check the assessment date right against the task's own scope and season.
        `changes` holds (new, old) pairs; a new value naming the same instant is no move."""
        from participation import dt
        if any(new is not None and (old is None or dt(new) != dt(old)) for new, old in changes):
            self.require_task_right(user_id, "task.dates.edit", t, state,
                                    "Forbidden: cannot change assessment dates for this task",
                                    "Forbidden: only the chair, deputies and HR master change task dates in a closed season")

    def record_task_inputs_audit(self, session, task, user_id, reason, before, after):
        task.updated_at = datetime.now(timezone.utc).isoformat()
        session.add(AuditLogORM(
            target_kind="task",
            target_id=task.task_id,
            changed_by_user_id=user_id,
            reason=reason,
            old_values_json=json.dumps(before),
            new_values_json=json.dumps(after),
            created_at=task.updated_at,
        ))

    def patch_task_assessment_inputs(
        self,
        task_id: str,
        expected_revision: int,
        reason: str,
        assigned_at: Optional[str] = None,
        deadline_at: Optional[str] = None,
        criteria: Optional[dict] = None,
        user_id: int = 0,
        deadline_all_day: Optional[bool] = None,
        *,
        starts_at: Optional[str] = None,
        starts_all_day: Optional[bool] = None,
        clear_starts_at: bool = False,
        expected_public_revision: Optional[int] = None,
    ) -> TaskInputsDC:
        with self._session() as session:
            t = session.get(TaskORM, task_id)
            if not t:
                raise NotFound("Task not found")
            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(user_id, "task.inputs.edit", t, season and season.state,
                                    "Forbidden: cannot edit task assessment inputs",
                                    "Forbidden: only the chair, deputies and HR master can edit assessment inputs in a closed season")
            self.require_accountable_task(session, t)
            from participation import dt
            from validation import planned_start, task_time, timestamp, validate_planned_start
            from task_seasons import period
            if assigned_at is not None:assigned_at=timestamp(assigned_at)
            if deadline_all_day is not None and deadline_at is None:
                raise InvalidInput("The all-day setting requires a deadline")
            deadline_at = task_time(deadline_at, all_day=bool(deadline_all_day), end=True)
            from tracker import can_extend_deadline, metadata
            meta = metadata(session, t)
            old_start = meta.starts_at
            old_start_all_day = bool(meta.starts_all_day)
            old_all_day = bool(meta.deadline_all_day)
            start_supplied = starts_at is not None or clear_starts_at
            if starts_all_day is not None and not start_supplied:
                raise InvalidInput("The all-day setting requires a task start")
            new_start = old_start
            new_start_all_day = old_start_all_day
            if start_supplied:
                new_start_all_day = bool(starts_all_day)
                new_start = planned_start(starts_at, all_day=new_start_all_day, previous=old_start)
            start_changed = (new_start, new_start_all_day) != (old_start, old_start_all_day)
            state = season.state if season else "open"
            self.require_dates_right(user_id, t, state, ((assigned_at, t.assigned_at),))
            if start_changed:
                self.require_task_right(user_id, "task.dates.edit", t, state,
                                        "Cannot change task dates", "Cannot change closed season task dates")
            deadline_changed = deadline_at is not None and (not t.deadline_at or dt(deadline_at) != dt(t.deadline_at))
            all_day_changed = deadline_all_day is not None and deadline_all_day != old_all_day
            if deadline_changed or all_day_changed:
                extending = deadline_changed and t.deadline_at and dt(deadline_at) > dt(t.deadline_at)
                if not (extending and can_extend_deadline(session, t, meta, user_id, state)):
                    self.require_task_right(user_id, "task.dates.edit", t, state,
                                            "Cannot change assessment dates for this task",
                                            "Only the chair, deputies and HR master change task dates in a closed season")
            if (meta.assessment_revision or 1) != expected_revision or (
                start_supplied and t.revision != expected_public_revision
            ):
                raise revision_conflict()
            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")

            # Start-only corrections use their own validation, also for historical tasks.
            change_other_accounting = not start_supplied or any(
                value is not None for value in (assigned_at, deadline_at, criteria)
            )
            final_deadline = deadline_at or t.deadline_at
            if change_other_accounting and final_deadline is not None:
                period(assigned_at or t.assigned_at, final_deadline, season, start_moved=assigned_at is not None and deadline_at is None)
            if start_changed or deadline_at is not None:
                validate_planned_start(new_start, final_deadline, season)
            old_assigned = t.assigned_at
            old_deadline = t.deadline_at
            old_criteria = json.loads(t.criteria_json or "{}")

            # The same instant in another notation is kept as stored.
            if assigned_at is not None and dt(assigned_at) != dt(t.assigned_at):
                t.assigned_at = assigned_at
            if start_changed:
                meta.starts_at = new_start
                meta.starts_all_day = new_start_all_day
            if deadline_changed:
                t.deadline_at = deadline_at
                meta.deadline_all_day = bool(deadline_all_day)
            elif deadline_all_day is not None:
                meta.deadline_all_day = deadline_all_day
            if criteria is not None:
                t.criteria_json = json.dumps(criteria)

            meta.assessment_revision=(meta.assessment_revision or 1)+1
            if start_changed or t.deadline_at != old_deadline or meta.deadline_all_day != old_all_day:
                t.revision += 1
            self.record_task_inputs_audit(session, t, user_id, reason, {
                "assigned_at": old_assigned, "starts_at": old_start, "starts_all_day": old_start_all_day,
                "deadline_at": old_deadline, "deadline_all_day": old_all_day, "criteria": old_criteria,
            }, {
                "assigned_at": t.assigned_at, "starts_at": meta.starts_at, "starts_all_day": meta.starts_all_day,
                "deadline_at": t.deadline_at, "deadline_all_day": meta.deadline_all_day,
                "criteria": json.loads(t.criteria_json or "{}"),
            })

            if change_other_accounting:
                from season_summaries import refresh, store_snapshot
                if new_start != old_start and state == "closed":
                    store_snapshot(session, t.season_id, user_id, "Preserved before task start correction", capture_analytics=False)
                assignments = session.query(AssignmentORM).filter(AssignmentORM.task_id == t.task_id).all()
                for a in assignments:
                    _recalculate_assignment_contribution(session, a, t, meta=meta)

                refresh(session, t.season_id, user_id, reason)
            elif new_start != old_start:
                refresh_task_start_accounting(session, t, meta, season, user_id, reason, allow_closed=True)
            session.commit()
            return self.get_task_assessment_inputs(task_id, user_id)

    def get_assignment_assessment_inputs(self, assignment_id: str, current_user_id: int) -> AssessmentInputsDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")
            if not self.can_read_task(current_user_id,t,session):
                raise NotFound("Assignment not found")
            self.require_accountable_task(session, t)
            if t.scope_kind=="queue":raise InvalidInput("Independent tasks have no accounting source")
            import access
            if not access.scope_inputs(current_user_id, t.scope_kind, t.scope_id, t.season_id):
                raise Forbidden("Forbidden: cannot view assignment assessment inputs")
            return _assessment_inputs_dc(a, t, current_user_id)

    def patch_assignment_assessment_inputs(
        self,
        assignment_id: str,
        expected_revision: int,
        reason: str,
        hours: Optional[float] = None,
        evaluation: Optional[float] = None,
        effective_completed_at: Optional[str] = None,
        user_id: int = 0,
        observed_closed_at: Optional[str] = None,
    ) -> AssessmentInputsDC:
        with self._session() as session:
            a = session.get(AssignmentORM, assignment_id)
            if not a:
                raise NotFound("Assignment not found")
            t = session.get(TaskORM, a.task_id)
            if not t:
                raise NotFound("Task not found")
            season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
            self.require_task_right(user_id, "task.inputs.edit", t, season and season.state,
                                    "Forbidden: cannot edit assignment assessment inputs",
                                    "Forbidden: only the chair, deputies and HR master can edit assessment inputs in a closed season")
            from participation import dt
            from validation import assessment, hours as check_hours, timestamp
            manual_completion = effective_completed_at is not None and observed_closed_at is None
            if effective_completed_at is not None:effective_completed_at=timestamp(effective_completed_at)
            if observed_closed_at is not None:
                from tracker import public_status
                from task_completion import completion_at
                meta = session.query(TaskTrackerORM).filter_by(task_id=t.task_id).first()
                if not meta or public_status(meta.status) != "closed" or not meta.closed_at or observed_closed_at != meta.closed_at:
                    raise InvalidInput("A current observed task closure is required")
                # Acknowledging closure cannot erase a private correction.
                effective_completed_at = a.effective_completed_at or completion_at(session,t,meta)
            else:
                self.require_dates_right(user_id, t, season and season.state, ((effective_completed_at, a.effective_completed_at),))
            from tracker import require_closed_task
            require_closed_task(session, t, season and season.state)  # SE-12, owner 2026-11-01
            if a.inputs_revision != expected_revision:
                raise revision_conflict()
            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")
            if evaluation is not None and a.status == "cancelled":
                raise Conflict("Conflict: a cancelled assignment has no evaluation")

            if hours is not None:check_hours(hours)
            if effective_completed_at is not None and a.effective_completed_at and dt(effective_completed_at) == dt(a.effective_completed_at):
                effective_completed_at = None  # the same instant in another notation
            if evaluation in (1,1.5) and not (effective_completed_at or a.effective_completed_at):
                from task_completion import completion_at
                # An authorized evaluation may acknowledge an actual observed submission;
                # this is not permission to invent or override a completion date.
                shared=session.query(TaskSubmissionORM).filter_by(task_id=t.task_id).order_by(TaskSubmissionORM.submitted_at.desc()).first()
                legacy=session.query(SubmissionORM).filter_by(assignment_id=a.assignment_id).order_by(SubmissionORM.submitted_at.desc()).first()
                observed=[row.submitted_at for row in (shared,legacy) if row]
                effective_completed_at=completion_at(session,t) or (max(observed,key=dt) if observed else None)
            assessment(evaluation if evaluation is not None else a.evaluation,effective_completed_at or a.effective_completed_at)
            old_hours = a.hours
            old_eval = a.evaluation
            old_completed = a.effective_completed_at
            old_status = a.status

            if hours is not None:
                if hours < 0:
                    raise InvalidInput("Hours cannot be negative")
                a.hours = hours
            if evaluation is not None:
                if evaluation not in (-1.0, 0.0, 1.0, 1.5):
                    raise InvalidInput("Evaluation must be -1, 0, 1, or 1.5")
                a.evaluation = evaluation
                if evaluation in (1.0, 1.5):
                    a.status = "accepted"
                elif evaluation in (0.0, -1.0):
                    a.status = "not_completed"
            if effective_completed_at is not None:
                a.effective_completed_at = effective_completed_at
                a.completion_overridden = manual_completion

            # Personal accounting outcomes do not change the joint workflow revision.
            # The shared task status and activity remain independent of private inputs.
            a.updated_at = datetime.now(timezone.utc).isoformat()
            _recalculate_assignment_contribution(session, a, t)

            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=a.assignment_id,
                    changed_by_user_id=user_id,
                    reason=reason,
                    old_values_json=json.dumps({"hours": old_hours, "evaluation": old_eval, "effective_completed_at": old_completed, "status": old_status}),
                    new_values_json=json.dumps({"hours": a.hours, "evaluation": a.evaluation, "effective_completed_at": a.effective_completed_at, "status": a.status}),
                    created_at=a.updated_at,
                )
            )

            from season_summaries import refresh
            refresh(session,t.season_id,user_id,reason)
            session.commit()
            return _assessment_inputs_dc(a, t, user_id)

    def bulk_hours(self, items: list[dict], hours: float, reason: str, user_id: int) -> list[AssessmentInputsDC]:
        if hours < 0:
            raise InvalidInput("Hours cannot be negative")
        if not reason or not reason.strip():
            raise InvalidInput("Reason is required")
        with self._session() as session:
            loaded_items = []
            for item in items:
                aid = item.get("assignment_id")
                exp_rev = item.get("expected_revision")
                a = session.get(AssignmentORM, aid)
                if not a:
                    raise NotFound(f"Assignment {aid} not found")
                t = session.get(TaskORM, a.task_id)
                if not t:
                    raise NotFound(f"Task for assignment {aid} not found")
                season = session.get(SeasonORM, t.season_id) if t.season_id is not None else None
                self.require_task_right(user_id, "task.inputs.edit", t, season and season.state,
                                        f"Forbidden: cannot edit assessment inputs for assignment {aid}",
                                        "Forbidden: only the chair, deputies and HR master can edit assessment inputs in a closed season")
                if a.inputs_revision != exp_rev:
                    raise revision_conflict(f"Conflict: revision mismatch for assignment {aid}")
                loaded_items.append((a, t))

            res = []
            now_str = datetime.now(timezone.utc).isoformat()
            for a, t in loaded_items:
                old_h = a.hours
                a.hours = hours
                a.updated_at = now_str
                _recalculate_assignment_contribution(session, a, t)
                session.add(
                    AuditLogORM(
                        target_kind="assignment",
                        target_id=a.assignment_id,
                        changed_by_user_id=user_id,
                        reason=reason,
                        old_values_json=json.dumps({"hours": old_h}),
                        new_values_json=json.dumps({"hours": a.hours}),
                        created_at=now_str,
                    )
                )
            from season_summaries import refresh
            session.flush()
            ids=[item["assignment_id"] for item in items]
            season_ids={row[0] for row in session.query(TaskORM.season_id).join(AssignmentORM).filter(AssignmentORM.assignment_id.in_(ids))}
            for sid in season_ids:refresh(session,sid,user_id,reason)
            session.commit()
            # After the flush: it is what moves each inputs revision.
            res.extend(_assessment_inputs_dc(a, t, user_id) for a, t in loaded_items)
            return res

    def list_assessments(
        self,
        current_user_id: int,
        season_id: Optional[str] = None,
        source_kind: Optional[str] = None,
        source_id: Optional[str] = None,
        participant_id: Optional[str] = None,
        user_id: Optional[int] = None,
    ) -> list[CalculatedContributionDC]:
        import access
        if not access.allowed(current_user_id, "kkr.view"):
            raise Forbidden("Forbidden: only the chair, deputies, HR master and HR deputy can view assessments")

        with self._session() as session:
            q = session.query(ContributionORM)
            if season_id:
                q = q.filter(ContributionORM.season_id == season_id)
            if source_kind:
                q = q.filter(ContributionORM.source_kind == source_kind)
            if source_id:
                if source_id.startswith("chair-merits:"):
                    q = q.filter(ContributionORM.source_kind == "chair_merit",
                        ContributionORM.season_id == source_id.removeprefix("chair-merits:"),
                        ContributionORM.source_id.in_((source_id, "merit")))
                else:
                    q = q.filter(ContributionORM.source_id == source_id)
            if user_id:
                q = q.filter(ContributionORM.user_id == user_id)
            if participant_id:
                q = q.filter(ContributionORM.participant_id == participant_id)

            contribs = q.order_by(ContributionORM.created_at.desc()).all()
            results = []
            from task_queues import opaque_credit_id
            for c in contribs:
                u = session.get(UserORM, c.user_id)
                u_ref = _user_to_ref_dc(u) or UserRefDC(user_id=c.user_id, display_name=f"Участник {c.user_id}", avatar_url=None)
                asgn_inputs = None
                source_hidden=False
                if c.assignment_id:
                    a = session.get(AssignmentORM, c.assignment_id)
                    task=session.get(TaskORM,a.task_id) if a else None
                    source_hidden=not task or not self.can_read_task(current_user_id,task,session)
                    if a and not source_hidden:
                        asgn_inputs = AssessmentInputsDC(
                            assignment_id=a.assignment_id,
                            hours=a.hours,
                            evaluation=a.evaluation,
                            effective_completed_at=a.effective_completed_at,
                            revision=a.inputs_revision,
                            capabilities=[],
                        )
                results.append(
                    CalculatedContributionDC(
                        contribution_id=opaque_credit_id(c.contribution_id) if source_hidden else c.contribution_id,
                        season_id=c.season_id,
                        participant_id=c.participant_id,
                        user=u_ref,
                        source_kind=c.source_kind,
                        source_id=("chair-merits:" + c.season_id) if c.source_kind == "chair_merit" else c.source_id,
                        source_title="Закрытая задача" if source_hidden else c.source_title,
                        source_hidden=source_hidden,
                        score=c.score,
                        calculation_version=c.calculation_version,
                        assignment_inputs=asgn_inputs,
                        merit_id=c.merit_id,
                        bonus_id=getattr(c, "bonus_id", None),
                        capabilities=[],
                        created_at=c.created_at or "",
                    )
                )
            return results

    def create_merit(self, merit_data: dict, created_by_user_id: int) -> MeritDC:
        season_id = merit_data.get("season_id")
        source_kind = merit_data.get("source_kind")
        if not season_id or not source_kind:
            raise InvalidInput("season_id and source_kind are required")
        if source_kind not in ("head_merit", "chair_merit", "block_volunteer", "subevent_volunteer"):
            raise InvalidInput(f"Invalid source_kind: {source_kind}")

        with self._session() as session:
            season = session.get(SeasonORM, season_id)
            if not season:
                raise NotFound("Season not found")
            import access
            from merit_rules import CREATE_ACTIONS, can_create
            # A closed season gets a new merit only from its circle (CLOSED_SEASON, SE-13): the
            # same merit.create.* rule as below, refused here before the input checks.
            if season.state == "closed" and not access.allowed(created_by_user_id, CREATE_ACTIONS[source_kind], state="closed"):
                raise Forbidden("Forbidden: only the chair, deputies and HR master can create merits in a closed season")
            if season.state == "planned" and source_kind not in ("head_merit", "subevent_volunteer"):
                raise InvalidInput("Only head_merit and subevent_volunteer are allowed in a planned season")

            event_id = merit_data.get("event_id")
            scope = merit_data.get("scope") or {}
            scope_kind = scope.get("kind")
            scope_id = scope.get("id")

            if source_kind == "chair_merit":
                denied = "Forbidden: only chair and deputies can create chair_merit"
            elif source_kind == "head_merit":
                if not event_id:
                    raise InvalidInput("event_id is required for head_merit")
                denied = "Forbidden: cannot create head_merit for this event"
            elif source_kind == "block_volunteer":
                if not scope_id:
                    raise InvalidInput("scope.id is required for block_volunteer")
                scope_kind = "block"
                denied = "Forbidden: cannot create volunteer merit for this block"
            else:
                if not scope_id:
                    raise InvalidInput("scope.id is required for subevent_volunteer")
                scope_kind = "subevent"
                if not session.get(SubeventORM, scope_id):
                    raise NotFound("Subevent not found")
                denied = "Forbidden: cannot create volunteer merit for this subevent"
            if not can_create(created_by_user_id, source_kind, event_id, scope_id, state=season.state):
                raise Forbidden(denied)

            from merit_rules import validate
            validate(session,merit_data)
            reason = merit_data.get("reason", "Создание записи учёта работы")
            if not reason or not str(reason).strip():
                raise InvalidInput("Reason is required")

            recipients = merit_data.get("recipients", [])
            if not recipients:
                raise InvalidInput("Recipients list cannot be empty")
            for r in recipients:
                uid = r.get("user_id")
                u = session.get(UserORM, uid)
                if not u or u.banned or getattr(u, "account_state", "active") != "active":
                    raise InvalidInput(f"Recipient {uid} must be active and approved", "inactive_user")
                hrs = r.get("hours", 0.0)
                if hrs < 0:
                    raise InvalidInput("Hours cannot be negative")
                ev = r.get("evaluation")
                if ev not in (-1.0, 0.0, 1.0, 1.5):
                    raise InvalidInput("Evaluation must be -1, 0, 1, or 1.5")


            assigned_at = merit_data.get("assigned_at")
            deadline_at = merit_data.get("deadline_at")
            if not assigned_at or not deadline_at:
                raise InvalidInput("assigned_at and deadline_at are required")

            title = merit_data.get("title")
            if not title or not title.strip():
                raise InvalidInput("Title is required")

            desc = merit_data.get("description", {})
            desc_json = json.dumps(desc if isinstance(desc, dict) else {"format": "markdown", "body": str(desc)})
            crit_json = json.dumps(merit_data.get("criteria", {}))
            now_str = datetime.now(timezone.utc).isoformat()
            merit_id = f"merit-{uuid.uuid4()}"

            m = MeritORM(
                merit_id=merit_id,
                season_id=season_id,
                source_kind=source_kind,
                title=title,
                description_json=desc_json,
                assigned_at=assigned_at,
                deadline_at=deadline_at,
                criteria_json=crit_json,
                recipients_json=json.dumps(recipients),
                reason=reason,
                created_by_user_id=created_by_user_id,
                created_at=now_str,
                event_id=event_id,
                scope_kind=scope_kind,
                scope_id=scope_id,
                revision=1,
            )
            session.add(m)
            _recalculate_merit_contribution(session, m)
            from season_summaries import refresh
            refresh(session,m.season_id,created_by_user_id,reason)
            session.commit()
            return _merit_orm_to_dc(session, m, created_by_user_id)

    def visible_merit_rows(
        self,
        session: Session,
        current_user_id: int,
        season_id: Optional[str] = None,
        source_kind: Optional[str] = None,
        event_id: Optional[str] = None,
    ) -> list[MeritORM]:
        """The merit records GET /merits lists for this reader, newest first."""
        q = session.query(MeritORM)
        if season_id:
            q = q.filter(MeritORM.season_id == season_id)
        if source_kind:
            q = q.filter(MeritORM.source_kind == source_kind)
        if event_id:
            q = q.filter(MeritORM.event_id == event_id)
        from merit_rules import can_manage
        return [m for m in q.order_by(MeritORM.created_at.desc()).all() if can_manage(m, current_user_id)]

    def list_merits(
        self,
        current_user_id: int,
        season_id: Optional[str] = None,
        source_kind: Optional[str] = None,
        event_id: Optional[str] = None,
    ) -> list[MeritDC]:
        with self._session() as session:
            rows = self.visible_merit_rows(session, current_user_id, season_id, source_kind, event_id)
            return [_merit_orm_to_dc(session, m, current_user_id) for m in rows]

    def get_merit(self, merit_id: str, current_user_id: int) -> MeritDC:
        with self._session() as session:
            m = session.get(MeritORM, merit_id)
            if not m:
                raise NotFound("Merit not found")
            from merit_rules import can_manage
            if not can_manage(m, current_user_id):
                raise NotFound("Merit not found")
            return _merit_orm_to_dc(session, m, current_user_id)

    def patch_merit(self, merit_id: str, expected_revision: int, values: dict, reason: str, user_id: int) -> MeritDC:
        with self._session() as session:
            m = session.get(MeritORM, merit_id)
            if not m:
                raise NotFound("Merit not found")
            season = session.get(SeasonORM, m.season_id)
            from merit_rules import can_manage
            if not can_manage(m, user_id, write=True):
                raise Forbidden("Forbidden: only the chair, deputies and HR master can edit merits in a closed season"
                                 if season and season.state == "closed" else "Forbidden: cannot edit this merit")

            if m.revision != expected_revision:
                raise revision_conflict()
            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")

            from merit_rules import validate

            candidate = dict(
                season_id=m.season_id,
                source_kind=m.source_kind,
                event_id=m.event_id,
                scope={"kind": m.scope_kind, "id": m.scope_id} if m.scope_kind else None,
                assigned_at=m.assigned_at,
                deadline_at=m.deadline_at,
                recipients=json.loads(m.recipients_json),
            )
            candidate.update(values)
            validate(session,candidate)
            before = _merit_state(m)
            if "title" in values:
                m.title = values["title"]
            if "description" in values:
                desc = values["description"]
                m.description_json = json.dumps(desc if isinstance(desc, dict) else {"format": "markdown", "body": str(desc)})
            if "assigned_at" in values:
                m.assigned_at = values["assigned_at"]
            if "deadline_at" in values:
                m.deadline_at = values["deadline_at"]
            if "criteria" in values:
                m.criteria_json = json.dumps(values["criteria"])
            if "recipients" in values:
                recips = values["recipients"]
                for r in recips:
                    hrs = r.get("hours", 0.0)
                    if hrs < 0:
                        raise InvalidInput("Hours cannot be negative")
                    ev = r.get("evaluation")
                    if ev not in (-1.0, 0.0, 1.0, 1.5):
                        raise InvalidInput("Evaluation must be -1, 0, 1, or 1.5")
                m.recipients_json = json.dumps(recips)

            m.reason = reason
            m.revision += 1
            _merit_edit_audit(session, m, before, user_id, reason, datetime.now(timezone.utc).isoformat())
            _recalculate_merit_contribution(session, m)
            from season_summaries import refresh
            refresh(session,m.season_id,user_id,reason)
            session.commit()
            return _merit_orm_to_dc(session, m, user_id)

    def list_master_bonuses(self, season_id: str, current_user_id: int, block_id: Optional[str] = None) -> list[MasterBonusDC]:
        import access
        if not access.allowed(current_user_id, "kkr.view"):
            raise Forbidden("Forbidden: only the chair, deputies, HR master and HR deputy can view master bonuses")
        with self._session() as session:
            season = session.get(SeasonORM, season_id)
            if season and season.state == "closed":
                saved = session.query(MasterBonusORM).filter(MasterBonusORM.season_id == season_id).all()
                if saved:
                    res = []
                    for b in saved:
                        if block_id and b.block_id != block_id:
                            continue
                        basis_items = []
                        try:
                            for item in json.loads(b.basis_json or "[]"):
                                u_data = item.get("user", {})
                                u_ref = UserRefDC(user_id=u_data.get("user_id"), display_name=u_data.get("display_name", ""), avatar_url=_snapshot_avatar(u_data.get("user_id")))
                                basis_items.append(
                                    MasterBonusBasisItemDC(
                                        participant_id=item.get("participant_id"),
                                        user=u_ref,
                                        member_task_score=item.get("member_task_score", 0.0),
                                        included=item.get("included", False),
                                        exclusion=item.get("exclusion"),
                                    )
                                )
                        except Exception:
                            pass
                        recip_u = session.get(UserORM, b.recipient_user_id) if b.recipient_user_id else None
                        recip_ref = _user_to_ref_dc(recip_u) if recip_u else None
                        res.append(
                            MasterBonusDC(
                                bonus_id=b.bonus_id,
                                season_id=b.season_id,
                                block_id=b.block_id,
                                recipient_participant_id=b.recipient_participant_id,
                                recipient=recip_ref,
                                eligible_organizer_count=b.eligible_organizer_count,
                                amount=b.amount,
                                basis=basis_items,
                                calculation_version=b.calculation_version,
                                is_final=bool(b.is_final),
                            )
                        )
                    return res

            # The summary's prepared inputs: the same rows and reference policy, read once.
            bonuses = _calculate_master_bonuses_for_session(session, season_id, prepared=_SeasonBonusInputs(session, season_id))
            if block_id:
                bonuses = [b for b in bonuses if b.block_id == block_id]
            return bonuses

    def get_season_summary(self, season_id: str, current_user_id: int) -> SeasonSummaryDC:
        import access
        if not access.allowed(current_user_id, "summary.view"):
            raise Forbidden("Forbidden: only the chair, deputies, HR master and HR deputy can view season summary")
        with self._session() as session:
            season = session.get(SeasonORM, season_id)
            if not season:
                raise NotFound("Season not found")
            if season.state == "closed":
                sum_orm = session.query(SeasonSummaryORM).filter(SeasonSummaryORM.season_id == season_id).first()
                if sum_orm and sum_orm.rows_json:
                    rows_raw = json.loads(sum_orm.rows_json)
                    from directory import avatar_urls
                    identifiers={row.get("user",{}).get("user_id") for row in rows_raw if row.get("user",{}).get("user_id") is not None}
                    users={}
                    identifiers=list(identifiers)
                    for start in range(0,len(identifiers),500):
                        users.update((user.user_id,user) for user in session.query(UserORM).filter(UserORM.user_id.in_(identifiers[start:start+500])))
                    avatars=avatar_urls(session,users.values())
                    def snapshot_avatar(identity):
                        user=users.get(identity)
                        if user is None and identity is not None and not isinstance(identity,int):user=session.get(UserORM,identity)
                        return avatars.get(user.user_id) if user and user.account_state!="purged" else None
                    rows = []
                    for r in rows_raw:
                        u_data = r.get("user", {})
                        u_ref = UserRefDC(user_id=u_data.get("user_id"), display_name=u_data.get("display_name", ""), avatar_url=snapshot_avatar(u_data.get("user_id")))
                        blocks_dc = [SummaryRowBlockDC(block_id=b["block_id"], name=b["name"]) for b in r.get("blocks", [])]
                        source_scores = [SummaryRowSourceScoreDC(source_kind=s["source_kind"], source_id=s["source_id"], title=s["title"], score=s["score"]) for s in r.get("source_scores", [])]
                        rows.append(
                            SummaryRowDC(
                                participant_id=r.get("participant_id"),
                                user=u_ref,
                                group_number=r.get("group_number"),
                                category=r.get("category", "activist"),
                                blocks=blocks_dc,
                                is_master=bool(r.get("is_master")),
                                is_archived=bool(r.get("is_archived")),
                                source_scores=source_scores,
                                total_score=r.get("total_score", 0.0),
                                evaluated_task_count=r.get("evaluated_task_count", 0),
                                rank=r.get("rank", 1),
                                previous_rank=r.get("previous_rank"),
                                decisions=r.get("decisions", []),
                                previous_decisions=r.get("previous_decisions", []),
                            )
                        )
                    caps = ["view_summary", "export_xlsx"]
                    if access.allowed(current_user_id, "summary.correct"):
                        caps.append("correct_summary")
                    if access.allowed(current_user_id, "summary.decide", state="closed"):
                        caps.append("edit_decisions")
                    from task_queues import mask_summary
                    return mask_summary(session,SeasonSummaryDC(
                        season_id=season_id,
                        state="approved",
                        version=sum_orm.version,
                        approved_at=sum_orm.approved_at,
                        rows=rows,
                        capabilities=caps,
                    ),current_user_id)
            from task_queues import mask_summary
            return mask_summary(session,_calculate_season_summary_for_session(session, season_id, current_user_id=current_user_id),current_user_id)

    def update_summary_decisions(
        self,
        season_id: str,
        target_user_id: int,
        decisions: list[str],
        expected_version: int,
        reason: Optional[str],
        user_id: int,
        expected_decisions: Optional[list[str]] = None,
    ) -> SeasonSummaryDC:
        from season_summaries import decisions as update
        return update(season_id,target_user_id,decisions,expected_version,reason,user_id,expected_decisions)

    def correct_season_summary(
        self,
        season_id: str,
        expected_version: int,
        reason: str,
        changes: list[dict],
        user_id: int,
    ) -> SeasonSummaryDC:
        from season_summaries import correct
        return correct(season_id,expected_version,reason,changes,user_id)

    def list_comments(self, task_id: str, current_user_id: int) -> list[CommentDC]:
        with self._session() as session:
            t = session.get(TaskORM, task_id)
            if not t:
                raise NotFound("Task not found")
            if not (self.can_read_task(current_user_id,t,session)):
                raise NotFound("Task not found")
            rows = session.query(CommentORM).filter(CommentORM.task_id == task_id, CommentORM.deleted_at.is_(None)).order_by(CommentORM.created_at.asc()).all()
            return [_comment_orm_to_dc(session, c, current_user_id) for c in rows]

    def create_comment(self, task_id: str, content: dict, author_user_id: int, file_ids: Optional[list[str]] = None) -> CommentDC:
        with self._session() as session:
            from tracker import visible_task
            t = visible_task(session, task_id, author_user_id, write=True)

            body = content.get("body", "") if isinstance(content, dict) else str(content)
            file_ids = [] if file_ids is None else file_ids
            from file_access import check_comment_attachments
            check_comment_attachments(session,file_ids,task_id,author_user_id)
            if not body.strip() and not file_ids:
                raise InvalidInput("Comment body cannot be empty")

            c = CommentORM(
                comment_id=f"comment-{uuid.uuid4()}",
                task_id=task_id,
                author_user_id=author_user_id,
                content_json=json.dumps({"format": "markdown", "body": body}),
                files_json=json.dumps(file_ids),
                history_json="[]",
                created_at=datetime.now(timezone.utc).isoformat(),
            )
            session.add(c)
            from notifications import comment_added
            comment_added(session,c,t,author_user_id)
            session.commit()
            return _comment_orm_to_dc(session, c, author_user_id)

    def patch_comment(self, comment_id: str, content: dict, user_id: int, expected_revision: int,
                      file_ids: Optional[list[str]] = None, mentioned_user_ids: tuple[int, ...] = ()) -> CommentDC:
        with self._session() as session:
            c = session.get(CommentORM, comment_id)
            if not c:
                raise NotFound("Comment not found")
            task=session.get(TaskORM,c.task_id)
            if not task or not self.can_read_task(user_id,task,session):raise NotFound("Comment not found")  # like its GET (GL-24)
            if c.deleted_at:raise NotFound("Comment was deleted","comment_deleted")
            # Comments are not accounting inputs: control epics accept them like creation does;
            # their mention restrictions stay in tracker_collaboration._sync.
            from tracker import can_edit_comment
            if not can_edit_comment(session,c,user_id):
                raise Forbidden("Forbidden: cannot edit this comment")
            if c.revision != expected_revision:
                raise revision_conflict()

            body = content.get("body", "") if isinstance(content, dict) else str(content)
            previous_files = json.loads(c.files_json or '[]')
            selected_files = previous_files if file_ids is None else file_ids
            if file_ids is not None:
                from file_access import check_comment_attachments
                check_comment_attachments(session,selected_files,c.task_id,user_id,existing=previous_files)
            if not body.strip() and not selected_files:
                raise InvalidInput("Comment body cannot be empty")

            now_str = datetime.now(timezone.utc).isoformat()
            hist = []
            try:
                hist = json.loads(c.history_json or "[]")
            except Exception:
                pass
            prev_content = {}
            try:
                prev_content = json.loads(c.content_json or "{}")
            except Exception:
                pass
            hist.append({"content": prev_content, "edited_at": now_str,
                "attachments": __import__('tracker')._file_refs(session,previous_files)})

            from task_comments import reconcile_mentions
            reconcile_mentions(session, c, user_id, now_str, body, mentioned_user_ids)
            session.info["tracker_actor"]=user_id
            c.revision += 1
            c.content_json = json.dumps({"format": "markdown", "body": body})
            c.files_json = json.dumps(selected_files)
            c.history_json = json.dumps(hist)
            c.updated_at = now_str
            session.commit()
            return _comment_orm_to_dc(session, c, user_id)

    def create_upload_intent(
        self,
        owner_kind: str,
        owner_id: Optional[str],
        purpose: str,
        name: str,
        mime_type: str,
        size_bytes: int,
        user_id: int,
    ) -> FileRecordDC:
        with self._session() as session:
            from file_access import validate_metadata, permitted, owner_exists, owner_readable
            mime_type = validate_metadata(owner_kind,purpose,name,mime_type,size_bytes)
            # An owner the user cannot read is the same 404 as a missing one (GL-24).
            if not owner_exists(session, owner_kind, owner_id) or not owner_readable(session, owner_kind, owner_id, user_id):
                raise NotFound(f"{owner_kind.capitalize()} not found")
            if owner_kind=="avatar":
                if owner_id is not None and owner_id!=str(user_id):raise Forbidden("Forbidden: avatar owner mismatch")
                owner_id=str(user_id)
            fid = f"file-{uuid.uuid4()}"
            now = datetime.now(timezone.utc)
            expires = (now + timedelta(minutes=15)).isoformat()
            fr = FileRecordORM(
                file_id=fid,
                owner_kind=owner_kind,
                owner_id=owner_id if owner_kind=="task" else owner_id or str(user_id),
                purpose=purpose,
                name=name,
                mime_type=mime_type,
                size_bytes=size_bytes,
                uploaded_by_user_id=user_id,
                state="pending",
                created_at=now.isoformat(),
                expires_at=expires,
            )
            if not permitted(session,fr,user_id,True):raise Forbidden("Forbidden: invalid file owner context")
            session.add(fr)
            session.commit()
            return _file_orm_to_dc(fr)

    def complete_file_upload(self, file_id: str, user_id: int) -> FileRecordDC:
        from file_access import complete
        complete(file_id,user_id)
        with self._session() as session:
            return _file_orm_to_dc(session.get(FileRecordORM,file_id))

    def get_file_download(self,file_id: str,user_id: int):
        from file_access import download
        data=download(file_id,user_id)
        with self._session() as session:
            result=_file_orm_to_dc(session.get(FileRecordORM,file_id))
            result.download_url=data["download_url"]
            result.expires_at=data["expires_at"]
            return result

    def get_audit_logs(self, target_kind: str, target_id: str) -> list[dict]:
        with self._session() as session:
            rows = (
                session.query(AuditLogORM)
                .filter(AuditLogORM.target_kind == target_kind, AuditLogORM.target_id == target_id)
                .order_by(AuditLogORM.created_at.asc())
                .all()
            )
            return [
                {
                    "id": r.id,
                    "target_kind": r.target_kind,
                    "target_id": r.target_id,
                    "changed_by_user_id": r.changed_by_user_id,
                    "reason": r.reason,
                    "old_values": json.loads(r.old_values_json or "{}"),
                    "new_values": json.loads(r.new_values_json or "{}"),
                    "created_at": r.created_at,
                }
                for r in rows
            ]


def _season_orm_to_dc(orm: SeasonORM) -> SeasonDC:
    caps = []
    if orm.state == "planned":
        caps = ["open_season", "edit_season"]
    elif orm.state == "open":
        caps = ["edit_season", "begin_summary"]
    elif orm.state == "summarizing":
        caps = ["close_season"]
    return SeasonDC(
        season_id=orm.season_id,
        title=orm.title,
        sequence_number=orm.sequence_number,
        previous_season_id=orm.previous_season_id,
        type=orm.type,
        starts_at=orm.starts_at,
        ends_at=orm.ends_at,
        state=orm.state,
        is_current=bool(orm.is_current),
        revision=orm.revision,
        capabilities=caps,
    )


def _report_series_orm_to_dc(orm: ReportSeriesORM) -> ReportSeriesDC:
    return ReportSeriesDC(
        series_id=orm.series_id,
        owner_kind=orm.owner_kind,
        title=orm.title,
        parent_series_id=orm.parent_series_id,
    )


def _meeting_orm_to_dc(orm: MeetingORM) -> MeetingDC:
    return MeetingDC(
        meeting_id=orm.meeting_id,
        owner_kind=orm.owner_kind,
        owner_id=orm.owner_id,
        title=orm.title,
        starts_at=orm.starts_at,
        join_url=orm.join_url,
        revision=orm.revision,
        capabilities=["edit_meeting", "delete_meeting"],
    )


def _load_leaders(session: Session, scope_kind: str, scope_id: str, role: str) -> list[LeaderDC]:
    return cached(session, "database.leaders", (scope_kind, scope_id, role),
                  lambda: _load_leaders_uncached(session, scope_kind, scope_id, role))


def scalar_rows(session: Session, model, columns, *criteria):
    """Scalar column tuples of a whole table in rowid order, read as ONE result row.

    SQLite's driver releases and re-acquires the GIL for every fetched row, so
    concurrent requests reading many rows wait on each other. json_group_array
    builds the rows inside SQLite (TEXT->str, INTEGER->int, REAL->float,
    NULL->None, exactly as a row fetch). A value JSON cannot hold (BLOB) falls
    back to the ordinary row query; the select itself never writes.
    """
    from sqlalchemy import func, literal_column, select
    from sqlalchemy.exc import DBAPIError
    rowid = literal_column(model.__tablename__ + ".rowid")
    statement = select(func.json_group_array(func.json_array(rowid, *columns))).select_from(model.__table__)
    if criteria:
        statement = statement.where(*criteria)
    try:
        raw = session.execute(statement).scalar_one()
    except DBAPIError:
        query = session.query(rowid, *columns)
        rows = [tuple(row) for row in (query.filter(*criteria) if criteria else query)]
    else:
        rows = [tuple(row) for row in json.loads(raw)]
    rows.sort(key=lambda row: row[0])
    return [row[1:] for row in rows]


from collections import namedtuple as _namedtuple
_RoleFact = _namedtuple("_RoleFact", "role_assignment_id user_id revision")


def _role_rows(session: Session):
    """Every stored RoleAssignment of a clean read UOW, once, in rowid order; else None.

    Grouped by (scope, role) and by principal. The single-scope queries below scan
    the same table order, so leader and deputy order is unchanged.
    """
    from types import MappingProxyType
    from read_context import snapshot
    def load():
        by_scope, by_principal, by_id = {}, {}, {}
        for rid, user_id, kind, scope_id, role, principal, revision in scalar_rows(session, RoleAssignmentORM, (
            RoleAssignmentORM.role_assignment_id, RoleAssignmentORM.user_id, RoleAssignmentORM.scope_kind,
            RoleAssignmentORM.scope_id, RoleAssignmentORM.role, RoleAssignmentORM.principal_assignment_id,
            RoleAssignmentORM.revision,
        )):
            fact = _RoleFact(rid, user_id, revision)
            by_scope.setdefault((kind, scope_id, role), []).append(fact)
            if principal is not None:
                by_principal.setdefault(principal, []).append(fact)
            by_id[rid] = (kind, scope_id, user_id)
        return (MappingProxyType({key: tuple(rows) for key, rows in by_scope.items()}),
                MappingProxyType({key: tuple(rows) for key, rows in by_principal.items()}),
                MappingProxyType(by_id))
    return snapshot("database.role_rows", load, session)


def role_assignment_scope(session: Session, role_assignment_id):
    """(scope_kind, scope_id, user_id) of a stored assignment, or None."""
    grouped = _role_rows(session) if isinstance(role_assignment_id, str) else None
    if grouped is not None:
        return grouped[2].get(role_assignment_id)
    a = session.get(RoleAssignmentORM, role_assignment_id)
    return (a.scope_kind, a.scope_id, a.user_id) if a else None


def _load_leaders_uncached(session: Session, scope_kind: str, scope_id: str, role: str) -> list[LeaderDC]:
    grouped = _role_rows(session) if all(isinstance(v, str) for v in (scope_kind, scope_id, role)) else None
    if grouped is not None:
        rows = grouped[0].get((scope_kind, scope_id, role), ())
    else:
        rows = session.query(RoleAssignmentORM).filter(
            RoleAssignmentORM.scope_kind == scope_kind,
            RoleAssignmentORM.scope_id == scope_id,
            RoleAssignmentORM.role == role,
        ).all()
    leaders = []
    for r in rows:
        if grouped is not None:
            dep_rows = grouped[1].get(r.role_assignment_id, ())
        else:
            dep_rows = session.query(RoleAssignmentORM).filter(
                RoleAssignmentORM.principal_assignment_id == r.role_assignment_id
            ).all()
        dep_uids = [d.user_id for d in dep_rows]
        _note_user(r.user_id)
        u = session.get(UserORM, r.user_id)
        user_ref = _user_to_ref_dc(u) or UserRefDC(user_id=None,display_name="Обезличенный участник",avatar_url=None)
        leaders.append(
            LeaderDC(
                role_assignment_id=r.role_assignment_id,
                user=user_ref,
                deputy_user_ids=dep_uids,
                revision=r.revision,
                capabilities=["manage_deputies"],
            )
        )
    return leaders


def _event_orm_to_dc(session: Session, orm: EventORM) -> EventDC:
    leaders = _load_leaders(session, "event", orm.event_id, "event_leader")
    return EventDC(
        event_id=orm.event_id,
        season_id=orm.season_id,
        title=orm.title,
        description=RichTextDC(format="markdown", body=orm.description or ""),
        leaders=leaders,
        report_series_id=orm.report_series_id,
        starts_at=orm.starts_at,
        ends_at=orm.ends_at,
        revision=orm.revision,
        capabilities=["create_subevent", "edit_event", "manage_leaders", "manage_deputies"],
    )


def _subevent_organizer_ids(orm: SubeventORM) -> list[int]:
    try:
        ids = json.loads(orm.organizer_user_ids_json or "[]")
    except (TypeError, ValueError):
        return []
    return ids if isinstance(ids, list) else []


def _subevent_orm_to_dc(session: Session, orm: SubeventORM) -> SubeventDC:
    leaders = _load_leaders(session, "subevent", orm.subevent_id, "subevent_leader")
    leader_ids = {leader.user.user_id for leader in leaders}
    org_ids = [uid for uid in _subevent_organizer_ids(orm) if uid not in leader_ids]
    return SubeventDC(
        subevent_id=orm.subevent_id,
        event_id=orm.event_id,
        title=orm.title,
        description=RichTextDC(format="markdown", body=orm.description or ""),
        leaders=leaders,
        organizer_user_ids=org_ids,
        report_series_id=orm.report_series_id,
        revision=orm.revision,
        capabilities=["edit_subevent", "manage_leaders", "manage_organizers", "create_task"],
    )



db = Database()

from migrations_v13 import migrate_core
migrate_core()

from material_seed import seed_materials
seed_materials()
from material_updates import migrate_kmb
migrate_kmb()


from directory_seed import migrate_avatars
migrate_avatars()

from integrity_migration import ensure_integrity
ensure_integrity()

from migrations_v13 import preserve_closed_summaries
preserve_closed_summaries()

from observed_participation_seed import seed_observed_participation
seed_observed_participation()


# Additive tracker metadata migration is separate from immutable accounting history.
from tracker import seed_existing as seed_task_tracker, install_activity_hooks
seed_task_tracker()
install_activity_hooks()

from queue_ownership import install_hooks as install_queue_ownership_hooks, reconcile_existing as reconcile_queue_ownership
install_queue_ownership_hooks()
reconcile_queue_ownership()

from kkr_control_hooks import install_hooks as install_kkr_control_hooks
install_kkr_control_hooks()
