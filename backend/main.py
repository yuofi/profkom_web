from __future__ import annotations
import json

import os
import access
import bot_link
import browser_sessions as browser
import membership
import vk_auth  # noqa: F401  (fails at startup without VK_CLIENT_ID in production)
import contact_rules
from registration_fields import PatronymicChoice
from api_contract import Page, cursor_page, install_errors, legacy
from errors import InvalidInput, NotFound
from validation import Command
from datetime import datetime, timezone
from typing import List, Optional, Union, Literal

from fastapi import FastAPI, HTTPException, Depends, APIRouter, Request, Response, Cookie, Query, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, EmailStr, Field, field_validator, ConfigDict, model_serializer

from models import ContactInfo, User, PgasEntry, Season, Event, Subevent, Meeting, Report, ReportVersion
from database import db, generate_summary_xlsx
import database as database_module


import logging
from auth import (
    hash_password,
    verify_password,
    create_token_pair,
    refresh_tokens,
    revoke_refresh_token,
    revoke_all_user_tokens,
    get_current_user,          # replaces old get_current_user
    require_superuser,         # replaces old require_superuser
    require_pgas_admin,        # права на раздел ПГАС
    REFRESH_TTL_DAYS,
    guard_working_access,
    precheck_access_token,
    get_file_reader,
    unit_of_work,
)
from utils.s3_service import generate_presigned_url


app = FastAPI(
    title="Profcom backend",
    )

install_errors(app)

browser.validate_origin_config()
FRONTEND_URL = browser.browser_origin()
router = APIRouter(prefix="/api", dependencies=[Depends(precheck_access_token), Depends(unit_of_work), Depends(guard_working_access)])
origins = [
    FRONTEND_URL,
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=[] if os.getenv("APP_ENV") == "production" else origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)
# ═══════════════════════════════════════════════════════════
#  SCHEMAS
# ═══════════════════════════════════════════════════════════

class ContactInfoIn(BaseModel):
    email: EmailStr
    surname: str = ""
    name: str = ""
    patronymic: str = ""
    kkr_name: str = ""
    group_number: str = ""
    location: str = ""
    blocks: str = ""
    phone: str = ""
    vk: str = ""
    tg: str = ""
    budget: bool = False
    in_profcom: bool = False
    participation_periods: list[dict] = []
    photo_url: Optional[str] = None




class RegisterIn(PatronymicChoice):
    """Complete details, including a patronymic or an explicit absence decision."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    phone: str = Field(..., min_length=1, max_length=40)
    vk: str = Field(..., min_length=1, max_length=300)
    gender: contact_rules.GenderChoice
    funding: contact_rules.Funding
    residence: str = Field(..., min_length=1, max_length=500)
    email: EmailStr
    surname: str = Field(..., min_length=1, max_length=100)
    name: str = Field(..., min_length=1, max_length=100)
    password: str = Field(..., min_length=1, max_length=4096)
    group_number: int = Field(..., ge=100, le=700)
    tg: str = Field(
        ...,
        min_length=1,
        max_length=200,
    )

    @field_validator("tg", "vk", mode="before")
    @classmethod
    def normalize_contact(cls, value, info):
        return contact_rules.telegram(value) if info.field_name == "tg" else contact_rules.vk(value)

    @field_validator("password")
    @classmethod
    def validate_password(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("Password cannot be empty")
        if len(v) > 4096:
            raise ValueError("Password too long")
        return v


class UserOut(BaseModel):
    user_id: int
    kkr_name: str
    kkr_score: Optional[int] = None
    group_number: Optional[int]
    blocks: str

    @field_validator("group_number", mode="before")
    @classmethod
    def stored_group(cls, value):
        """An old stored group that is not a number is shown as none, not a 500 (A-ROL-17)."""
        return int(value) if str(value).strip().isdigit() else None
    photo_url: Optional[str] = None
    banned: bool
    super_user: bool
    admin: bool
    pgas_admin: bool = False


class ProfileOut(UserOut):
    email: EmailStr
    tg: str


class ContactSummary(BaseModel):
    """Fields shared by directory cards, the team tree and participant pickers."""

    user_id: int
    surname: str
    name: str
    patronymic: str
    group_number: str
    blocks: str
    in_profcom: bool
    photo_url: Optional[str] = None


class ContactInfoOut(ContactInfoIn):
    user_id: int
    photo_url: Optional[str] = None


class MeOut(ContactInfoOut):
    gender: contact_rules.Gender
    kkr_name: str
    kkr_score: Optional[int] = None
    banned: bool
    super_user: bool
    admin: bool
    pgas_admin: bool = False
    has_password: bool = True

    @field_validator("email", mode="wrap")
    @classmethod
    def _service_address(cls, value, handler):
        # The service account's reserved .invalid address is no mailbox, yet its own (service_account.py).
        import service_account
        return value if value == service_account.EMAIL else handler(value)


class PgasEntryIn(BaseModel):
    title: str = Field(..., min_length=1)
    year: int = Field(..., ge=1900, le=2200)
    file_url: str = Field(..., min_length=1)
    file_name: str = ""
    file_type: str = ""
    half_year: Optional[Literal[1, 2]] = None


class PgasEntryOut(BaseModel):
    entry_id: int
    title: str
    year: int
    file_url: str
    file_name: str = ""
    file_type: str = ""
    created_at: str = ""
    uploaded_by: Optional[int] = None
    half_year: Optional[Literal[1, 2]] = None
    revision: int = 1


class PgasPeriodIn(Command):
    expected_revision: int = Field(..., ge=1)
    half_year: Literal[1, 2]


from block_lifecycle import CreateBlock as BlockIn


from membership import BlockPatch as BlockUpdate


class BlockOut(BaseModel):
    archived_at: Optional[str] = None
    deletion_request: Optional[dict] = None
    block_id: str
    name: str
    is_hr: bool
    description: dict
    master: Optional[dict] = None
    hr: Optional[UserRefOut] = None
    members: list[dict]
    guide_material_id: Optional[str] = None
    community_url: Optional[str] = None
    avatar_url: Optional[str] = None
    revision: int
    capabilities: list[str]


class TokenPair(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"


class RefreshRequest(BaseModel):
    refresh_token: Optional[str] = None


class LoginIn(BaseModel):
    email: EmailStr
    password: str

    @field_validator("email", mode="wrap")
    @classmethod
    def _service_login(cls, value, handler):
        # Exactly ROOT_LOGIN of the service account in place of an address (service_account.py).
        import service_account
        return value if service_account.login_matches(value) else handler(value)


class ChangePasswordIn(BaseModel):
    old_password: Optional[str] = None
    new_password: str

    @field_validator("new_password")
    @classmethod
    def validate_new_password(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("Password cannot be empty")
        if len(v) > 4096:
            raise ValueError("Password too long")
        return v


class VKLoginIn(BaseModel):
    access_token: str
    id_token: Optional[str] = None


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    participation_periods: Optional[list[__import__("directory").Period]] = None
    surname: Optional[str] = None
    name: Optional[str] = None
    patronymic: Optional[str] = None
    kkr_name: Optional[str] = None
    group_number: Optional[str] = None
    location: Optional[str] = None
    phone: Optional[str] = None
    vk: Optional[str] = None
    tg: Optional[str] = None
    email: Optional[EmailStr] = None
    budget: Optional[bool] = None
    gender: contact_rules.GenderChoice | None = None

    @field_validator("gender")
    @classmethod
    def require_gender_if_present(cls, value):
        if value is None:
            raise ValueError("Укажите пол")
        return value

    @field_validator("email", mode="wrap")
    @classmethod
    def _service_address(cls, value, handler):
        # The editor sends back the address MeOut showed; update_profile keeps this one to the service account.
        import service_account
        return value if value == service_account.EMAIL else handler(value)

    @field_validator("tg", "vk", mode="before")
    @classmethod
    def normalize_contact(cls, value, info):
        return contact_rules.telegram(value) if info.field_name == "tg" else contact_rules.vk(value)

    @field_validator("group_number")
    @classmethod
    def validate_group_number(cls, v: Optional[str]) -> Optional[str]:
        return contact_rules.group_number(v)

    @field_validator("surname", "name")
    @classmethod
    def require_name_part(cls, value: Optional[str]) -> Optional[str]:
        # Omitted keeps the saved value; a sent surname or name is never blank (PE-03).
        if value is None:
            return value
        value = value.strip()
        if not value:
            raise ValueError("Surname and name cannot be empty")
        return value


class ContactFilter(BaseModel):
    q: Optional[str] = Field(None, max_length=320)
    group_number: Optional[str] = None
    blocks: Optional[str] = None
    in_profcom: Optional[bool] = None
    budget: Optional[bool] = None
    gender: contact_rules.Gender | None = None


class PresignedUrlRequest(BaseModel):
    folder: str
    content_type: str  # например, 'image/jpeg'
    file_name: Optional[str] = None


class UrlsResponse(BaseModel):
    upload_url: str
    public_url: str


class UserRefOut(BaseModel):
    user_id: Optional[int] = None
    display_name: str
    avatar_url: Optional[str] = None


class RoleAssignmentOut(BaseModel):
    role_assignment_id: str
    user_id: int
    role: str
    scope_kind: str
    scope_id: Optional[str] = None
    principal_assignment_id: Optional[str] = None
    revision: int = 1
    capabilities: list[str] = []


class LeadershipOut(BaseModel):
    chair: Optional[UserRefOut] = None
    deputies: list[UserRefOut] = []
    revision: int = 1
    capabilities: list[str] = []


class LeadershipTransferIn(BaseModel):
    new_chair_user_id: int
    expected_revision: int


class LeadershipDeputiesIn(BaseModel):
    user_ids: Optional[list[int]] = None
    deputy_user_ids: Optional[list[int]] = None
    expected_revision: int


class SessionBotLinkOut(BaseModel):
    """The account's VK link through the bot, from the users row (BOT_API.md, stage 2)."""
    state: Literal["none", "ok", "messages_denied", "token_missing", "token_invalid"]
    required: bool
    blocked: bool
    deadline: Optional[str] = None


class SessionOut(BaseModel):
    user_id: int
    account_state: str
    registration_status: str
    access_revision: str = ""
    session_context: Optional[str] = None
    capabilities: list[str] = []
    permissions: list[str] = []
    assignments: list[RoleAssignmentOut] = []
    leadership: Optional[dict] = None
    super_user: bool = False
    admin: bool = False
    pgas_admin: bool = False
    # A temporary password is in use: nothing works until it is changed (АВ-52)
    password_change_required: bool = False
    # None while the bot integration is off
    bot_link: Optional[SessionBotLinkOut] = None
    # The service (root) account (SERVICE_ACCOUNT.md): never offered as a person; its refusals are explained
    service_account: bool = False
    site_tour_pending: bool = False


# ─────────────────────────────────────────────────────────────
#  BE-02 SCHEMAS
# ─────────────────────────────────────────────────────────────

class LeaderOut(BaseModel):
    role_assignment_id: str
    user: UserRefOut
    deputy_user_ids: list[int] = []
    revision: int = 1
    capabilities: list[str] = []


class RichTextSchema(BaseModel):
    format: Literal["markdown"] = "markdown"
    body: str = ""


class SeasonIn(Command):
    title: str
    type: Literal["winter_spring","summer_autumn","autumn_winter"]
    starts_at: str
    ends_at: str


class SeasonPatchIn(Command):
    expected_revision: int
    title: Optional[str] = None
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    reason: str


class SeasonRevisionIn(Command):
    expected_revision: int


class SeasonOut(BaseModel):
    season_id: str
    title: str
    sequence_number: int
    previous_season_id: Optional[str] = None
    type: str
    starts_at: str
    ends_at: str
    state: str
    is_current: bool
    revision: int
    capabilities: list[str] = []


class ReportSeriesOut(BaseModel):
    series_id: str
    owner_kind: str
    title: str
    parent_series_id: Optional[str] = None


class SeriesInstanceOut(BaseModel):
    title: str
    season_id: str
    season_title: Optional[str] = None


class ContinuableSeriesOut(ReportSeriesOut):
    latest: Optional[SeriesInstanceOut] = None


class EventCreateIn(Command):
    season_id: str
    title: str
    description: Union[RichTextSchema, str] = ""
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    report_series_id: Optional[str] = None
    all_day: bool = False


class EventPatchIn(Command):
    all_day: Optional[bool] = None
    expected_revision: int
    title: Optional[str] = None
    description: Optional[Union[RichTextSchema, str]] = None
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None


class EventCopyIn(Command):
    season_id: str
    title: str
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None


class EventOut(BaseModel):
    all_day: bool = False
    is_closed: bool = False
    closed_at: Optional[str] = None
    event_id: str
    season_id: str
    title: str
    description: RichTextSchema
    leaders: list[LeaderOut] = []
    report_series_id: str
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    revision: int = 1
    capabilities: list[str] = []


class SubeventCreateIn(Command):
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    all_day: bool = False
    announcement: Union[RichTextSchema, str] = ""
    title: str
    description: Union[RichTextSchema, str] = ""
    report_series_id: Optional[str] = None
    queue_name: Optional[str] = Field(default=None,min_length=1,max_length=200)
    queue_key: Optional[str] = Field(default=None,pattern=r"^[A-Z][A-Z0-9]{0,31}$")
    responsible_user_id: Optional[int] = Field(default=None,ge=1)


class SubeventPatchIn(Command):
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    all_day: Optional[bool] = None
    announcement: Optional[Union[RichTextSchema, str]] = None
    expected_revision: int
    title: Optional[str] = None
    description: Optional[Union[RichTextSchema, str]] = None


class SubeventOut(BaseModel):
    event_title: str = ""
    event_closed: bool = False
    starts_at: Optional[str] = None
    ends_at: Optional[str] = None
    all_day: bool = False
    announcement: RichTextSchema = RichTextSchema(format="markdown", body="")
    hr: Optional[UserRefOut] = None
    organizers: list[UserRefOut] = []
    outside_parent_dates: bool = False
    working_access: bool = False
    subevent_id: str
    event_id: str
    title: str
    description: RichTextSchema
    leaders: list[LeaderOut] = []
    organizer_user_ids: list[int] = []
    report_series_id: Optional[str] = None
    revision: int = 1
    capabilities: list[str] = []


class EventCopyOut(BaseModel):
    event: EventOut
    subevents: list[SubeventOut] = []


class UserIdsIn(Command):
    user_ids: list[int]
    expected_revision: int


class BlockLeaderIn(Command):
    user_id: int
    expected_revision: int


class MeetingIn(Command):
    expected_revision: Optional[int] = Field(default=None, ge=1, strict=True)
    expected_meeting_id: Optional[str] = Field(default=None, min_length=1)
    title: str
    starts_at: str
    join_url: str


class MeetingDeleteIn(Command):
    expected_revision: int = Field(ge=1, strict=True)
    expected_meeting_id: str = Field(min_length=1)


class MeetingOut(BaseModel):
    meeting_id: str
    owner_kind: str
    owner_id: str
    title: str
    starts_at: str
    join_url: str
    revision: int = 1
    capabilities: list[str] = []


class SeasonCorrectionIn(Command):
    object_kind: Literal["event", "block_task", "merit"]
    object_id: str
    expected_revision: int
    target_season_id: str
    reason: str


class SeasonCorrectionOut(BaseModel):
    object_kind: str
    object_id: str
    source_season_id: str
    target_season_id: str
    revision: int


# ─────────────────────────────────────────────────────────────
#  BE-03 SCHEMAS
# ─────────────────────────────────────────────────────────────

class CriteriaSchema(Command):
    """The KKR criteria in the order of database.KKR_CRITERIA_TABLE; each defaults to False."""
    unique: bool = False
    in_person: bool = False
    creative: bool = False
    external_communication: bool = False
    fixed_time: bool = False


class TaskAssigneeIn(Command):
    user_id: int
    hours: float = 0.0


class TaskQueueCreateIn(Command):
    name: str = Field(min_length=1,max_length=200)
    # A Latin capital first, then capitals or digits (owner 2026-11-08, В9).
    key: str = Field(min_length=1,max_length=32,pattern=r"^[A-Z][A-Z0-9]{0,31}$")
    scope: Optional[dict] = None
    owner_user_id: Optional[int] = None
    is_private: bool = False


class TaskQueuePatchIn(Command):
    expected_revision: int
    name: Optional[str] = Field(default=None,min_length=1,max_length=200)
    owner_user_id: Optional[int] = None
    is_private: Optional[bool] = None


class TaskQueueRequestIn(Command):
    message: str = Field(default="",max_length=2000)


class TaskQueueDecisionIn(Command):
    expected_revision: int


class TaskChecklistIn(Command):
    item_id: Optional[str] = Field(default=None,max_length=100)
    text: str = Field(min_length=1, max_length=1000)
    checked: bool = False


from task_chat import Intent as ChatAnnouncementIntent


TaskType = Literal["task", "backlog", "epic"]

class InitialTaskLinkIn(Command):
    source_task_id: str = Field(min_length=1, max_length=128)
    expected_revision: int = Field(ge=1)
    kind: Literal["related", "blocks", "blocked_by", "epic", "epic_member"]


class TaskCreateIn(Command):
    queue_id: Optional[str] = None
    parent_task_id: Optional[str] = None
    season_id: Optional[str] = None
    scope: Optional[dict] = None
    title: str
    description: Union[RichTextSchema, str] = ""
    deadline_at: Optional[str] = None
    deadline_all_day: bool = Field(default=False, strict=True)
    historical_entry: bool = Field(default=False, strict=True)
    criteria: CriteriaSchema = CriteriaSchema()
    assignees: list[TaskAssigneeIn] = []
    watcher_user_ids: list[int] = []
    file_ids: list[str] = []
    task_type: TaskType = "task"
    priority: Literal["low", "normal", "high", "urgent"] = "normal"
    starts_at: Optional[str] = None
    starts_all_day: bool = Field(default=False, strict=True)
    checklist: list[TaskChecklistIn] = Field(default_factory=list, max_length=200)
    chat_announcement: Optional[ChatAnnouncementIntent] = None
    initial_link: InitialTaskLinkIn | None = None
    # GL-07: a UUID; a repeat with the same key returns the first task, other data is 409.
    idempotency_key: Optional[str] = None

    @field_validator("idempotency_key")
    @classmethod
    def request_key(cls, value):
        from request_keys import canonical_key
        if value is not None and canonical_key(value) is None:
            raise ValueError("A UUID idempotency key is required")
        return None if value is None else canonical_key(value)


class TaskRosterIn(Command):
    expected_revision: int


class TaskMoveIn(TaskRosterIn):
    queue_id: str
    reason: str | None = None

    @field_validator("reason", mode="before")
    @classmethod
    def optional_reason(cls, value):
        # A blank optional field is missing. Only a change of season requires it.
        if isinstance(value, str):
            return value.strip() or None
        return value


class TaskMoveTargetOut(BaseModel):
    queue_id: str
    key: str
    name: str
    scope_title: str | None
    season_title: str | None
    requires_reason: bool


class TaskResultIn(Command):
    expected_revision: int
    text: Union[RichTextSchema,str] = ""
    links: list[str] = []
    file_ids: list[str] = []


class TaskPatchIn(Command):
    parent_task_id: Optional[str] = None
    expected_revision: int
    season_id: Optional[str] = None
    title: Optional[str] = None
    description: Optional[Union[RichTextSchema, str]] = None
    file_ids: Optional[list[str]] = None
    task_type: Optional[TaskType] = None
    priority: Optional[Literal["low", "normal", "high", "urgent"]] = None
    starts_at: Optional[str] = None
    starts_all_day: Optional[bool] = Field(default=None, strict=True)
    checklist: Optional[list[TaskChecklistIn]] = Field(default=None, max_length=200)


TaskRelationKind = Literal["related", "blocks", "blocked_by", "epic", "epic_member"]


class TaskLinkIn(Command):
    expected_revision: int
    target_task_id: str = Field(min_length=1,max_length=100)
    kind: TaskRelationKind


class TaskRelationChangeIn(Command):
    expected_revision: int
    target_task_id: str = Field(min_length=1, max_length=100)
    relation: Literal["link", "parent", "child"]
    link_id: Optional[str] = Field(default=None, min_length=1, max_length=100)
    kind: Union[TaskRelationKind, Literal["parent"], None]


class TaskFavoriteIn(Command):
    favorite: bool


class TaskChecklistToggleIn(Command):
    expected_revision: int
    checked: bool = Field(strict=True)


class FileRefOut(BaseModel):
    file_id: str
    name: str
    mime_type: str
    size_bytes: int


class SubmissionOut(BaseModel):
    submission_id: str
    submitted_at: str
    text: RichTextSchema
    links: list[str] = []
    files: list[FileRefOut] = []


class AssignmentPublicOut(BaseModel):
    assignment_id: str
    assignee: UserRefOut
    status: str
    submissions: list[SubmissionOut] = []
    revision: int = 1
    assignee_unavailable_reason: Optional[str] = None
    review_note: Optional[str] = None
    capabilities: list[str] = []


class TaskSubmissionOut(SubmissionOut):
    submitted_by: Optional[UserRefOut] = None


class TaskEvaluationIn(Command):
    assignment_id: str
    evaluation: float


class TaskStatusIn(Command):
    expected_revision: int
    season_id: Optional[str] = None
    status: Literal["open", "in_progress", "completed", "closed", "assigned", "help_required", "submitted", "accepted", "needs_revision", "not_completed", "cancelled"]
    text: Union[RichTextSchema, str] = ""
    message: Optional[Union[RichTextSchema, str]] = None
    links: list[str] = []
    file_ids: list[str] = []
    evaluation: Optional[float] = None
    evaluations: list[TaskEvaluationIn] = []
    review_note: Optional[str] = None
    reason: Optional[str] = None


class TaskStartDateIn(Command):
    expected_revision: int
    starts_at: Optional[str]
    starts_all_day: bool = Field(strict=True)
    reason: str


class TaskHistoryChangeOut(BaseModel):
    before_users: Optional[list[UserRefOut]] = None
    after_users: Optional[list[UserRefOut]] = None
    field: str
    label: Optional[str] = None
    before: Union[str,list[str],None] = None
    after: Union[str,list[str],None] = None


    @model_serializer(mode="wrap")
    def public_change(self,handler):
        result=handler(self)
        for key in ("before_users","after_users"):
            if result.get(key) is None:result.pop(key,None)
        return result


class TaskHistoryOut(BaseModel):
    event_id: str
    kind: str
    created_at: str
    actor: Optional[UserRefOut] = None
    description: str
    from_status: Optional[str] = None
    to_status: Optional[str] = None
    changes: list[TaskHistoryChangeOut] = []


class TaskPublicOut(BaseModel):
    chat_announcement: Optional[dict] = None
    task_id: str
    season_id: Optional[str]
    scope: dict
    title: str
    description: RichTextSchema
    deadline_at: Optional[str]
    assignments: list[AssignmentPublicOut] = []
    assignees: list[UserRefOut] = []
    watchers: list[UserRefOut] = []
    queue: Optional[dict] = None
    parent_task: Optional[dict] = None
    parent_task_id: Optional[str] = None
    parent_task_unavailable: bool = False
    task_key: str = ""
    status: str = "open"
    closed_at: Optional[str] = None
    created_by: Optional[UserRefOut] = None
    created_at: str = ""
    updated_at: Optional[str] = None
    scope_title: str = ""
    scope_avatar_url: Optional[str] = None
    task_type: TaskType = "task"
    priority: str = "normal"
    starts_at: Optional[str] = None
    starts_all_day: bool = False
    deadline_all_day: bool = False
    is_favorite: bool = False
    checklist: list[dict] = []
    links: list[dict] = []
    children: list[dict] = []
    attachments: list[FileRefOut] = []
    submissions: list[TaskSubmissionOut] = []
    legacy_status_conflict: bool = False
    legacy_mixed_statuses: bool = False
    revision: int = 1
    capabilities: list[str] = []
    allowed_statuses: list[str] = []


class UnresolvedAssignmentOut(BaseModel):
    assignment: AssignmentPublicOut
    task_id: str
    task_title: str
    season_id: Optional[str]
    scope: dict
    deadline_at: Optional[str]
    scope_title: str = ""
    scope_avatar_url: Optional[str] = None
    # The public task status: its accounting dialog opens only once the task is closed.
    task_status: Optional[str] = None


class StartAssignmentIn(Command):
    expected_revision: int


class RequestHelpIn(Command):
    expected_revision: int
    message: Optional[Union[RichTextSchema, str]] = None


class ResumeAssignmentIn(Command):
    expected_revision: int


class SubmitAssignmentIn(Command):
    expected_revision: int
    text: Union[RichTextSchema, str] = ""
    links: list[str] = []
    file_ids: list[str] = []


class AcceptAssignmentIn(Command):
    expected_revision: int
    evaluation: float
    review_note: Optional[str] = None


class RequestRevisionIn(Command):
    expected_revision: int
    review_note: str


class NotCompleteAssignmentIn(Command):
    expected_revision: int
    evaluation: float
    reason: str


class CancelAssignmentIn(Command):
    expected_revision: int
    reason: str


class ReassignAssignmentIn(Command):
    expected_revision: int
    new_assignee_user_id: int
    hours: float
    previous_outcome: str
    evaluation: Optional[float] = None
    reason: str


class ReassignAssignmentOut(BaseModel):
    previous_assignment: AssignmentPublicOut
    assignment: AssignmentPublicOut


from profile_features import TemplateSelection


class SummaryTaskInputsPatchIn(Command):
    expected_revision: int
    reason: str
    assigned_at: Optional[str] = None
    deadline_at: Optional[str] = None
    deadline_all_day: Optional[bool] = Field(default=None, strict=True)
    criteria: Optional[CriteriaSchema] = None


class TaskInputsPatchIn(SummaryTaskInputsPatchIn):
    expected_public_revision: Optional[int] = Field(default=None, ge=1)
    starts_at: Optional[str] = None
    starts_all_day: Optional[bool] = Field(default=None, strict=True)


class TaskInputsOut(BaseModel):
    task_id: str
    assigned_at: str
    starts_at: Optional[str]
    starts_all_day: bool
    deadline_at: Optional[str]
    deadline_all_day: bool
    criteria: CriteriaSchema
    public_revision: int
    revision: int = 1
    capabilities: list[str] = []


class AssignmentInputsPatchIn(Command):
    expected_revision: int
    reason: str
    hours: Optional[float] = None
    evaluation: Optional[float] = None
    effective_completed_at: Optional[str] = None
    template_selection: Optional[TemplateSelection] = None


class AssessmentInputsOut(BaseModel):
    assignment_id: str
    hours: Optional[float] = None
    evaluation: Optional[float] = None
    effective_completed_at: Optional[str] = None
    revision: int = 1
    workflow_revision: Optional[int] = None
    workflow_status: Optional[str] = None
    capabilities: list[str] = []


class BulkHoursItemIn(Command):
    assignment_id: str
    expected_revision: int


class BulkHoursIn(Command):
    items: list[BulkHoursItemIn]
    hours: float
    reason: str


class BulkHoursOut(BaseModel):
    items: list[AssessmentInputsOut]


class CalculatedContributionOut(BaseModel):
    contribution_id: str
    season_id: str
    participant_id: str
    user: UserRefOut
    source_kind: str
    source_id: str
    source_title: str
    score: Optional[float] = None
    calculation_version: str
    assignment_inputs: Optional[AssessmentInputsOut] = None
    merit_id: Optional[str] = None
    bonus_id: Optional[str] = None
    capabilities: list[str] = []


class MeritRecipientIn(Command):
    user_id: int
    hours: float = 0.0
    evaluation: float = 1.0
    completed_at: Optional[str] = None


class MeritCreateIn(Command):
    season_id: str
    source_kind: str
    event_id: Optional[str] = None
    scope: Optional[dict] = None
    title: str
    description: Union[RichTextSchema, str] = ""
    assigned_at: str
    deadline_at: str
    criteria: CriteriaSchema = CriteriaSchema()
    recipients: list[MeritRecipientIn]
    reason: str = "Создание записи учёта работы"
    template_selection: Optional[TemplateSelection] = None


class MeritPatchIn(Command):
    expected_revision: int
    reason: str
    title: Optional[str] = None
    description: Optional[Union[RichTextSchema, str]] = None
    assigned_at: Optional[str] = None
    deadline_at: Optional[str] = None
    criteria: Optional[CriteriaSchema] = None
    recipients: Optional[list[MeritRecipientIn]] = None
    template_selection: Optional[TemplateSelection] = None


class MeritOut(BaseModel):
    merit_id: str
    season_id: str
    source_kind: str
    event_id: Optional[str] = None
    scope: Optional[dict] = None
    title: str
    description: RichTextSchema
    assigned_at: str
    deadline_at: str
    criteria: CriteriaSchema
    recipients: list[dict] = []
    reason: str
    created_by: UserRefOut
    created_at: str
    revision: int = 1
    capabilities: list[str] = []


MeritTeamKind = Literal["chair", "block", "event", "subevent"]


class MeritJournalTeamOut(BaseModel):
    """The team a record counts for; `id` is the stable block id for a block, none for the chair."""
    kind: MeritTeamKind
    id: Optional[str]
    title: Optional[str]


class MeritJournalRecordOut(BaseModel):
    merit_id: str
    title: str
    source_kind: str
    team: MeritJournalTeamOut


class MeritJournalItemOut(BaseModel):
    # The entry exactly as GET /history?target_kind=merit gives it for the record.
    entry: dict
    merit: MeritJournalRecordOut


class MeritJournalPageOut(BaseModel):
    items: list[MeritJournalItemOut]
    next_cursor: Optional[str] = None
    total: int
    records: int


class MasterBonusBasisItemOut(BaseModel):
    participant_id: str
    user: UserRefOut
    member_task_score: float
    included: bool
    exclusion: Optional[str] = None


class MasterBonusOut(BaseModel):
    bonus_id: str
    season_id: str
    block_id: str
    recipient_participant_id: Optional[str] = None
    recipient: Optional[UserRefOut] = None
    eligible_organizer_count: int
    amount: float
    basis: list[MasterBonusBasisItemOut] = []
    calculation_version: str = "master_bonus_v1"
    is_final: bool = False


class SummaryRowBlockOut(BaseModel):
    block_id: str
    name: str


class SummaryRowSourceScoreOut(BaseModel):
    source_kind: str
    source_id: str
    title: str
    score: float


class SummaryRowOut(BaseModel):
    participant_id: str
    user: UserRefOut
    group_number: Optional[str] = None
    category: str
    blocks: list[SummaryRowBlockOut] = []
    is_master: bool
    is_archived: bool
    source_scores: list[SummaryRowSourceScoreOut] = []
    total_score: float
    evaluated_task_count: int
    rank: int
    previous_rank: Optional[int] = None
    decisions: list[str] = []
    previous_decisions: list[str] = []


class SeasonSummaryOut(BaseModel):
    season_id: str
    state: str
    version: int
    approved_at: Optional[str] = None
    rows: list[SummaryRowOut] = []
    capabilities: list[str] = []


class AppliedRevisionOut(BaseModel):
    kind: Literal["task_inputs", "assessment_inputs", "merit"]
    id: str
    revision: int


class SummaryCorrectionOut(SeasonSummaryOut):
    applied_revisions: list[AppliedRevisionOut] = []


class SummaryDecisionsIn(Command):
    expected_version: int
    decisions: list[str]
    # The participant's marks the client saw: in an open or summarizing season they replace
    # the summary version check (owner, 2026-10-31, PB-16); a closed season keeps the version.
    expected_decisions: Optional[list[str]] = None
    reason: Optional[str] = None


class SummaryCorrectionItemIn(Command):
    kind: str
    id: str
    expected_revision: int
    values: dict


class SummaryCorrectionIn(Command):
    expected_version: int
    reason: str
    changes: list[SummaryCorrectionItemIn]


class CommentIn(Command):
    content: Union[RichTextSchema, str]
    mentioned_user_ids: list[int] = Field(default_factory=list, max_length=100)
    file_ids: Optional[list[str]] = Field(default=None, max_length=100)


class CommentCreateIn(CommentIn):
    # GL-07: a UUID; a repeat with the same key returns the first comment, other data is 409.
    idempotency_key: Optional[str] = None

    @field_validator("idempotency_key")
    @classmethod
    def request_key(cls, value):
        from request_keys import canonical_key
        if value is not None and canonical_key(value) is None:
            raise ValueError("A UUID idempotency key is required")
        return None if value is None else canonical_key(value)


class CommentEditIn(CommentIn):
    expected_revision: int = Field(ge=1, strict=True)


class CommentChecklistIn(Command):
    expected_body: str = Field(max_length=1000000, description="The comment body the mark was made on; another current body is 409 comment_changed.")
    offset: int = Field(ge=0, le=2000000, description="Position of the [ ]/[x] mark in the body, in UTF-16 code units (a JavaScript string index).")
    checked: bool = Field(strict=True)


class CommentOut(BaseModel):
    comment_id: str
    revision: int
    task_id: str
    author: UserRefOut
    content: RichTextSchema
    created_at: str
    updated_at: Optional[str] = None
    history: list[dict] = []
    capabilities: list[str] = []
    mentioned_users: list[UserRefOut] = Field(default_factory=list)
    attachments: list[FileRefOut] = Field(default_factory=list)


class UploadIntentIn(Command):
    owner_kind: str
    owner_id: Optional[str] = None
    purpose: str
    name: str
    mime_type: str
    size_bytes: int


class UploadIntentOut(BaseModel):
    file_id: str
    upload_url: str
    method: str = "PUT"
    headers: dict = {}
    expires_at: str


class FileDownloadOut(BaseModel):
    download_url: str
    # The address does not expire: its every request is checked (decision 23).
    expires_at: Optional[str] = None


class ReportCreateIn(Command):
    owner_kind: str
    owner_id: str
    kind: str
    title: str
    content: Union[RichTextSchema, str] = ""
    file_ids: list[str] = Field(default_factory=list)


class ReportPatchIn(Command):
    expected_revision: int
    title: Optional[str] = None
    content: Optional[Union[RichTextSchema, str]] = None
    file_ids: Optional[list[str]] = None


class ReportPublishIn(Command):
    expected_revision: int


class ReportOut(BaseModel):
    report_id: str
    owner_kind: str
    owner_id: str
    report_series_id: str
    season_id: str
    kind: str
    title: str
    content: RichTextSchema
    files: list[FileRefOut] = Field(default_factory=list)
    draft_title: Optional[str] = None
    draft_content: Optional[RichTextSchema] = None
    draft_files: Optional[list[FileRefOut]] = None
    state: str
    published_at: Optional[str] = None
    published_version: Optional[int] = None
    revision: int
    capabilities: list[str] = Field(default_factory=list)
    # The event or subevent title, so lists and the report page can name and link the owner.
    owner_title: str = ""


    @model_serializer(mode="wrap")
    def private_draft(self,handler):
        data=handler(self)
        for key in ("draft_title","draft_content","draft_files"):
            if data.get(key) is None:data.pop(key,None)
        return data


class ReportVersionOut(BaseModel):
    report_id: str
    version: int
    title: str
    content: RichTextSchema
    files: list[FileRefOut] = Field(default_factory=list)
    published_at: str
    published_by: Optional[UserRefOut] = None


class NotificationDetailsOut(BaseModel):
    """The facts of a service-account sign-in notice (owner 2026-11-08, item 25, variant Б): its
    moment (ISO), IP, short browser summary and, for failed attempts in a row, their number. The
    User-Agent itself is not kept."""
    at: Optional[str] = None
    ip: Optional[str] = None
    browser: Optional[str] = None
    failures: Optional[int] = None


class NotificationOut(BaseModel):
    id: str
    kind: str
    text: str
    created_at: str
    read_at: Optional[str] = None
    target: Optional[dict] = None
    # Only service_login and service_login_failed carry details; every other kind has null.
    details: Optional[NotificationDetailsOut] = None


class DashboardOut(BaseModel):
    my_tasks: list[TaskPublicOut]
    upcoming_meetings: list[MeetingOut]
    my_blocks: list[dict]
    my_events: list[EventOut]
    actionable_requests: list[dict]
    unresolved_assignments: list[UnresolvedAssignmentOut]
    unread_notification_count: int
    pending_registration_count: int = 0


class CalendarItemOut(BaseModel):
    all_day: bool = False
    task_key: Optional[str] = None
    scope: Optional[dict] = None
    queue: Optional[dict] = None
    status: Optional[str] = None
    event_id: Optional[str] = None
    id: str
    season_id: Optional[str]
    kind: str
    title: str
    starts_at: str
    ends_at: Optional[str] = None
    target: dict


class ParticipationBlockOut(BaseModel):
    block_id: str
    name: str
    roles: list[str]


class ParticipationEventOut(BaseModel):
    event_id: str
    title: str
    season_id: str
    roles: list[str]


class TeamQueueOut(BaseModel):
    queue_id: str
    key: str
    name: str


class TeamShortcutOut(BaseModel):
    team_id: str
    kind: str
    subevent_id: str | None = None
    title: str | None = None
    queues: list[TeamQueueOut]
    kkr: bool
    tasks: bool


class ParticipationOut(BaseModel):
    shortcuts: list[TeamShortcutOut] = []
    blocks: list[ParticipationBlockOut]
    events: list[ParticipationEventOut]


# ═══════════════════════════════════════════════════════════
#  AUTH ENDPOINTS  (NEW)
# ═══════════════════════════════════════════════════════════

def _register_account(payload: RegisterIn, issue):
    # Uniqueness: email, compared without case. Checked again in the transaction:
    # the password is hashed before it, outside the write lock (own transaction).
    if db.email_taken(str(payload.email)):
        raise HTTPException(409, "Email already registered")

    kkr_name = " ".join(
        part.strip()
        for part in [payload.name, payload.surname]
        if part and part.strip()
    ).strip()
    if not kkr_name:
        kkr_name = str(payload.email)

    contact_model = ContactInfo(
        user_id=0,
        surname=payload.surname,
        name=payload.name,
        patronymic=payload.patronymic or "",
        kkr_name=kkr_name,
        group_number=str(payload.group_number),
        location=payload.residence,
        blocks="",
        phone=payload.phone,
        vk=payload.vk,
        tg=payload.tg,
        email=str(payload.email),
        budget=payload.funding == "budget",
        gender=payload.gender,
        in_profcom=False,
    )
    user_model = User(
        user_id=0,
        account_state="pending",
        hashed_password=hash_password(payload.password),   # ← hash!
        kkr_score=0,
        group_number=str(payload.group_number),
        blocks="",
        banned=False,
        super_user=False,
        admin=False,
    )
    with db.atomic():
        if db.email_taken(str(payload.email)):
            raise HTTPException(409, "Email already registered")
        created = db.create_user_with_contact(contact_model, user_model)

        from registration import ensure_application
        with db._session() as session:
            application=ensure_application(session, created.user_id)
            fields = json.loads(application.fields_json)
            fields["no_patronymic"] = payload.no_patronymic
            application.fields_json = json.dumps(fields, ensure_ascii=False)
            # With the bot integration on, the reviewers hear of it once the VK is linked too
            # (registration.ready, BOT_API.md stage 2).
            if not bot_link.enabled():
                from notifications import registration_submitted
                registration_submitted(session,application)
            session.commit()

        return issue(created.user_id)


def _legacy_auth() -> None:
    if not browser.legacy_enabled():
        raise HTTPException(401, "Legacy browser authentication is disabled")


def _legacy_token_response(response: Response, tokens: dict) -> dict:
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(key="refresh_token", value=tokens["refresh_token"], httponly=True,
                        max_age=REFRESH_TTL_DAYS * 86400, samesite="none", secure=True)
    return tokens


@router.post("/auth/register", response_model=TokenPair, status_code=201)
def register(payload: RegisterIn, response: Response):
    _legacy_auth()
    return _legacy_token_response(response, _register_account(payload, create_token_pair))


@router.post("/auth/browser/register", status_code=204)
def browser_register(payload: RegisterIn, request: Request, response: Response):
    browser.set_cookie(response, _register_account(payload, lambda user_id: browser.issue(user_id, request)))


def _service_login(body: LoginIn, request: Request, issue):
    """The service account's sign-in: an attempt of the client's address limit taken first
    (one short transaction), then the configured hash outside any transaction, then one
    short transaction for the counters, notices and tokens. The password and the hash are
    never logged."""
    import service_account
    from settings import settings
    ip, agent = service_account.client_ip(request), request.headers.get("user-agent", "")
    window = service_account.reserve(ip)
    if window is None:
        raise HTTPException(429, "Too many sign-in attempts; try again later",
                            headers={"Retry-After": str(service_account.THROTTLE_WINDOW_S)})
    tokens = service_account.record(ip, agent, verify_password(body.password, settings.ROOT_PASSWORD_HASH),
                                    window=window, issue=issue)
    if tokens is None:
        raise HTTPException(401, "Invalid credentials")
    return tokens


def _sign_in(body: LoginIn, request: Request, issue):
    import login_throttle
    import service_account

    if service_account.login_matches(body.email):
        return _service_login(body, request, issue)

    attempt = login_throttle.reserve(service_account.client_ip(request), str(body.email))
    user = db.get_user_by_email(str(body.email))
    # Its contact address is no sign-in: only ROOT_LOGIN reaches the service account.
    stored = user.hashed_password if user and not service_account.is_service(user) else None
    # Keep bcrypt outside the write transaction, including for unavailable passwords.
    verified = verify_password(body.password, stored or login_throttle.dummy_hash())
    if not stored or not verified:
        raise HTTPException(401, "Invalid credentials")

    from auth import validate_account
    validate_account(user)
    with db.atomic():
        current = db.get_user_by_email(str(body.email))
        if (not current or current.user_id != user.user_id or current.is_service
                or current.hashed_password != user.hashed_password
                or current.session_version != user.session_version):
            raise HTTPException(401, "Invalid credentials")
        validate_account(current)
        attempt.release()
        return issue(current.user_id)


@router.post("/auth/login", response_model=TokenPair)
def login(body: LoginIn, request: Request, response: Response):
    _legacy_auth()
    return _legacy_token_response(response, _sign_in(body, request, create_token_pair))


@router.post("/auth/browser/login", status_code=204)
def browser_login(body: LoginIn, request: Request, response: Response):
    browser.set_cookie(response, _sign_in(body, request, lambda user_id: browser.issue(user_id, request)))


@router.post("/auth/change-password")
def change_password(
    payload: ChangePasswordIn,
    cur: User = Depends(get_current_user),
):
    import service_account
    if service_account.is_service(cur):
        raise HTTPException(403, "The service account password is set in the server configuration")

    def verify_old(user):
        if user.hashed_password:
            if not payload.old_password:
                raise HTTPException(400, "Old password is required")
            if not verify_password(payload.old_password, user.hashed_password):
                raise HTTPException(400, "Invalid old password")

    # Both hashes are computed outside the write lock (own transaction); the short
    # transaction rechecks the session and a password changed in between.
    verify_old(cur)
    new_hashed = hash_password(payload.new_password)
    from auth import recheck_current_user
    with db.atomic():
        user = recheck_current_user(cur)
        if user.hashed_password != cur.hashed_password:
            verify_old(user)
        db.update_user(cur.user_id, hashed_password=new_hashed, must_change_password=False)
        revoke_all_user_tokens(cur.user_id)
    return {"detail": "Password updated successfully"}


def _vk_sign_in(payload: VKLoginIn, background_tasks: BackgroundTasks, issue):
    from vk_auth import login_user, verified_identity
    # VK answers first, outside any transaction (A-ROL-15); then one short transaction.
    identity = verified_identity(payload.access_token)
    from registration import ensure_application, ready
    with db.atomic(), db._session() as session:
        user = login_user(identity)
        # A new VK account chooses its study basis itself (decision 28)
        application=ensure_application(session, user.user_id, funding=None)
        if application.status=='pending' and ready(application, user.bot_link_state):
            from notifications import registration_submitted
            registration_submitted(session,application)
        issued = issue(user.user_id)
        should_import = False
        if user.account_state == "active":
            from database import ExternalIdentityORM
            from vk_avatar import import_slot
            should_import = (not session.get(ExternalIdentityORM, identity["subject"]).vk_avatar_import_attempted_at
                             and import_slot(session, user.user_id, identity["subject"])[0])
    if should_import:
        from vk_avatar import import_avatar
        background_tasks.add_task(import_avatar, user.user_id, identity["subject"], identity.get("avatar"), payload.access_token)
    return issued


@router.post("/auth/vk", response_model=TokenPair)
def vk_login(payload: VKLoginIn, response: Response, background_tasks: BackgroundTasks):
    _legacy_auth()
    return _legacy_token_response(response, _vk_sign_in(payload, background_tasks, create_token_pair))


@router.post("/auth/browser/vk", status_code=204)
def browser_vk_login(payload: VKLoginIn, request: Request, response: Response, background_tasks: BackgroundTasks):
    browser.set_cookie(response, _vk_sign_in(payload, background_tasks, lambda user_id: browser.issue(user_id, request)))


@router.post("/auth/vk/link")
def link_vk(payload: VKLoginIn, cur: User = Depends(get_current_user)):
    if cur.is_service:
        raise HTTPException(403, "The service account signs in only with its login and password")
    from vk_auth import verified_identity
    subject = verified_identity(payload.access_token)["subject"]  # outside any transaction
    from auth import recheck_current_user
    with db.atomic():
        current = recheck_current_user(cur)
        db.link_external_identity(current.user_id, subject)
    return {"linked": True}


@router.post("/auth/refresh", response_model=TokenPair)
def refresh(response: Response, refresh_token: str = Cookie(None)):
    """
    Exchange a refresh token for a new access + refresh pair.
    Old refresh token is deleted (rotation).
    """
    _legacy_auth()
    if not refresh_token:
        raise HTTPException(401, "Refresh token missing in cookies")

    try:
        tokens = refresh_tokens(refresh_token)
    except HTTPException as error:
        # A consumed invalid/expired refresh token must stay consumed even on 401. A used one
        # keeps the cookie: the tab that rotated it first may already have set the new one.
        from fastapi.responses import JSONResponse
        from auth import REFRESH_USED
        rejected=JSONResponse({'detail':error.detail},status_code=error.status_code,headers=error.headers)
        if error.detail != REFRESH_USED:
            rejected.delete_cookie('refresh_token',samesite='none',secure=True)
        return rejected
    response.set_cookie(
        key="refresh_token",
        value=tokens["refresh_token"],
        httponly=True,
        max_age=REFRESH_TTL_DAYS * 24 * 60 * 60,
        samesite="none",
        secure=True
    )
    return tokens


@router.post("/auth/logout")
def logout(
    response: Response,
    refresh_token: str = Cookie(None),
    cur: User = Depends(get_current_user),    # must be authenticated
):
    """Revoke a single refresh token (one device)."""
    _legacy_auth()
    if refresh_token:
        rt = db.get_refresh_token(refresh_token)
        if rt and rt["user_id"] == cur.user_id:
            revoke_refresh_token(refresh_token)
    response.delete_cookie("refresh_token", samesite="none", secure=True)
    return {"detail": "Logged out"}


@router.post("/auth/browser/logout", status_code=204)
def browser_logout(request: Request, response: Response, cur: User = Depends(get_current_user)):
    cookie = request.cookies.get(browser.COOKIE)
    if not cookie:
        raise HTTPException(401, "Browser session required")
    browser.revoke(cookie)
    # A delayed logout response must not delete a new cookie from another tab.
    response.headers["Cache-Control"] = "no-store"


@router.post("/auth/logout-all")
def logout_all(
    request: Request, response: Response,
    cur: User = Depends(get_current_user),
):
    """Revoke ALL refresh tokens for the current user."""
    revoke_all_user_tokens(cur.user_id)
    if browser.COOKIE not in request.cookies:
        response.delete_cookie("refresh_token", samesite="none", secure=True)
    return {"detail": "Logged out from all devices"}


# ═══════════════════════════════════════════════════════════
#  PROFILE   (protected by Bearer token now)
# ═══════════════════════════════════════════════════════════

@router.get("/profile/me", response_model=MeOut, response_model_exclude_none=True)
def my_profile(cur: User = Depends(get_current_user)):
    """Return the profile of the currently authenticated user."""
    contact = db.get_contact(cur.user_id)
    if not contact:
        raise HTTPException(500, "Contact info missing for user")
    
    # Combine contact info with user-level flags
    return MeOut(
        **__import__("directory").contact_data(contact),
        kkr_score=cur.kkr_score if access.allowed(cur.user_id, "kkr.view") else None,
        banned=cur.banned,
        super_user=db.is_chair(cur.user_id),
        admin=cur.admin,
        pgas_admin=cur.pgas_admin,
        has_password=bool(cur.hashed_password),
        events_roles=cur.events_roles
    )


@router.get("/profile/{user_id}", response_model=ProfileOut, response_model_exclude_none=True)
def get_profile(user_id: int, cur: User = Depends(get_current_user)):
    user = db.get_user(user_id)
    contact = db.get_contact(user_id)
    # A row without contacts is no participant: the same answer as a missing one (A-DIR-16).
    if (not user or user.account_state != "active" or user.banned or not contact
            or not contact.in_profcom or user.is_service):
        raise HTTPException(404, "User not found")
    return ProfileOut(
        **{
            **user.__dict__,
            "photo_url": __import__("directory").avatar_url(user_id),
            "kkr_score": user.kkr_score if access.allowed(cur.user_id, "kkr.view") else None,
        },
        kkr_name=contact.kkr_name,
        email=contact.email,
        tg=contact.tg,
    )


@router.patch("/profile/{user_id}", response_model=UserOut, response_model_exclude_none=True)
def update_profile(
    user_id: int,
    payload: ProfileUpdate,
    cur: User = Depends(get_current_user),
):
    if cur.user_id != user_id:
        raise HTTPException(403, "Forbidden")
    target = db.get_user(user_id)
    if not target:
        raise HTTPException(404, "User not found")
    contact = db.get_contact(user_id)
    if not contact:
        raise HTTPException(500, "Contact info missing for user")

    import service_account
    if payload.email is not None and (payload.email == service_account.EMAIL) != service_account.is_service(target):
        # The reserved address is the service account's alone and it keeps it: the address is unique,
        # so a person holding it stops the startup step, and the account would hide a real one.
        message = "Only the service account has the reserved service address"
        raise InvalidInput(message, errors=[dict(type="value_error", loc=["email"], msg=message)])
    if payload.email is not None and payload.email != contact.email:
        if db.email_taken(str(payload.email), user_id):
            raise HTTPException(409, "Email already registered")

    fields_set = payload.model_fields_set if hasattr(payload, "model_fields_set") else payload.__fields_set__

    new_kkr_name = None
    if "kkr_name" in fields_set:
        new_kkr_name = payload.kkr_name
    elif "name" in fields_set or "surname" in fields_set:
        new_name = payload.name if ("name" in fields_set and payload.name is not None) else (contact.name if contact else "")
        new_surname = payload.surname if ("surname" in fields_set and payload.surname is not None) else (contact.surname if contact else "")
        new_kkr_name = " ".join(
            part.strip()
            for part in [new_name, new_surname]
            if part and part.strip()
        ).strip()

    db.update_contact(
        user_id,
        surname=payload.surname, name=payload.name, patronymic=payload.patronymic,
        kkr_name=new_kkr_name,
        group_number=payload.group_number, location=payload.location,
        phone=payload.phone,
        vk=payload.vk, tg=payload.tg,
        email=str(payload.email) if payload.email is not None else None,
        budget=payload.budget,
        gender=payload.gender,

    )
    if payload.participation_periods is not None:
        from directory import metadata
        with db._session() as session:
            metadata(session,user_id).participation_periods_json=json.dumps([p.model_dump() for p in payload.participation_periods]);session.commit()
    db.update_user(
        user_id, 
        group_number=payload.group_number, 



    )
    updated = db.get_user(user_id)
    updated_contact = db.get_contact(user_id)
    return UserOut(
        **{
            **updated.__dict__,
            "photo_url": __import__("directory").avatar_url(user_id),
            "kkr_score": updated.kkr_score if access.allowed(cur.user_id, "kkr.view") else None,
        },
        kkr_name=updated_contact.kkr_name if updated_contact else "",
    )


@router.delete("/profile/{user_id}")
def delete_user(user_id: int, cur: User = Depends(get_current_user)):
    from accounts import archive
    if not access.allowed(cur.user_id, "account.archive"):
        raise HTTPException(403, "SuperUser rights required")
    return archive(user_id,'Archived through legacy account removal',cur.user_id)


# ═══════════════════════════════════════════════════════════
#  PGAS
# ═══════════════════════════════════════════════════════════

#: Допустимые MIME-типы файлов ПГАС
PGAS_ALLOWED_CONTENT_TYPES = (
    "application/pdf", 
    "image/png", 
    "image/jpeg", 
    "image/jpg", 
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/msword",
    "application/zip",
    "application/x-zip-compressed"
)
#: Допустимые расширения файлов ПГАС
PGAS_ALLOWED_EXTENSIONS = ("pdf", "png", "jpg", "jpeg", "docx", "doc")
PGAS_BAD_FILE = "Only pdf, doc, docx, png and jpg files are allowed for PGAS"


def _validate_pgas_file(file_url: str, file_type: str) -> None:
    """Пускаем только pdf/doc/docx/png/jpg: сверяем и MIME-тип (если он передан), и расширение ссылки."""
    ct = (file_type or "").strip().lower()
    if ct and ct not in PGAS_ALLOWED_CONTENT_TYPES:
        raise HTTPException(400, PGAS_BAD_FILE)

    ext = file_url.split("?")[0].rsplit(".", 1)[-1].strip().lower()
    if ext not in PGAS_ALLOWED_EXTENSIONS:
        raise HTTPException(400, PGAS_BAD_FILE)


@router.get("/pgas", response_model=List[PgasEntryOut])
def list_pgas(cur: User = Depends(get_current_user)):
    """Таблицу ПГАС видит любой авторизованный пользователь."""
    from legacy_files import read_url
    return [PgasEntryOut(**{**e.__dict__, "file_url": read_url(e.file_url)}) for e in db.list_pgas_entries()]


@router.post("/pgas", response_model=PgasEntryOut)
def create_pgas(payload: PgasEntryIn, cur: User = Depends(require_pgas_admin)):
    """Добавить запись в таблицу ПГАС. Доступно pgas_admin и суперюзеру."""
    if payload.file_url.startswith("file:"):
        from database import FileRecordORM
        with db._session() as s:
            fr=s.get(FileRecordORM,payload.file_url[5:])
            if not fr or fr.owner_kind!="pgas" or fr.state!="completed":
                raise HTTPException(422,"Invalid PGAS file")
            from file_access import validate_metadata
            validate_metadata("pgas", "pgas", fr.name, fr.mime_type, fr.size_bytes)
    else:
        _validate_pgas_file(payload.file_url, payload.file_type)
        raise HTTPException(422,"New PGAS entries require a completed contextual file reference")

    entry = PgasEntry(
        entry_id=0,
        title=payload.title,
        year=payload.year,
        file_url=payload.file_url,
        file_name=fr.name,
        file_type=fr.mime_type,
        created_at=datetime.now(timezone.utc).isoformat(),
        uploaded_by=cur.user_id,
        half_year=payload.half_year,
    )
    created = db.create_pgas_entry(entry)
    from notifications import emit
    from database import UserORM
    with db._session() as session:
        import service_account
        recipients = [recipient.user_id for recipient in session.query(UserORM).filter(
            UserORM.banned == False, UserORM.account_state == "active", service_account.visible())]
        emit(session, recipients, "pgas_document.created", {"entry_id": created.entry_id},
             event_key=f"pgas-created:{created.entry_id}")
        session.commit()
    from legacy_files import read_url
    return PgasEntryOut(**{**created.__dict__, "file_url": read_url(created.file_url)})


@router.patch("/pgas/{entry_id}", response_model=PgasEntryOut)
def set_pgas_period(entry_id: int, payload: PgasPeriodIn, cur: User = Depends(require_pgas_admin)):
    from database import PgasEntryORM
    from registration import version, audit
    with db._session() as session:
        entry = session.get(PgasEntryORM, entry_id)
        if entry is None:
            raise HTTPException(404, "PGAS entry not found")
        version(entry, payload.expected_revision)
        if entry.half_year != payload.half_year:
            before = entry.half_year
            entry.half_year = payload.half_year
            entry.revision += 1
            audit(session, "pgas", str(entry_id), cur.user_id, "Изменение периода ПГАС",
                  {"half_year": before}, {"half_year": payload.half_year})
        session.commit()
    from legacy_files import read_url
    current = db.get_pgas_entry(entry_id)
    return PgasEntryOut(**{**current.__dict__, "file_url": read_url(current.file_url)})


@router.delete("/pgas/{entry_id}")
def delete_pgas(entry_id: int, cur: User = Depends(require_pgas_admin)):
    """Удалить запись ПГАС. Доступно pgas_admin и суперюзеру."""
    if not db.get_pgas_entry(entry_id):
        raise HTTPException(404, "PGAS entry not found")

    success = db.delete_pgas_entry(entry_id)
    if not success:
        raise HTTPException(404, "PGAS entry not found")
    return {"status": "deleted"}


# ═══════════════════════════════════════════════════════════
#  BLOCKS
# ═══════════════════════════════════════════════════════════

@router.get("/blocks", response_model=List[BlockOut])
def list_blocks(include_archived: bool = False):
    from membership import blocks_for
    return blocks_for(access.actor_id.get(), include_archived=include_archived)


@router.get("/blocks/catalog")
def list_block_catalog():
    """Light block identities (id, name, HR flag, avatar, master) for filters and labels."""
    from membership import catalog
    return {"items": catalog(access.actor_id.get()), "next_cursor": None}


@router.post("/blocks", response_model=BlockOut)
def create_block(payload: BlockIn, cur: User = Depends(get_current_user)):
    from block_lifecycle import create
    return create(payload,cur.user_id)


@router.patch("/blocks/{block_name}", response_model=BlockOut)
def update_block(
    block_name: str,
    payload: BlockUpdate,
    cur: User = Depends(get_current_user),
):
    from membership import patch_block
    return patch_block(block_name,payload,cur.user_id)


@router.delete("/blocks/{block_name}")
def delete_block(block_name: str, cur: User = Depends(require_superuser)):
    raise HTTPException(409,"Block removal is disabled to preserve history")


@router.post("/blocks/{block_name}/enter", response_model=BlockOut)
def enter_block(block_name: str, cur: User = Depends(get_current_user)):
    raise HTTPException(409, "Use a block application; direct entry is disabled")


@router.post("/blocks/{block_name}/exit")
def exit_block(block_name: str, cur: User = Depends(get_current_user)):
    from membership import leave
    return leave(block_name,cur.user_id,cur.user_id)


# ═══════════════════════════════════════════════════════════
#  CONTACTS
# ═══════════════════════════════════════════════════════════

@router.get("/contacts", response_model=list[ContactSummary] | list[ContactInfoOut])
def get_all_contacts(
    q: Optional[str] = None,
    group_number: Optional[str] = None,
    blocks: Optional[str] = None,
    in_profcom: Optional[bool] = None,
    budget: Optional[bool] = None,
    user_id: Optional[int] = None,
    cur: User = Depends(get_current_user),
):
    from directory import contacts

    # Legacy clients also send q here. The workspace uses POST /contacts/filter.
    if user_id is not None:
        rows = contacts(q, group_number, blocks, in_profcom, budget, user_id=user_id)
        return [ContactInfoOut(**row) for row in rows]
    rows = contacts(q, group_number, blocks, in_profcom, budget, summary=True)
    return [ContactSummary(**row) for row in rows]


# ═══════════════════════════════════════════════════════════
#  SESSION & LEADERSHIP (BE-01)
# ═══════════════════════════════════════════════════════════

@router.get("/session", response_model=SessionOut)
def get_session(request: Request, response: Response, cur: User = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    context = getattr(request.state, "browser_context", None)
    acc_state = getattr(cur, "account_state", "active") or "active"
    if acc_state == "archived":
        raise HTTPException(403, "Account is archived")

    from registration import can_resubmit, ensure_application
    with db._session() as session:
        application = ensure_application(session, cur.user_id, persist=False)
        reg_status, resubmit = application.status, can_resubmit(application)
        site_tour_pending = bool(application.site_tour_pending)
    link = bot_link.summary(cur)  # from the users row already read: no SQL
    if acc_state == "pending":
        return SessionOut(
            user_id=cur.user_id, session_context=context,
            account_state="pending",
            registration_status=reg_status,
            capabilities=["resubmit_registration"] if resubmit else [],
            assignments=[],
            password_change_required=cur.must_change_password,
            bot_link=link,
        )
    if cur.must_change_password:
        return SessionOut(user_id=cur.user_id, account_state=acc_state, session_context=context,
                          registration_status=reg_status, password_change_required=True, bot_link=link)

    caps = access.global_caps(cur.user_id)

    assignments_dc = db.get_user_assignments(cur.user_id)
    assignments_out = [
        RoleAssignmentOut(
            role_assignment_id=a.role_assignment_id,
            user_id=a.user_id,
            role=a.role,
            scope_kind=a.scope_kind,
            scope_id=membership.block_id_for(a.scope_id) if a.scope_kind=="block" else a.scope_id,
            principal_assignment_id=a.principal_assignment_id,
            revision=a.revision,
            capabilities=access.assignment_caps(cur.user_id, a.scope_kind, a.scope_id),
        )
        for a in assignments_dc
    ]

    is_ch = bool(db.is_chair(cur.user_id))
    is_dep = bool(db.is_deputy_chair(cur.user_id))
    caps_sorted = sorted(list(set(caps)))

    return SessionOut(
        user_id=cur.user_id, session_context=context,
        account_state=acc_state,
        registration_status=reg_status,
        access_revision=access.scope_access_revision(cur.user_id),
        capabilities=caps_sorted,
        permissions=caps_sorted,
        assignments=assignments_out,
        leadership={"is_chair": is_ch, "is_deputy": is_dep},
        super_user=db.is_chair(cur.user_id),
        admin=cur.admin,
        pgas_admin=cur.pgas_admin,
        events_roles=cur.events_roles or "[]",
        bot_link=link,
        service_account=bool(cur.is_service),
        site_tour_pending=(
            site_tour_pending and acc_state == "active" and reg_status == "approved"
            and not cur.is_service and not (link and link["blocked"])
        ),
    )


@router.post("/session/site-tour/acknowledge", status_code=204)
def acknowledge_site_tour(cur: User = Depends(get_current_user)) -> Response:
    from domain_models import RegistrationORM

    with db._session() as session:
        application = session.get(RegistrationORM, cur.user_id)
        if application is not None and application.site_tour_pending:
            application.site_tour_pending = False
            session.commit()
    return Response(status_code=204)


@router.get("/leadership", response_model=LeadershipOut)
def get_leadership(cur: User = Depends(get_current_user)):
    acc_state = getattr(cur, "account_state", "active") or "active"
    if acc_state != "active":
        raise HTTPException(403, "Approved active account required")

    lead = db.get_leadership()

    chair_out = (
        UserRefOut(
            user_id=lead.chair.user_id,
            display_name=lead.chair.display_name,
            avatar_url=lead.chair.avatar_url,
        )
        if lead.chair
        else None
    )
    deputies_out = [
        UserRefOut(
            user_id=d.user_id,
            display_name=d.display_name,
            avatar_url=d.avatar_url,
        )
        for d in lead.deputies
    ]

    return LeadershipOut(
        chair=chair_out,
        deputies=deputies_out,
        revision=lead.revision,
        capabilities=["read", *access.leadership_caps(cur.user_id)],
    )


@router.post("/leadership/transfer", response_model=LeadershipOut)
def transfer_leadership(payload: LeadershipTransferIn, cur: User = Depends(get_current_user)):
    acc_state = getattr(cur, "account_state", "active") or "active"
    if acc_state != "active":
        raise HTTPException(403, "Approved active account required")
    if not access.allowed(cur.user_id, "leadership.transfer"):
        raise HTTPException(403, "Only the current chair can transfer leadership")

    lead = db.transfer_chair(payload.new_chair_user_id, payload.expected_revision)

    chair_out = (
        UserRefOut(
            user_id=lead.chair.user_id,
            display_name=lead.chair.display_name,
            avatar_url=lead.chair.avatar_url,
        )
        if lead.chair
        else None
    )
    deputies_out = [
        UserRefOut(
            user_id=d.user_id,
            display_name=d.display_name,
            avatar_url=d.avatar_url,
        )
        for d in lead.deputies
    ]

    return LeadershipOut(
        chair=chair_out,
        deputies=deputies_out,
        revision=lead.revision,
        capabilities=["read", *access.leadership_caps(cur.user_id)],
    )


@router.put("/leadership/deputies", response_model=LeadershipOut, name="set_deputies")
def set_leadership_deputies(payload: LeadershipDeputiesIn, cur: User = Depends(get_current_user)):
    acc_state = getattr(cur, "account_state", "active") or "active"
    if acc_state != "active":
        raise HTTPException(403, "Approved active account required")
    if not access.allowed(cur.user_id, "leadership.deputies"):
        raise HTTPException(403, "Only the current chair can set deputies")

    uids = payload.user_ids if payload.user_ids is not None else payload.deputy_user_ids
    if uids is None:
        uids = []

    lead = db.set_chair_deputies(uids, payload.expected_revision)

    chair_out = (
        UserRefOut(
            user_id=lead.chair.user_id,
            display_name=lead.chair.display_name,
            avatar_url=lead.chair.avatar_url,
        )
        if lead.chair
        else None
    )
    deputies_out = [
        UserRefOut(
            user_id=d.user_id,
            display_name=d.display_name,
            avatar_url=d.avatar_url,
        )
        for d in lead.deputies
    ]

    return LeadershipOut(
        chair=chair_out,
        deputies=deputies_out,
        revision=lead.revision,
        capabilities=["read", *access.leadership_caps(cur.user_id)],
    )


@router.post("/contacts/filter", response_model=list[ContactSummary])
def filter_contacts(filt: ContactFilter, cur: User = Depends(get_current_user)):
    from directory import contacts

    rows = contacts(**filt.model_dump(), summary=True)
    return [ContactSummary(**row) for row in rows]


# ═══════════════════════════════════════════════════════════
#  UPLOAD
# ═══════════════════════════════════════════════════════════

@router.post("/upload/presigned-url", response_model=UrlsResponse, deprecated=True)
def get_presigned_url(
    payload: PresignedUrlRequest,
    cur: User = Depends(get_current_user)
):
    raise HTTPException(409,"Use contextual /files/upload-intents with size and complete verification")


# ═══════════════════════════════════════════════════════════
#  BE-02: SEASONS, EVENTS, LEADERS, MEETINGS
# ═══════════════════════════════════════════════════════════

def _to_rich_text_body(v: Union[RichTextSchema, str]) -> str:
    if isinstance(v, str):
        return v
    if isinstance(v, RichTextSchema):
        return v.body
    if isinstance(v, dict):
        return v.get("body", "")
    return str(v)


def _to_season_out(s: Season) -> SeasonOut:
    return SeasonOut(
        season_id=s.season_id,
        title=s.title,
        sequence_number=s.sequence_number,
        previous_season_id=s.previous_season_id,
        type=s.type,
        starts_at=s.starts_at,
        ends_at=s.ends_at,
        state=s.state,
        is_current=s.is_current,
        revision=s.revision,
        capabilities=access.season_caps(s),
    )


def _to_event_out(ev: Event) -> EventOut:
    from event_workspace import extension
    extra = extension("event", ev)
    return EventOut(
        all_day=extra["all_day"], is_closed=extra["is_closed"], closed_at=extra["closed_at"],
        event_id=ev.event_id,
        season_id=ev.season_id,
        title=ev.title,
        description=RichTextSchema(format=ev.description.format, body=ev.description.body),
        leaders=[
            LeaderOut(
                role_assignment_id=l.role_assignment_id,
                user=UserRefOut(user_id=l.user.user_id, display_name=l.user.display_name, avatar_url=l.user.avatar_url),
                deputy_user_ids=l.deputy_user_ids,
                revision=l.revision,
                capabilities=access.leader_caps(l),
            )
            for l in ev.leaders
        ],
        report_series_id=ev.report_series_id,
        starts_at=ev.starts_at,
        ends_at=ev.ends_at,
        revision=ev.revision,
        capabilities=access.event_caps(ev),
    )


def _to_subevent_out(sub: Subevent) -> SubeventOut:
    from event_workspace import extension
    extra = extension("subevent", sub)
    working = access.allowed(access.actor_id.get(), "subevent.view", "subevent", sub.subevent_id)
    return SubeventOut(
        **extra,
        working_access=working,
        subevent_id=sub.subevent_id,
        event_id=sub.event_id,
        title=sub.title,
        description=RichTextSchema(format=sub.description.format, body=sub.description.body if working else ""),
        leaders=[
            LeaderOut(
                role_assignment_id=l.role_assignment_id,
                user=UserRefOut(user_id=l.user.user_id, display_name=l.user.display_name, avatar_url=l.user.avatar_url),
                deputy_user_ids=l.deputy_user_ids,
                revision=l.revision,
                capabilities=access.leader_caps(l),
            )
            for l in sub.leaders
        ],
        organizer_user_ids=sub.organizer_user_ids,
        report_series_id=sub.report_series_id if working else None,
        revision=sub.revision,
        # Tracker rights are independent of the working ACL: a task reader without
        # subevent.view still gets the team-task entry, never working-data capabilities.
        capabilities=access.subevent_caps(sub) if working else access.subevent_task_caps(sub),
    )


def _include_deputies(out):
    """The event/subevent DTO (or page) as JSON whose leaders also carry `deputies`:
    deputy_user_ids as UserRefs under the reference policy of leader.user."""
    from dataclasses import asdict
    from fastapi.encoders import jsonable_encoder
    from fastapi.responses import JSONResponse
    from database import UserRefDC
    data = jsonable_encoder(out)
    items = data["items"] if "leaders" not in data else [data]
    with db._session() as session:
        for item in items:
            for leader in item["leaders"]:
                leader["deputies"] = [asdict(db._get_user_ref(session, uid) or UserRefDC(
                    user_id=None, display_name="Обезличенный участник", avatar_url=None)) for uid in leader["deputy_user_ids"]]
    return JSONResponse(data)


def _to_meeting_out(m: Meeting) -> MeetingOut:
    return MeetingOut(
        meeting_id=m.meeting_id,
        owner_kind=m.owner_kind,
        owner_id=m.owner_id,
        title=m.title,
        starts_at=m.starts_at,
        join_url=m.join_url,
        revision=m.revision,
        capabilities=access.meeting_caps(m.owner_kind, m.owner_id),
    )


def _to_user_ref_out(u) -> UserRefOut:
    if u is None:
        return UserRefOut(user_id=None, display_name="", avatar_url=None)
    return UserRefOut(user_id=u.user_id, display_name=u.display_name, avatar_url=u.avatar_url)


def _to_assignment_public_out(a) -> AssignmentPublicOut:
    subs = []
    for s in a.submissions:
        subs.append(
            SubmissionOut(
                submission_id=s.submission_id,
                submitted_at=s.submitted_at,
                text=RichTextSchema(format=s.text.format, body=s.text.body),
                links=s.links,
                files=[
                    FileRefOut(
                        file_id=f.file_id,
                        name=f.name,
                        mime_type=f.mime_type,
                        size_bytes=f.size_bytes,
                    )
                    for f in s.files
                ],
            )
        )
    return AssignmentPublicOut(
        assignment_id=a.assignment_id,
        assignee=_to_user_ref_out(a.assignee),
        status=a.status,
        submissions=subs,
        revision=a.revision,
        assignee_unavailable_reason=a.assignee_unavailable_reason,
        review_note=a.review_note,
        capabilities=a.capabilities,
    )


def _to_task_public_out(t) -> TaskPublicOut:
    return TaskPublicOut(
        task_id=t.task_id,
        season_id=t.season_id,
        scope=membership.scope_out(t.scope),
        title=t.title,
        description=RichTextSchema(format=t.description.format, body=t.description.body),
        deadline_at=t.deadline_at,
        assignments=[_to_assignment_public_out(a) for a in t.assignments],
        assignees=[_to_user_ref_out(user) for user in t.assignees],
        watchers=[_to_user_ref_out(user) for user in t.watchers],
        queue=t.queue,parent_task=t.parent_task,parent_task_id=t.parent_task_id,parent_task_unavailable=t.parent_task_unavailable,
        task_key=t.task_key, status=t.status, closed_at=t.closed_at,
        created_by=_to_user_ref_out(t.created_by) if t.created_by else None,
        created_at=t.created_at, updated_at=t.updated_at, scope_title=t.scope_title, scope_avatar_url=t.scope_avatar_url,
        task_type=t.task_type,priority=t.priority,starts_at=t.starts_at,is_favorite=t.is_favorite,
        starts_all_day=t.starts_all_day,deadline_all_day=t.deadline_all_day,
        checklist=t.checklist,links=t.links,children=t.children,
        attachments=t.attachments, submissions=t.submissions,
        legacy_status_conflict=t.legacy_status_conflict,
        legacy_mixed_statuses=t.legacy_status_conflict,
        revision=t.revision,
        capabilities=t.capabilities,
        allowed_statuses=getattr(t,"allowed_statuses",None) or [],
    )


def _to_merit_out(m) -> MeritOut:
    scope_dict = membership.scope_out(m.scope) if m.scope else None
    return MeritOut(
        merit_id=m.merit_id,
        season_id=m.season_id,
        source_kind=m.source_kind,
        event_id=m.event_id,
        scope=scope_dict,
        title=m.title,
        description=RichTextSchema(format=m.description.format, body=m.description.body),
        assigned_at=m.assigned_at,
        deadline_at=m.deadline_at,
        criteria=CriteriaSchema(**vars(m.criteria)),
        recipients=m.recipients,
        reason=m.reason,
        created_by=_to_user_ref_out(m.created_by),
        created_at=m.created_at,
        revision=m.revision,
        capabilities=m.capabilities,
    )


def _to_comment_out(c, mentioned_users=None) -> CommentOut:
    return CommentOut(
        comment_id=c.comment_id,
        revision=c.revision,
        task_id=c.task_id,
        author=_to_user_ref_out(c.author),
        content=RichTextSchema(format=c.content.format, body=c.content.body),
        created_at=c.created_at,
        updated_at=c.updated_at,
        history=c.history,
        capabilities=c.capabilities,
        mentioned_users=mentioned_users or [],
        attachments=[_to_file_ref_out(file) for file in c.attachments],
    )


def _to_task_inputs_out(t) -> TaskInputsOut:
    return TaskInputsOut(
        task_id=t.task_id,
        assigned_at=t.assigned_at,
        starts_at=t.starts_at,
        starts_all_day=t.starts_all_day,
        deadline_at=t.deadline_at,
        deadline_all_day=t.deadline_all_day,
        criteria=CriteriaSchema(**vars(t.criteria)),
        public_revision=t.public_revision,
        revision=t.revision,
        capabilities=t.capabilities,
    )


def _to_assessment_inputs_out(a) -> AssessmentInputsOut:
    return AssessmentInputsOut(
        assignment_id=a.assignment_id,
        hours=a.hours,
        evaluation=a.evaluation,
        effective_completed_at=a.effective_completed_at,
        revision=a.revision,workflow_revision=a.workflow_revision,workflow_status=a.workflow_status,
        capabilities=a.capabilities,
    )


def _to_calculated_contribution_out(c) -> CalculatedContributionOut:
    ai = _to_assessment_inputs_out(c.assignment_inputs) if c.assignment_inputs else None
    return CalculatedContributionOut(
        contribution_id=c.contribution_id,
        season_id=c.season_id,
        participant_id=c.participant_id,
        user=_to_user_ref_out(c.user),
        source_kind=c.source_kind,
        source_id=membership.block_id_for(c.source_id) if c.source_kind in ("block_task","block_volunteer","master_bonus","block_deputy_bonus") else c.source_id,
        source_title=c.source_title,
        score=c.score,
        calculation_version=c.calculation_version,
        assignment_inputs=ai,
        merit_id=c.merit_id,
        bonus_id=c.bonus_id,
        capabilities=c.capabilities,
    )


def _to_master_bonus_out(mb) -> MasterBonusOut:
    return MasterBonusOut(
        bonus_id=mb.bonus_id,
        season_id=mb.season_id,
        block_id=membership.block_id_for(mb.block_id),
        recipient_participant_id=mb.recipient_participant_id,
        recipient=_to_user_ref_out(mb.recipient) if mb.recipient else None,
        eligible_organizer_count=mb.eligible_organizer_count,
        amount=mb.amount,
        basis=[
            MasterBonusBasisItemOut(
                participant_id=b.participant_id,
                user=_to_user_ref_out(b.user),
                member_task_score=b.member_task_score,
                included=b.included,
                exclusion=b.exclusion,
            )
            for b in mb.basis
        ],
        calculation_version=mb.calculation_version,
        is_final=mb.is_final,
    )


def _to_season_summary_out(s) -> SeasonSummaryOut:
    from domain_models import BlockMetaORM
    with db._session() as session:
        metadata=session.query(BlockMetaORM).all()
        identities={row.legacy_name:row.block_id for row in metadata}
        # Match block_id_for: an exact stable ID takes precedence over a
        # different block's coincidentally identical legacy name.
        identities.update((row.block_id,row.block_id) for row in metadata)
    def block_identity(value):
        if value not in identities:identities[value]=membership.block_id_for(value)
        return identities[value]
    rows = []
    for r in s.rows:
        rows.append(
            SummaryRowOut(
                participant_id=r.participant_id,
                user=_to_user_ref_out(r.user),
                group_number=r.group_number,
                category=r.category,
                blocks=[SummaryRowBlockOut(block_id=block_identity(b.block_id), name=b.name) for b in r.blocks],
                is_master=r.is_master,
                is_archived=r.is_archived,
                source_scores=[
                    SummaryRowSourceScoreOut(
                        source_kind=ss.source_kind,
                        source_id=ss.source_id,
                        title=ss.title,
                        score=ss.score,
                    )
                    for ss in r.source_scores
                ],
                total_score=r.total_score,
                evaluated_task_count=r.evaluated_task_count,
                rank=r.rank,
                previous_rank=r.previous_rank,
                decisions=r.decisions,
                previous_decisions=r.previous_decisions,
            )
        )
    return SeasonSummaryOut(
        season_id=s.season_id,
        state=s.state,
        version=s.version,
        approved_at=s.approved_at,
        rows=rows,
        capabilities=s.capabilities,
    )


def _to_file_ref_out(f) -> FileRefOut:
    return FileRefOut(
        file_id=f.file_id,
        name=f.name,
        mime_type=f.mime_type,
        size_bytes=f.size_bytes,
    )


def _report_owner_titles(reports) -> dict[tuple[str, str], str]:
    """Owner titles for a batch of reports: one query per owner kind (audit EV-06).

    Event and subevent titles are public to approved accounts, like the announcements.
    """
    wanted: dict[str, set[str]] = {"event": set(), "subevent": set()}
    for r in reports:
        if r.owner_kind in wanted:
            wanted[r.owner_kind].add(r.owner_id)
    titles: dict[tuple[str, str], str] = {}
    with db._session() as session:
        for kind, key, title in (
            ("event", database_module.EventORM.event_id, database_module.EventORM.title),
            ("subevent", database_module.SubeventORM.subevent_id, database_module.SubeventORM.title),
        ):
            if wanted[kind]:
                titles.update({(kind, oid): name for oid, name in session.query(key, title).filter(key.in_(wanted[kind])).all()})
    return titles


def _to_report_outs(reports) -> list[ReportOut]:
    titles = _report_owner_titles(reports)
    return [_to_report_out(r, titles.get((r.owner_kind, r.owner_id), "")) for r in reports]


def _to_report_out(r: Report, owner_title: Optional[str] = None) -> ReportOut:
    if owner_title is None:
        owner_title = _report_owner_titles([r]).get((r.owner_kind, r.owner_id), "")
    files = [_to_file_ref_out(f) for f in r.files]
    draft_files = [_to_file_ref_out(f) for f in r.draft_files] if r.draft_files is not None else None
    draft_content = RichTextSchema(format=r.draft_content.format, body=r.draft_content.body) if r.draft_content is not None else None
    return ReportOut(
        report_id=r.report_id,
        owner_kind=r.owner_kind,
        owner_id=r.owner_id,
        report_series_id=r.report_series_id,
        season_id=r.season_id,
        kind=r.kind,
        title=r.title,
        content=RichTextSchema(format=r.content.format, body=r.content.body),
        files=files,
        draft_title=r.draft_title,
        draft_content=draft_content,
        draft_files=draft_files,
        state=r.state,
        published_at=r.published_at,
        published_version=r.published_version,
        revision=r.revision,
        capabilities=r.capabilities,
        owner_title=owner_title,
    )


def _to_report_version_out(rv: ReportVersion) -> ReportVersionOut:
    files = [_to_file_ref_out(f) for f in rv.files]
    pub = _to_user_ref_out(rv.published_by) if rv.published_by else None
    return ReportVersionOut(
        report_id=rv.report_id,
        version=rv.version,
        title=rv.title,
        content=RichTextSchema(format=rv.content.format, body=rv.content.body),
        files=files,
        published_at=rv.published_at,
        published_by=pub,
    )




# ── Seasons ──

@router.get("/seasons", response_model=Page[SeasonOut])
def list_seasons(cur: User = Depends(get_current_user)):
    return Page(items=[_to_season_out(s) for s in db.get_seasons()])


@router.get("/seasons/current", response_model=SeasonOut)
def get_current_season(cur: User = Depends(get_current_user)):
    s = db.get_current_season()
    if not s:
        raise HTTPException(404, "No current season")
    return _to_season_out(s)


@router.get("/seasons/{season_id}", response_model=SeasonOut)
def get_season(season_id: str, cur: User = Depends(get_current_user)):
    s = db.get_season(season_id)
    if not s:
        raise HTTPException(404, "Season not found")
    return _to_season_out(s)


@router.post("/seasons", response_model=SeasonOut)
def create_season(payload: SeasonIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "season.create"):
        raise HTTPException(403, "Only the chair can create seasons")
    s = db.create_season(payload.title, payload.type, payload.starts_at, payload.ends_at)
    return _to_season_out(s)


@router.patch("/seasons/{season_id}", response_model=SeasonOut)
def patch_season(season_id: str, payload: SeasonPatchIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "season.edit"):
        raise HTTPException(403, "Only the chair can modify seasons")
    s = db.patch_season(season_id, payload.expected_revision, payload.title, payload.starts_at, payload.ends_at, payload.reason)
    return _to_season_out(s)


@router.post("/seasons/{season_id}/open", response_model=SeasonOut)
def open_season(season_id: str, payload: SeasonRevisionIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "season.open"):
        raise HTTPException(403, "Only the chair can open a season")
    s = db.open_season(season_id, payload.expected_revision)
    return _to_season_out(s)


@router.post("/seasons/{season_id}/begin-summary", response_model=SeasonOut)
def begin_summary(season_id: str, payload: SeasonRevisionIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "season.begin_summary"):
        raise HTTPException(403, "Only the chair can begin summary on a season")
    s = db.begin_summary_season(season_id, payload.expected_revision)
    return _to_season_out(s)


@router.post("/seasons/{season_id}/close")
def close_season(season_id: str, payload: SeasonRevisionIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "season.close"):
        raise HTTPException(403, "Only the chair can close a season")
    s, summary = db.close_season(season_id, payload.expected_revision)
    return {"season": _to_season_out(s), "summary": _to_season_summary_out(summary)}


# ── Report Series ──

@router.get("/report-series", response_model=Page[ReportSeriesOut])
def list_report_series(series_id: Optional[str] = None, cur: User = Depends(get_current_user)):
    """`series_id` narrows the list to that one series (empty when it is not readable),
    so a report page can ask about its own history without the whole catalogue."""
    from report_access import series_reader
    with db._session() as session:
        items=[r for r in db.list_report_series() if (series_id is None or r.series_id==series_id)
               and series_reader(session,r.series_id,cur.user_id)]
        return Page(items=[ReportSeriesOut(series_id=r.series_id,owner_kind=r.owner_kind,title=r.title,parent_series_id=r.parent_series_id) for r in items])


@router.get("/report-series/continuable", response_model=Page[ContinuableSeriesOut])
def list_continuable_series(parent_event_id: Optional[str] = None, cur: User = Depends(get_current_user)):
    """The series a new event (or a new subevent of `parent_event_id`) may continue,
    each with its latest instance, in one read instead of /report-series, /events,
    /seasons and /events/{id}/subevents of every earlier instance (PB-11)."""
    from report_access import continuable
    items = continuable(cur.user_id, parent_event_id)
    if items is None:
        raise HTTPException(404, "Event not found")
    return Page(items=items)


# ── Events ──

@router.get("/events", response_model=Page[EventOut])
def list_events(season_id: Optional[str] = None, include_deputies: bool = False, cur: User = Depends(get_current_user)):
    out = Page(items=[_to_event_out(ev) for ev in db.list_events(season_id=season_id)])
    return _include_deputies(out) if include_deputies else out


@router.post("/events", response_model=EventOut)
def create_event(payload: EventCreateIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "event.create"):
        raise HTTPException(403, "Only the chair and deputies can create events")
    ev = db.create_event(
        payload.season_id,
        payload.title,
        _to_rich_text_body(payload.description),
        payload.starts_at,
        payload.ends_at,
        payload.report_series_id,
        all_day=payload.all_day,
    )
    return _to_event_out(ev)


@router.get("/events/{event_id}", response_model=EventOut)
def get_event(event_id: str, include_deputies: bool = False, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    return _include_deputies(_to_event_out(ev)) if include_deputies else _to_event_out(ev)


@router.patch("/events/{event_id}", response_model=EventOut)
def patch_event(event_id: str, payload: EventPatchIn, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    if not access.allowed(cur.user_id, "event.edit", "event", event_id):
        raise HTTPException(403, "Forbidden")
    desc = _to_rich_text_body(payload.description) if payload.description is not None else None
    updated = db.patch_event(
        event_id,
        payload.expected_revision,
        payload.title,
        desc,
        payload.starts_at,
        payload.ends_at,
        clear_starts_at="starts_at" in payload.model_fields_set and payload.starts_at is None,
        clear_ends_at="ends_at" in payload.model_fields_set and payload.ends_at is None,
        all_day=payload.all_day,
    )
    return _to_event_out(updated)


@router.post("/events/{event_id}/copy", response_model=EventCopyOut)
def copy_event(event_id: str, payload: EventCopyIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "event.create"):
        raise HTTPException(403, "Only the chair and deputies can copy events")
    new_ev, new_subs = db.copy_event_structure(
        event_id,
        payload.season_id,
        payload.title,
        payload.starts_at,
        payload.ends_at,
    )
    return EventCopyOut(
        event=_to_event_out(new_ev),
        subevents=[_to_subevent_out(s) for s in new_subs],
    )


# ── Subevents ──

@router.post("/events/{event_id}/subevents", response_model=SubeventOut)
def create_subevent(event_id: str, payload: SubeventCreateIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "event.create_subevent", "event", event_id):
        raise HTTPException(403, "Only the chair and deputies or event leaders/deputies can create subevents")
    sub = db.create_subevent(
        event_id,
        payload.title,
        _to_rich_text_body(payload.description),
        payload.report_series_id,
        starts_at=payload.starts_at, ends_at=payload.ends_at, all_day=payload.all_day,
        announcement=_to_rich_text_body(payload.announcement),
        queue_name=payload.queue_name, queue_key=payload.queue_key, responsible_user_id=payload.responsible_user_id,
    )
    return _to_subevent_out(sub)


@router.get("/events/{event_id}/subevents", response_model=Page[SubeventOut])
def list_subevents(event_id: str, include_deputies: bool = False, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    out = Page(items=[_to_subevent_out(s) for s in db.list_subevents(event_id)])
    return _include_deputies(out) if include_deputies else out


@router.get("/subevents/{subevent_id}", response_model=SubeventOut)
def get_subevent(subevent_id: str, include_deputies: bool = False, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    return _include_deputies(_to_subevent_out(sub)) if include_deputies else _to_subevent_out(sub)


@router.patch("/subevents/{subevent_id}", response_model=SubeventOut)
def patch_subevent(subevent_id: str, payload: SubeventPatchIn, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.edit", "subevent", subevent_id):
        raise HTTPException(403, "Forbidden")
    desc = _to_rich_text_body(payload.description) if payload.description is not None else None
    updated = db.patch_subevent(subevent_id, payload.expected_revision, payload.title, desc,
        starts_at=payload.starts_at, ends_at=payload.ends_at, all_day=payload.all_day,
        announcement=_to_rich_text_body(payload.announcement) if payload.announcement is not None else None,
        supplied=payload.model_fields_set)
    return _to_subevent_out(updated)


# ── Leaders, Deputies, Organizers ──

@router.put("/events/{event_id}/leaders", response_model=EventOut)
def set_event_leaders(event_id: str, payload: UserIdsIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "event.manage_leaders", "event", event_id):
        raise HTTPException(403, "Only the chair and deputies can assign event leaders")
    ev = db.set_event_leaders(event_id, payload.user_ids, payload.expected_revision)
    return _to_event_out(ev)


@router.put("/subevents/{subevent_id}/leaders", response_model=SubeventOut)
def set_subevent_leaders(subevent_id: str, payload: UserIdsIn, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.manage_leaders", "subevent", subevent_id):
        raise HTTPException(403, "Only the chair and deputies or event leaders/deputies can assign subevent leaders")
    updated = db.set_subevent_leaders(subevent_id, payload.user_ids, payload.expected_revision)
    return _to_subevent_out(updated)


@router.put("/subevents/{subevent_id}/organizers", response_model=SubeventOut)
def set_subevent_organizers(subevent_id: str, payload: UserIdsIn, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.manage_organizers", "subevent", subevent_id):
        raise HTTPException(403, "Only the chair and deputies or event leaders/deputies can assign subevent organizers")
    updated = db.set_subevent_organizers(subevent_id, payload.user_ids, payload.expected_revision)
    return _to_subevent_out(updated)


@router.put("/blocks/{block_id}/leader", response_model=BlockOut)
def set_block_leader(block_id: str, payload: BlockLeaderIn, cur: User = Depends(get_current_user)):
    if not access.allowed(cur.user_id, "block.manage_leader"):
        raise HTTPException(403, "Only the chair and deputies can assign block master")
    from membership import legacy_name,meta_for,version,get_card
    name=legacy_name(block_id)
    with db._session() as session:
        meta=meta_for(session,name)
        version(meta,payload.expected_revision)
        db.set_block_leader(name, payload.user_id, actor_user_id=cur.user_id)
        meta.revision+=1
        session.commit()
    return get_card(block_id,cur.user_id)


@router.put("/role-assignments/{role_assignment_id}/deputies", response_model=LeaderOut)
def set_deputies(role_assignment_id: str, payload: UserIdsIn, cur: User = Depends(get_current_user)):
    with db._session() as session:
        assignment = session.get(database_module.RoleAssignmentORM, role_assignment_id)
        if not assignment:
            raise HTTPException(404, "Role assignment not found")
        kind, scope_id, holder = assignment.scope_kind, assignment.scope_id, assignment.user_id
        if kind == "subevent" and not session.get(database_module.SubeventORM, scope_id):
            raise HTTPException(404, "Subevent not found")
        if not access.can_set_deputies(cur.user_id, kind, scope_id, holder):
            raise HTTPException(403, {
                "block": "Only the chair and deputies or block master can assign block deputies",
                "event": "Only the chair and deputies can assign event leader deputies",
                "subevent": "Only the chair and deputies or parent event leaders/deputies can assign subevent leader deputies",
            }.get(kind, "Forbidden"))
    leader = db.set_deputies(role_assignment_id, payload.user_ids, payload.expected_revision)
    return LeaderOut(
        role_assignment_id=leader.role_assignment_id,
        user=UserRefOut(
            user_id=leader.user.user_id,
            display_name=leader.user.display_name,
            avatar_url=leader.user.avatar_url,
        ),
        deputy_user_ids=leader.deputy_user_ids,
        revision=leader.revision,
        capabilities=access.leader_caps(leader, cur.user_id),
    )


# ── Meetings (Созвоны) ──

@router.get("/events/{event_id}/meeting", response_model=Optional[MeetingOut])
def get_event_meeting(event_id: str, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    if not access.allowed(cur.user_id, "event.meeting.view", "event", event_id):
        raise HTTPException(404, "Meeting not found")  # outside its audience (A-SEC-6)
    m = db.get_meeting("event", event_id)
    # No current announcement is an empty answer; 404 means the event itself (FIX_PLAN 1.3, A-EVT-1).
    return _to_meeting_out(m) if m else None


@router.put("/events/{event_id}/meeting", response_model=MeetingOut)
def set_event_meeting(event_id: str, payload: MeetingIn, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    if not access.allowed(cur.user_id, "event.meeting.edit", "event", event_id):
        raise HTTPException(403, "Forbidden")
    m = db.set_meeting("event", event_id, payload.title, payload.starts_at, payload.join_url, payload.expected_revision, payload.expected_meeting_id)
    return _to_meeting_out(m)


@router.delete("/events/{event_id}/meeting")
def delete_event_meeting(event_id: str, payload: MeetingDeleteIn, cur: User = Depends(get_current_user)):
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    if not access.allowed(cur.user_id, "event.meeting.edit", "event", event_id):
        raise HTTPException(403, "Forbidden")
    db.delete_meeting("event", event_id, payload.expected_revision, payload.expected_meeting_id)
    return {"status": "deleted"}


class TeamMeetingOut(BaseModel):
    subevent_id: str
    subevent_title: str
    meeting: MeetingOut


@router.get("/events/{event_id}/meetings", response_model=Page[TeamMeetingOut])
def list_event_team_meetings(event_id: str, cur: User = Depends(get_current_user)):
    """The event's child-team announcements the actor may read, in one request.

    Each team follows exactly GET /subevents/{id}/meeting: working access and
    meeting audience; a closed season has no current announcements.
    """
    ev = db.get_event(event_id)
    if not ev:
        raise HTTPException(404, "Event not found")
    team = database_module.SubeventORM
    with db._session() as session:
        teams = session.query(team.subevent_id, team.title).filter(team.event_id == event_id).all()
    items = []
    for subevent_id, title in teams:
        if not access.allowed(cur.user_id, "subevent.view", "subevent", subevent_id):
            continue
        if not access.allowed(cur.user_id, "subevent.meeting.view", "subevent", subevent_id):
            continue
        m = db.get_meeting("subevent", subevent_id)
        if m:
            items.append(TeamMeetingOut(subevent_id=subevent_id, subevent_title=title, meeting=_to_meeting_out(m)))
    items.sort(key=lambda item: (item.meeting.starts_at, item.subevent_id))
    return Page(items=items)


@router.get("/subevents/{subevent_id}/meeting", response_model=Optional[MeetingOut])
def get_subevent_meeting(subevent_id: str, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.view", "subevent", subevent_id):
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.meeting.view", "subevent", subevent_id):
        raise HTTPException(404, "Meeting not found")  # outside its audience (A-SEC-6)
    m = db.get_meeting("subevent", subevent_id)
    # No current announcement is an empty answer; 404 means the subevent itself (FIX_PLAN 1.3, A-EVT-1).
    return _to_meeting_out(m) if m else None


@router.put("/subevents/{subevent_id}/meeting", response_model=MeetingOut)
def set_subevent_meeting(subevent_id: str, payload: MeetingIn, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.meeting.edit", "subevent", subevent_id):
        raise HTTPException(403, "Forbidden")
    m = db.set_meeting("subevent", subevent_id, payload.title, payload.starts_at, payload.join_url, payload.expected_revision, payload.expected_meeting_id)
    return _to_meeting_out(m)


@router.delete("/subevents/{subevent_id}/meeting")
def delete_subevent_meeting(subevent_id: str, payload: MeetingDeleteIn, cur: User = Depends(get_current_user)):
    sub = db.get_subevent(subevent_id)
    if not sub:
        raise HTTPException(404, "Subevent not found")
    if not access.allowed(cur.user_id, "subevent.meeting.edit", "subevent", subevent_id):
        raise HTTPException(403, "Forbidden")
    db.delete_meeting("subevent", subevent_id, payload.expected_revision, payload.expected_meeting_id)
    return {"status": "deleted"}


# ── Season Correction ──

@router.post("/season-corrections", response_model=SeasonCorrectionOut)
def correct_season(payload: SeasonCorrectionIn, cur: User = Depends(get_current_user)):
    # The service checks global or task-scoped access inside the write transaction.
    res = db.correct_season(
        payload.object_kind,
        payload.object_id,
        payload.expected_revision,
        payload.target_season_id,
        payload.reason,
        cur.user_id,
    )
    return SeasonCorrectionOut(
        object_kind=res.object_kind,
        object_id=res.object_id,
        source_season_id=res.source_season_id,
        target_season_id=res.target_season_id,
        revision=res.revision,
    )


# ═══════════════════════════════════════════════════════════
#  BE-03: TASKS & ASSIGNMENTS ENDPOINTS
# ═══════════════════════════════════════════════════════════

import task_chat
task_chat.register_routes(router)


@router.get("/task-queues")
def task_queue_catalog(cursor: Optional[str] = None,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.catalog(cur.user_id,cursor)


@router.post("/task-queues")
def create_task_queue(payload: TaskQueueCreateIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.create(cur.user_id,**payload.model_dump())


@router.get("/task-queues/create-access")
def task_queue_create_access(cur: User = Depends(get_current_user)):
    """can_create_task: some catalogue queue offers create_task to the reader."""
    from task_queues import create_access
    return create_access(cur.user_id)


@router.get("/task-queues/first-task")
def first_task_context(scope_kind: Literal["block", "subevent", "event", "chair"],
                       scope_id: str = Query(min_length=1), cur: User = Depends(get_current_user)):
    from task_queues import first_task_context
    return first_task_context(cur.user_id, scope_kind, scope_id)


@router.get("/task-queues/{queue_id}")
def get_task_queue(queue_id: str,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.get(queue_id,cur.user_id)


@router.patch("/task-queues/{queue_id}")
def patch_task_queue(queue_id: str,payload: TaskQueuePatchIn,cur: User = Depends(get_current_user)):
    import task_queues
    values=payload.model_dump(exclude_unset=True)
    if any(v is None for k,v in values.items() if k!='expected_revision'):raise InvalidInput("Queue fields cannot be null")
    return task_queues.patch(queue_id,cur.user_id,**values)


@router.delete("/task-queues/{queue_id}")
def delete_task_queue(queue_id: str,payload: SeasonRevisionIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.delete(queue_id,cur.user_id,payload.expected_revision)


@router.post("/task-queues/{queue_id}/access-requests")
def request_task_queue_access(queue_id: str,payload: TaskQueueRequestIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.request_access(queue_id,cur.user_id,payload.message)


@router.get("/task-queues/{queue_id}/access-requests")
def list_task_queue_requests(queue_id: str,cursor: Optional[str] = None,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.requests(queue_id,cur.user_id,cursor)


@router.post("/task-queues/{queue_id}/access-requests/{request_id}/approve")
def approve_task_queue_request(queue_id: str,request_id: str,payload: TaskQueueDecisionIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.decide(queue_id,request_id,cur.user_id,payload.expected_revision,True)


@router.post("/task-queues/{queue_id}/access-requests/{request_id}/reject")
def reject_task_queue_request(queue_id: str,request_id: str,payload: TaskQueueDecisionIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.decide(queue_id,request_id,cur.user_id,payload.expected_revision,False)


@router.post("/task-queues/{queue_id}/members/{user_id}/revoke")
def revoke_task_queue_member(queue_id: str,user_id: int,payload: TaskQueueDecisionIn,cur: User = Depends(get_current_user)):
    import task_queues
    return task_queues.revoke(queue_id,user_id,cur.user_id,payload.expected_revision)


@router.post("/tasks", response_model=TaskPublicOut)
def create_task(payload: TaskCreateIn, cur: User = Depends(get_current_user)):
    from tracker_status import BACKLOG
    if payload.task_type == BACKLOG and payload.chat_announcement and payload.chat_announcement.enabled:
        raise InvalidInput("Backlogs cannot announce work assignments", "backlog_work_fields")
    desc_body = _to_rich_text_body(payload.description)
    scope_kind = (payload.scope or {}).get("kind", "")
    scope_id = (payload.scope or {}).get("id", "")
    if scope_kind=="block":
        from membership import legacy_name
        scope_id=legacy_name(scope_id)
    crit_dict = payload.criteria.model_dump()
    assignees = [a.model_dump() for a in payload.assignees]
    import request_keys
    request_hash = request_keys.digest(payload)
    with db.atomic(), db._session() as session:
        first = request_keys.previous(session, database_module.TaskORM, "created_by_user_id", cur.user_id, payload.idempotency_key, request_hash)
        if first:
            return get_task(first.task_id, cur)
        t = db.create_task(
            season_id=payload.season_id,
            scope_kind=scope_kind,
            scope_id=scope_id,
            title=payload.title,
            description=desc_body,
            deadline_at=payload.deadline_at,
            criteria_dict=crit_dict,
            assignees=assignees,
            created_by_user_id=cur.user_id,queue_id=payload.queue_id,parent_task_id=payload.parent_task_id,
            watcher_user_ids=payload.watcher_user_ids,file_ids=payload.file_ids,
            deadline_all_day=payload.deadline_all_day,historical_entry=payload.historical_entry,
            planning=dict(task_type=payload.task_type,priority=payload.priority,
                starts_at=payload.starts_at,starts_all_day=payload.starts_all_day,
                checklist=[item.model_dump() for item in payload.checklist]),
        )
        if payload.initial_link:
            from tracker_stage2 import add_link
            link = payload.initial_link
            add_link(link.source_task_id, cur.user_id, link.expected_revision, t.task_id, link.kind,
                     build_response=False)
            t = db.get_task(t.task_id, cur.user_id)
        request_keys.remember(session, session.get(database_module.TaskORM, t.task_id), payload.idempotency_key, request_hash)
        announcement = None
        if payload.chat_announcement and payload.chat_announcement.enabled:
            announcement = task_chat.enqueue(session, t.task_id, cur.user_id, payload.chat_announcement,
                                             [a.user_id for a in payload.assignees])
    result = _to_task_public_out(t)
    result.chat_announcement = announcement
    return result


@router.get("/tasks")
def list_tasks(
    queue_id: Optional[str] = None,
    season_id: Optional[str] = None,
    scope_kind: Optional[Literal["block", "subevent", "event", "chair"]] = None,
    scope_id: Optional[str] = None,
    mine: bool = False,
    watching: bool = False,
    live_only: bool = False,
    status: Optional[Literal["open", "in_progress", "completed", "closed", "assigned", "help_required", "submitted", "accepted", "needs_revision", "not_completed", "cancelled"]] = None,
    q: str = Query("", max_length=200),
    unfinished: bool = False,
    overdue: bool = False,
    assignee_user_id: Optional[int] = None,
    task_type: Optional[TaskType] = None,
    priority: Optional[Literal["low", "normal", "high", "urgent"]] = None,
    favorite: bool = False,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    sort: Literal["deadline", "updated", "created", "priority", "starts"] = "deadline",
    order: Literal["asc", "desc"] = "asc",
    cursor: Optional[str] = None,
    limit: int = Query(20,ge=1,le=100),
    include_facets: bool = True,
    exclude_kkr_control: bool = False,
    cur: User = Depends(get_current_user),
):
    from tracker import task_page
    # include_facets=false omits scopes/assignees; GET /tasks/facets returns them alone.
    # exclude_kkr_control=true leaves out managed KKR control epics, which keep no accounting of their own.
    return task_page(cur.user_id, queue_id=queue_id,season_id=season_id, scope_kind=scope_kind,
        scope_id=scope_id, mine=mine, watching=watching, live_only=live_only, status=status, q=q, unfinished=unfinished,
        overdue=overdue, assignee_user_id=assignee_user_id, sort=sort, order=order,
        task_type=task_type,priority=priority,favorite=favorite,date_from=date_from,date_to=date_to,
        cursor=cursor, limit=limit, converter=_to_task_public_out, include_facets=include_facets,
        exclude_kkr_control=exclude_kkr_control)


@router.get("/tasks/facets")
def list_task_facets(
    queue_id: Optional[str] = None,
    season_id: Optional[str] = None,
    scope_kind: Optional[Literal["block", "subevent", "event", "chair"]] = None,
    scope_id: Optional[str] = None,
    cur: User = Depends(get_current_user),
):
    """The authorized scopes/assignees of GET /tasks for the same selection filters."""
    from tracker import task_facets
    return task_facets(cur.user_id, queue_id=queue_id, season_id=season_id, scope_kind=scope_kind, scope_id=scope_id)


@router.get("/tasks/{task_id}", response_model=TaskPublicOut)
def get_task(task_id: str, cur: User = Depends(get_current_user)):
    t = db.get_task(task_id, cur.user_id, allow_key=True)
    if not t:
        raise HTTPException(404, "Task not found")
    result = _to_task_public_out(t)
    result.chat_announcement = task_chat.task_summary(t.task_id, cur.user_id)
    return result


@router.patch("/tasks/{task_id}", response_model=TaskPublicOut)
def patch_task(task_id: str, payload: TaskPatchIn, cur: User = Depends(get_current_user)):
    from tracker_stage2 import patch
    values=payload.model_dump(exclude_unset=True,exclude={"expected_revision"})
    if "description" in values and payload.description is not None:
        values["description"]=_to_rich_text_body(payload.description)
    t=patch(task_id,cur.user_id,payload.expected_revision,values)
    return _to_task_public_out(t)


@router.patch("/tasks/{task_id}/start-date", response_model=TaskPublicOut)
def correct_own_task_start(task_id: str, payload: TaskStartDateIn, cur: User = Depends(get_current_user)):
    from tracker_stage2 import correct_own_task_start as correct_start
    task = correct_start(task_id, cur.user_id, payload.expected_revision, payload.starts_at,
                         payload.starts_all_day, payload.reason)
    result = _to_task_public_out(task)
    result.chat_announcement = task_chat.task_summary(task.task_id, cur.user_id)
    return result


@router.get("/tasks/{task_id}/move-targets", response_model=list[TaskMoveTargetOut])
def task_move_targets(task_id: str, cur: User = Depends(get_current_user)):
    from task_moves import destinations
    return destinations(task_id, cur.user_id)


@router.post("/tasks/{task_id}/move", response_model=TaskPublicOut)
def move_task(task_id: str, payload: TaskMoveIn, cur: User = Depends(get_current_user)):
    from task_moves import move
    result = _to_task_public_out(move(task_id, cur.user_id, payload.queue_id, payload.expected_revision, payload.reason))
    result.chat_announcement = task_chat.task_summary(task_id, cur.user_id)
    return result


@router.post("/tasks/{task_id}/links", response_model=TaskPublicOut)
def add_task_link(task_id: str,payload: TaskLinkIn,cur: User = Depends(get_current_user)):
    from tracker_stage2 import add_link
    return _to_task_public_out(add_link(task_id,cur.user_id,payload.expected_revision,payload.target_task_id,payload.kind))


@router.delete("/tasks/{task_id}/links/{link_id}", response_model=TaskPublicOut)
def remove_task_link(task_id: str,link_id: str,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from tracker_stage2 import remove_link
    return _to_task_public_out(remove_link(task_id,cur.user_id,payload.expected_revision,link_id))


@router.patch("/tasks/{task_id}/relations", response_model=TaskPublicOut)
def change_task_relation(task_id: str, payload: TaskRelationChangeIn, cur: User = Depends(get_current_user)):
    from tracker_stage2 import change_relation
    if (payload.relation == "link") != bool(payload.link_id):
        raise InvalidInput("A link ID is required for a task link")
    return _to_task_public_out(change_relation(task_id, cur.user_id, payload.expected_revision,
        payload.target_task_id, payload.relation, payload.link_id, payload.kind))


@router.post("/tasks/{task_id}/favorite", response_model=TaskPublicOut)
def favorite_task(task_id: str,payload: TaskFavoriteIn,cur: User = Depends(get_current_user)):
    from tracker_stage2 import set_favorite
    return _to_task_public_out(set_favorite(task_id,cur.user_id,payload.favorite))


@router.post("/tasks/{task_id}/checklist/{item_id}/toggle", response_model=TaskPublicOut)
def toggle_task_checklist(task_id: str,item_id: str,payload: TaskChecklistToggleIn,cur: User = Depends(get_current_user)):
    from tracker_stage2 import toggle_checklist
    return _to_task_public_out(toggle_checklist(task_id,item_id,cur.user_id,payload.expected_revision,payload.checked))


@router.post("/tasks/{task_id}/take", response_model=TaskPublicOut)
def take_task(task_id: str,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from task_roster import change
    return _to_task_public_out(change(task_id,cur.user_id,payload.expected_revision,"take"))


@router.post("/tasks/{task_id}/join", response_model=TaskPublicOut)
def join_task(task_id: str,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from task_roster import change
    return _to_task_public_out(change(task_id,cur.user_id,payload.expected_revision,"join"))


@router.post("/tasks/{task_id}/watch", response_model=TaskPublicOut)
def watch_task(task_id: str,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from task_roster import change
    return _to_task_public_out(change(task_id,cur.user_id,payload.expected_revision,"watch"))


@router.post("/tasks/{task_id}/unwatch", response_model=TaskPublicOut)
def unwatch_task(task_id: str,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from task_roster import change
    return _to_task_public_out(change(task_id,cur.user_id,payload.expected_revision,"unwatch"))


@router.post("/tasks/{task_id}/assignees/{user_id}/remove", response_model=TaskPublicOut)
def remove_task_assignee(task_id: str,user_id: int,payload: TaskRosterIn,cur: User = Depends(get_current_user)):
    from task_roster import change
    return _to_task_public_out(change(task_id,cur.user_id,payload.expected_revision,"remove",user_id))


@router.post("/tasks/{task_id}/submit-result", response_model=TaskPublicOut)
def submit_task_result(task_id: str,payload: TaskResultIn,cur: User = Depends(get_current_user)):
    from tracker import change_status
    return _to_task_public_out(change_status(task_id,cur.user_id,payload.expected_revision,"submitted",
        text=_to_rich_text_body(payload.text),links=payload.links,file_ids=payload.file_ids,require_result=True))


@router.post("/tasks/{task_id}/status", response_model=TaskPublicOut)
def task_status(task_id: str, payload: TaskStatusIn, cur: User = Depends(get_current_user)):
    from tracker import change_status
    result = change_status(task_id, cur.user_id, payload.expected_revision, payload.status,
        text=_to_rich_text_body(payload.text), links=payload.links, file_ids=payload.file_ids,
        message=_to_rich_text_body(payload.message) if payload.message else None,
        evaluation=payload.evaluation, evaluations=[x.model_dump() for x in payload.evaluations],
        review_note=payload.review_note, reason=payload.reason,
        season_id=payload.season_id, season_supplied="season_id" in payload.model_fields_set)
    return _to_task_public_out(result)


@router.get("/tasks/{task_id}/history", response_model=Page[TaskHistoryOut])
def task_history(task_id: str, cur: User = Depends(get_current_user)):
    from tracker import history
    return {"items": history(task_id,cur.user_id), "next_cursor": None}


@router.post("/assignments/{assignment_id}/start", response_model=AssignmentPublicOut)
def start_assignment(assignment_id: str, payload: StartAssignmentIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"in_progress",required_source_status="assigned")
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/request-help", response_model=AssignmentPublicOut)
def request_help_assignment(assignment_id: str, payload: RequestHelpIn, cur: User = Depends(get_current_user)):
    msg = _to_rich_text_body(payload.message) if payload.message else None
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"help_required",message=msg)
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/resume", response_model=AssignmentPublicOut)
def resume_assignment(assignment_id: str, payload: ResumeAssignmentIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"in_progress",required_source_status="help_required")
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/submit", response_model=AssignmentPublicOut)
def submit_assignment(assignment_id: str, payload: SubmitAssignmentIn, cur: User = Depends(get_current_user)):
    text_body = _to_rich_text_body(payload.text)
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"submitted",text=text_body,links=payload.links,file_ids=payload.file_ids)
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/accept", response_model=AssignmentPublicOut)
def accept_assignment(assignment_id: str, payload: AcceptAssignmentIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"accepted",evaluation=payload.evaluation,review_note=payload.review_note)
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/request-revision", response_model=AssignmentPublicOut)
def request_revision_assignment(assignment_id: str, payload: RequestRevisionIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"needs_revision",reason=payload.review_note)
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/not-complete", response_model=AssignmentPublicOut)
def not_complete_assignment(assignment_id: str, payload: NotCompleteAssignmentIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"not_completed",evaluation=payload.evaluation,reason=payload.reason)
    return _to_assignment_public_out(a)


@router.post("/assignments/{assignment_id}/cancel", response_model=AssignmentPublicOut)
def cancel_assignment(assignment_id: str, payload: CancelAssignmentIn, cur: User = Depends(get_current_user)):
    from tracker import legacy_command
    a = legacy_command(assignment_id,cur.user_id,payload.expected_revision,"cancelled",reason=payload.reason)
    return _to_assignment_public_out(a)


@router.get("/assignments/unresolved")
def list_unresolved_assignments(
    season_id: Optional[str] = None,
    scope_kind: Optional[str] = None,
    scope_id: Optional[str] = None,
    orphaned_only: bool = False,
    cursor: Optional[str] = None,
    limit: Optional[int] = Query(None, ge=1, le=100),
    include_total: bool = False,
    cur: User = Depends(get_current_user),
):
    if not access.allowed(cur.user_id, "queue.view"):
        raise HTTPException(403, "Forbidden: unresolved assignments are for area leaders")
    # The keyset page is chosen over the authorized lightweight selection; only its
    # rows are converted (the same key and cursor as before).
    pages = []
    def select(rows):
        pages.append((len(rows), cursor_page(rows, lambda u: (u.deadline_at or "", u.assignment_id), cursor, limit=limit)))
        return pages[0][1].items
    items = db.list_unresolved_assignments(
        season_id=season_id,
        scope_kind=scope_kind,
        scope_id=scope_id,
        orphaned_only=orphaned_only,
        current_user_id=cur.user_id,
        select=select,
    )
    total, page = pages[0]
    # The page's task statuses in one query, so the list names each task's state.
    from tracker_status import public_status
    from database import TaskTrackerORM
    task_ids = list({u.task_id for u in items})
    with db._session() as session:
        statuses = {task_id: public_status(status) for task_id, status in session.query(TaskTrackerORM.task_id, TaskTrackerORM.status).filter(TaskTrackerORM.task_id.in_(task_ids))} if task_ids else {}
    result = {
        "next_cursor": page.next_cursor,
        "items": [
            UnresolvedAssignmentOut(
                assignment=_to_assignment_public_out(u.assignment),
                task_id=u.task_id,
                task_title=u.task_title,
                season_id=u.season_id,
                scope=membership.scope_out(u.scope),
                deadline_at=u.deadline_at,
                task_status=statuses.get(u.task_id, "open"),
                **membership.scope_display(u.scope),
            )
            for u in items
        ]
    }
    if include_total:
        result["total"] = total
    return result


@router.post("/assignments/{assignment_id}/reassign", response_model=ReassignAssignmentOut)
def reassign_assignment(assignment_id: str, payload: ReassignAssignmentIn, cur: User = Depends(get_current_user)):
    old_dc, new_dc = db.reassign_assignment(
        assignment_id=assignment_id,
        expected_revision=payload.expected_revision,
        new_assignee_user_id=payload.new_assignee_user_id,
        hours=payload.hours,
        previous_outcome=payload.previous_outcome,
        evaluation=payload.evaluation,
        reason=payload.reason,
        manager_user_id=cur.user_id,
    )
    return ReassignAssignmentOut(
        previous_assignment=_to_assignment_public_out(old_dc),
        assignment=_to_assignment_public_out(new_dc),
    )


# ── Assessment Inputs ──

@router.get("/tasks/{task_id}/assessment-inputs", response_model=TaskInputsOut)
def get_task_assessment_inputs(task_id: str, cur: User = Depends(get_current_user)):
    t = db.get_task_assessment_inputs(task_id, cur.user_id)
    return _to_task_inputs_out(t)


@router.patch("/tasks/{task_id}/assessment-inputs", response_model=TaskInputsOut)
def patch_task_assessment_inputs(task_id: str, payload: TaskInputsPatchIn, cur: User = Depends(get_current_user)):
    crit = payload.criteria.model_dump() if payload.criteria else None
    t = db.patch_task_assessment_inputs(
        task_id=task_id,
        expected_revision=payload.expected_revision,
        reason=payload.reason,
        assigned_at=payload.assigned_at,
        starts_at=payload.starts_at,
        starts_all_day=payload.starts_all_day,
        clear_starts_at="starts_at" in payload.model_fields_set and payload.starts_at is None,
        expected_public_revision=payload.expected_public_revision,
        deadline_at=payload.deadline_at,
        deadline_all_day=payload.deadline_all_day,
        criteria=crit,
        user_id=cur.user_id,
    )
    return _to_task_inputs_out(t)


@router.get("/assignments/{assignment_id}/assessment-inputs", response_model=AssessmentInputsOut)
def get_assignment_assessment_inputs(assignment_id: str, cur: User = Depends(get_current_user)):
    a = db.get_assignment_assessment_inputs(assignment_id, cur.user_id)
    return _to_assessment_inputs_out(a)


@router.patch("/assignments/{assignment_id}/assessment-inputs", response_model=AssessmentInputsOut)
def patch_assignment_assessment_inputs(assignment_id: str, payload: AssignmentInputsPatchIn, cur: User = Depends(get_current_user)):
    a = db.patch_assignment_assessment_inputs(
        assignment_id=assignment_id,
        expected_revision=payload.expected_revision,
        reason=payload.reason,
        hours=payload.hours,
        evaluation=payload.evaluation,
        effective_completed_at=payload.effective_completed_at,
        user_id=cur.user_id,
    )
    if payload.template_selection:
        from profile_features import capture_template_use
        with db._session() as session:
            capture_template_use(session, cur.user_id, payload.template_selection, "assessment", assignment_id,
                                 dict(hours=a.hours, evaluation=a.evaluation, effective_completed_at=a.effective_completed_at))
    return _to_assessment_inputs_out(a)


@router.post("/assessment-inputs/bulk-hours", response_model=BulkHoursOut)
def bulk_hours(payload: BulkHoursIn, cur: User = Depends(get_current_user)):
    items = db.bulk_hours(
        items=[i.model_dump() for i in payload.items],
        hours=payload.hours,
        reason=payload.reason,
        user_id=cur.user_id,
    )
    return BulkHoursOut(items=[_to_assessment_inputs_out(i) for i in items])


# ── Assessments ──

@router.get("/assessments")
def list_assessments(
    season_id: Optional[str] = None,
    source_kind: Optional[str] = None,
    source_id: Optional[str] = None,
    participant_id: Optional[str] = None,
    user_id: Optional[int] = None,
    cursor: Optional[str] = None,
    include_task_ids: bool = False,
    cur: User = Depends(get_current_user),
):
    items = db.list_assessments(
        current_user_id=cur.user_id,
        season_id=season_id,
        source_kind=source_kind,
        source_id=membership.source_storage_id(source_id),
        participant_id=participant_id,
        user_id=user_id,
    )
    page = cursor_page(items, lambda c: (c.created_at, c.contribution_id), cursor, descending=True)
    out = [_to_calculated_contribution_out(c) for c in page.items]
    if include_task_ids:
        # assignment_inputs.task_id: the task when the actor may open it, else null.
        from task_queues import assignment_task_ids
        tasks = assignment_task_ids(cur.user_id, [c.assignment_inputs.assignment_id for c in out if c.assignment_inputs])
        out = [c.model_dump(mode="json", by_alias=True) for c in out]
        for c in out:
            if c["assignment_inputs"]:
                c["assignment_inputs"]["task_id"] = tasks.get(c["assignment_inputs"]["assignment_id"])
    return {"items": out, "next_cursor": page.next_cursor}


# ── Merits & Volunteers ──

@router.get("/merits")
def list_merits(
    season_id: Optional[str] = None,
    source_kind: Optional[str] = None,
    event_id: Optional[str] = None,
    cur: User = Depends(get_current_user),
):
    items = db.list_merits(
        current_user_id=cur.user_id,
        season_id=season_id,
        source_kind=source_kind,
        event_id=event_id,
    )
    return {"items": [_to_merit_out(m) for m in items], "next_cursor": None}


@router.get("/merits/contexts")
def list_merit_contexts(season_id: Optional[str] = None, cur: User = Depends(get_current_user)):
    """Blocks, events and subevents with their merit capabilities for the merit forms."""
    from merit_rules import contexts
    return contexts(cur.user_id, season_id)


# Registered before /merits/{merit_id}, which would take "history" for an id.
@router.get("/merits/history", response_model=MeritJournalPageOut)
def merit_journal(
    season_id: str,
    scope_kind: Optional[MeritTeamKind] = None,
    scope_id: Optional[str] = None,
    user_id: Optional[int] = None,
    cursor: Optional[str] = None,
    limit: int = Query(30, ge=1, le=100),
    cur: User = Depends(get_current_user),
):
    """The season journal (B9, owner 2026-11-08): every edit of the merit records GET /merits
    lists for the reader, newest first, each entry as GET /history shows it for its record.
    `scope_kind`/`scope_id` keep one team's records (the chair has no id, a block is its stable
    id); `user_id` keeps what changed for that recipient. `total` and `records` count every
    page: the entries and the distinct records among them."""
    if (scope_id is None) != (scope_kind in (None, "chair")):
        raise InvalidInput("scope_id names the block, event or subevent of scope_kind; the chair has none")
    from history import merit_journal as journal
    with db._session() as session:
        items = journal(session, cur.user_id, season_id, scope_kind, scope_id, user_id)
    page = cursor_page(items, lambda item: (item["entry"]["created_at"], item["entry"]["id"]), cursor,
                       descending=True, limit=limit)
    return MeritJournalPageOut(items=page.items, next_cursor=page.next_cursor, total=len(items),
                               records=len({item["merit"]["merit_id"] for item in items}))


@router.post("/merits", response_model=MeritOut)
def create_merit(payload: MeritCreateIn, cur: User = Depends(get_current_user)):
    data=payload.model_dump()
    selection = data.pop("template_selection", None)
    if (data.get("scope") or {}).get("kind")=="block":
        data["scope"]["id"]=membership.legacy_name(data["scope"]["id"])
    m = db.create_merit(data, cur.user_id)
    if selection:
        from profile_features import capture_template_use
        with db._session() as session:
            capture_template_use(session, cur.user_id, selection, "merit", m.merit_id, data)
    return _to_merit_out(m)


@router.get("/merits/{merit_id}", response_model=MeritOut)
def get_merit(merit_id: str, cur: User = Depends(get_current_user)):
    m = db.get_merit(merit_id, cur.user_id)
    return _to_merit_out(m)


@router.patch("/merits/{merit_id}", response_model=MeritOut)
def patch_merit(merit_id: str, payload: MeritPatchIn, cur: User = Depends(get_current_user)):
    vals = payload.model_dump(exclude_unset=True)
    selection = vals.pop("template_selection", None)
    vals.pop("expected_revision", None)
    vals.pop("reason", None)
    m = db.patch_merit(
        merit_id=merit_id,
        expected_revision=payload.expected_revision,
        values=vals,
        reason=payload.reason,
        user_id=cur.user_id,
    )
    if selection:
        from profile_features import capture_template_use
        with db._session() as session:
            capture_template_use(session, cur.user_id, selection, "merit", merit_id, vals)
    return _to_merit_out(m)


# ── Master Bonuses ──

@router.get("/seasons/{season_id}/master-bonuses")
def list_master_bonuses(season_id: str, block_id: Optional[str] = None, cursor: Optional[str] = None, cur: User = Depends(get_current_user)):
    items = db.list_master_bonuses(season_id=season_id, current_user_id=cur.user_id, block_id=block_id)
    page = cursor_page(items, lambda b: (b.block_id, b.bonus_id), cursor)
    return {"items": [_to_master_bonus_out(b) for b in page.items], "next_cursor": page.next_cursor}


# ── Season Summary ──

@router.get("/seasons/{season_id}/summary", response_model=SeasonSummaryOut)
def get_season_summary(season_id: str, cur: User = Depends(get_current_user)):
    s = db.get_season_summary(season_id, cur.user_id)
    return _to_season_summary_out(s)


@router.get("/seasons/{season_id}/summary.xlsx")
def get_season_summary_xlsx(season_id: str, cur: User = Depends(get_current_user)):
    summary = db.get_season_summary(season_id, cur.user_id)
    contribs = db.list_assessments(cur.user_id, season_id=season_id)
    xlsx_bytes = generate_summary_xlsx(summary, contribs)
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="summary_{season_id}.xlsx"'},
    )


@router.put("/seasons/{season_id}/summary/decisions/{user_id}", response_model=SeasonSummaryOut)
def update_summary_decisions(
    season_id: str,
    user_id: int,
    payload: SummaryDecisionsIn,
    cur: User = Depends(get_current_user),
):
    s = db.update_summary_decisions(
        season_id=season_id,
        target_user_id=user_id,
        decisions=payload.decisions,
        expected_version=payload.expected_version,
        reason=payload.reason,
        user_id=cur.user_id,
        expected_decisions=payload.expected_decisions,
    )
    return _to_season_summary_out(s)


@router.post("/seasons/{season_id}/summary/correct", response_model=SummaryCorrectionOut)
def correct_season_summary(
    season_id: str,
    payload: SummaryCorrectionIn,
    cur: User = Depends(get_current_user),
):
    s = db.correct_season_summary(
        season_id=season_id,
        expected_version=payload.expected_version,
        reason=payload.reason,
        changes=[c.model_dump() for c in payload.changes],
        user_id=cur.user_id,
    )
    # Read acknowledgements in the same request transaction as the command.
    classes = {"task_inputs": database_module.TaskORM, "assessment_inputs": database_module.AssignmentORM, "merit": database_module.MeritORM}
    with db._session() as session:
        objects = [(c, session.get(classes[c.kind], c.id)) for c in payload.changes]
        from tracker import metadata as tracker_metadata

        revisions = [
            dict(
                kind=c.kind,
                id=c.id,
                revision=o.inputs_revision
                if c.kind == "assessment_inputs"
                else tracker_metadata(session, o).assessment_revision
                if c.kind == "task_inputs"
                else o.revision,
            )
            for c, o in objects
        ]
    return {**_to_season_summary_out(s).model_dump(), "applied_revisions": revisions}


# ── Comments ──

@router.get("/tasks/{task_id}/comments", response_model=Page[CommentOut])
def list_task_comments(task_id: str, cur: User = Depends(get_current_user)):
    items = db.list_comments(task_id, cur.user_id)
    from tracker_collaboration import comment_mention_refs
    mentions = comment_mention_refs(items)
    return Page(items=[_to_comment_out(c, mentions.get(c.comment_id)) for c in items])


@router.post("/tasks/{task_id}/comments", response_model=CommentOut)
def create_task_comment(task_id: str, payload: CommentCreateIn, cur: User = Depends(get_current_user)):
    import request_keys
    request_hash = request_keys.digest(payload, task_id)
    with db.atomic():
        with db._session() as session:
            first = request_keys.previous(session, database_module.CommentORM, "author_user_id", cur.user_id, payload.idempotency_key, request_hash)
            if first:
                task = session.get(database_module.TaskORM, task_id)
                if not task or not db.can_read_task(cur.user_id, task, session):
                    raise HTTPException(404, "Task not found")
                if first.deleted_at:
                    raise NotFound("Comment was deleted", "comment_deleted")
                c = database_module._comment_orm_to_dc(session, first, cur.user_id)
        if not first:
            c = db.create_comment(
                task_id=task_id,
                content={"format":"markdown","body":_to_rich_text_body(payload.content)},
                author_user_id=cur.user_id,
                file_ids=payload.file_ids,
            )
            from tracker_collaboration import sync_comment_mentions
            sync_comment_mentions(c.comment_id, cur.user_id, payload.mentioned_user_ids)
            with db._session() as session:
                request_keys.remember(session, session.get(database_module.CommentORM, c.comment_id), payload.idempotency_key, request_hash)
    from tracker_collaboration import comment_mention_refs
    return _to_comment_out(c, comment_mention_refs([c]).get(c.comment_id))


@router.patch("/comments/{comment_id}", response_model=CommentOut)
def patch_comment(comment_id: str, payload: CommentEditIn, cur: User = Depends(get_current_user)):
    with db.atomic():
        c = db.patch_comment(
            comment_id=comment_id,
            expected_revision=payload.expected_revision,
            mentioned_user_ids=tuple(payload.mentioned_user_ids),
            content={"format":"markdown","body":_to_rich_text_body(payload.content)},
            user_id=cur.user_id,
            file_ids=payload.file_ids,
        )
        from tracker_collaboration import sync_comment_mentions
        sync_comment_mentions(c.comment_id, cur.user_id, payload.mentioned_user_ids)
    from tracker_collaboration import comment_mention_refs
    return _to_comment_out(c, comment_mention_refs([c]).get(c.comment_id))


@router.post("/comments/{comment_id}/checklist", response_model=CommentOut)
def toggle_comment_checklist(comment_id: str, payload: CommentChecklistIn, cur: User = Depends(get_current_user)):
    from task_comments import toggle_checklist
    c = toggle_checklist(comment_id, cur.user_id, payload.expected_body, payload.offset, payload.checked)
    from tracker_collaboration import comment_mention_refs
    return _to_comment_out(c, comment_mention_refs([c]).get(c.comment_id))


@router.delete("/comments/{comment_id}", status_code=204)
def delete_comment(comment_id: str, cur: User = Depends(get_current_user)):
    from task_comments import delete
    delete(comment_id, cur.user_id)


# ── Files ──

@router.post("/files/upload-intents", response_model=UploadIntentOut)
def create_upload_intent(payload: UploadIntentIn, cur: User = Depends(get_current_user)):
    fr = db.create_upload_intent(
        owner_kind=payload.owner_kind,
        owner_id=payload.owner_id,
        purpose=payload.purpose,
        name=payload.name,
        mime_type=payload.mime_type,
        size_bytes=payload.size_bytes,
        user_id=cur.user_id,
    )
    return UploadIntentOut(
        file_id=fr.file_id,
        upload_url=__import__("file_access").presign_upload(fr),
        method="PUT",
        headers={"Content-Type": fr.mime_type},
        expires_at=fr.expires_at,
    )


@router.post("/files/{file_id}/complete", response_model=FileRefOut)
def complete_file_upload(file_id: str, cur: User = Depends(get_current_user)):
    from file_access import complete
    return complete(file_id,cur.user_id)


@router.get("/files/{file_id}/download", response_model=FileDownloadOut)
def get_file_download(file_id: str, cur: User = Depends(get_current_user)):
    from file_access import download
    return download(file_id,cur.user_id)


@router.get("/files/{file_id}/content", response_class=Response)
def get_file_content(file_id: str, request: Request, cur: User = Depends(get_file_reader)):
    """The bytes, after the access check of this very request (decision 23, АВ-9)."""
    from file_access import DELIVERY_HEADER, deliver
    return deliver(file_id, cur.user_id, request.headers.get(DELIVERY_HEADER) == "accel")


# ── Reports ──

@router.post("/reports", response_model=ReportOut)
def create_report(payload: ReportCreateIn, cur: User = Depends(get_current_user)):
    content_str = _to_rich_text_body(payload.content)
    r = db.create_report(
        owner_kind=payload.owner_kind,
        owner_id=payload.owner_id,
        kind=payload.kind,
        title=payload.title,
        content=content_str,
        file_ids=payload.file_ids,
        user_id=cur.user_id,
    )
    return _to_report_out(r)


@router.get("/reports", response_model=Page[ReportOut])
def list_reports(
    season_id: Optional[str] = None,
    owner_kind: Optional[str] = None,
    owner_id: Optional[str] = None,
    report_series_id: Optional[str] = None,
    kind: Optional[str] = None,
    state: Optional[str] = None,
    cur: User = Depends(get_current_user),
):
    items = db.list_reports(
        season_id=season_id,
        owner_kind=owner_kind,
        owner_id=owner_id,
        report_series_id=report_series_id,
        kind=kind,
        state=state,
        current_user_id=cur.user_id,
    )
    return Page(items=_to_report_outs(items))


@router.get("/reports/{report_id}", response_model=ReportOut)
def get_report(report_id: str, cur: User = Depends(get_current_user)):
    r = db.get_report(report_id, cur.user_id)
    if not r:
        raise HTTPException(404, "Report not found")
    return _to_report_out(r)


@router.patch("/reports/{report_id}", response_model=ReportOut)
def patch_report(report_id: str, payload: ReportPatchIn, cur: User = Depends(get_current_user)):
    content_str = _to_rich_text_body(payload.content) if payload.content is not None else None
    r = db.patch_report(
        report_id=report_id,
        expected_revision=payload.expected_revision,
        title=payload.title,
        content=content_str,
        file_ids=payload.file_ids,
        user_id=cur.user_id,
    )
    return _to_report_out(r)


@router.post("/reports/{report_id}/publish", response_model=ReportOut)
def publish_report(report_id: str, payload: ReportPublishIn, cur: User = Depends(get_current_user)):
    r = db.publish_report(
        report_id=report_id,
        expected_revision=payload.expected_revision,
        user_id=cur.user_id,
    )
    return _to_report_out(r)


@router.get("/reports/{report_id}/versions", response_model=Page[ReportVersionOut])
def list_report_versions(report_id: str, cursor: Optional[str] = None, cur: User = Depends(get_current_user)):
    versions = db.list_report_versions(report_id, cur.user_id)
    page = cursor_page(versions, lambda rv: (rv.version,), cursor)
    return Page(items=[_to_report_version_out(rv) for rv in page.items], next_cursor=page.next_cursor)


@router.get("/report-history", response_model=Page[ReportOut])
def list_report_history(
    series_id: str,
    year: Optional[int] = None,
    cursor: Optional[str] = None,
    cur: User = Depends(get_current_user),
):
    items = db.list_report_history(series_id, year, cur.user_id)
    page = cursor_page(items, lambda r: (r.published_at or "", r.report_id), cursor, descending=True)
    return Page(items=_to_report_outs(page.items), next_cursor=page.next_cursor)


# ── Dashboard & Calendar ──

@router.get("/participation", response_model=ParticipationOut, response_model_exclude_unset=True)
def get_participation(cur: User = Depends(get_current_user)):
    from workspace import participation
    return ParticipationOut(**participation(cur.user_id, shortcuts=True))


@router.get("/dashboard", response_model=DashboardOut)
def get_dashboard(cur: User = Depends(get_current_user)):
    from workspace import dashboard
    return DashboardOut(**dashboard(cur.user_id))


@router.get("/calendar", response_model=Page[CalendarItemOut])
def get_calendar(
    from_date: Optional[str] = Query(None, alias="from"),
    to_date: Optional[str] = Query(None, alias="to"),
    timezone: str = "Europe/Moscow",
    mine: bool = True,
    watching: bool = False,
    kind: Optional[Literal["task_deadline", "meeting", "event"]] = None,
    season_id: Optional[str] = None,
    block_id: Optional[str] = None,
    event_id: Optional[str] = None,
    queue_id: Optional[str] = None,
    status: Optional[Literal["open", "in_progress", "completed", "closed", "assigned", "help_required", "submitted", "accepted", "needs_revision", "not_completed", "cancelled"]] = None,
    q: str = Query("", max_length=200),
    cur: User = Depends(get_current_user),
):
    from_d = from_date or "1970-01-01"
    to_d = to_date or "2099-12-31"
    from workspace import calendar
    from workspace import date_range
    from_d,to_d=date_range(from_d,to_d,timezone)
    items = calendar(cur.user_id, from_d, to_d, mine=mine, watching=watching, kind=kind,
        season_id=season_id, block_id=block_id, event_id=event_id, queue_id=queue_id, status=status, q=q)
    return Page(items=[CalendarItemOut(**item) for item in items])


# ── Notifications ──

@router.get("/notifications", response_model=Page[NotificationOut])
def list_notifications(cursor: Optional[str] = None, limit: int = Query(30, ge=1, le=100), unread: bool = False,
                       cur: User = Depends(get_current_user)):
    """Newest first, one keyset page at a time; `unread` keeps only the unread (GL-16)."""
    from workspace import notification_page
    return notification_page(cur.user_id, cursor=cursor, limit=limit, unread=unread)


class UnreadCountOut(BaseModel):
    count: int


@router.get("/notifications/unread-count", response_model=UnreadCountOut)
def notification_unread_count(cur: User = Depends(get_current_user)):
    """The bell's badge without the list (GL-16)."""
    from workspace import unread_notifications
    return UnreadCountOut(count=unread_notifications(cur.user_id))


@router.post("/notifications/{notification_id}/read")
def mark_notification_read(notification_id: str, cur: User = Depends(get_current_user)):
    db.mark_notification_read(notification_id, cur.user_id)
    return {"status": "ok"}


@router.post("/notifications/read-all")
def mark_all_notifications_read(cur: User = Depends(get_current_user)):
    cnt = db.mark_all_notifications_read(cur.user_id)
    return {"status": "ok", "marked_count": cnt}


from registration import register_routes as register_registration_routes
register_registration_routes(router)
from membership import register_routes as register_membership_routes
register_membership_routes(router)
from block_hr import register_routes as register_block_hr_routes
register_block_hr_routes(router)
from event_workspace import register_routes as register_event_workspace_routes
register_event_workspace_routes(router)
from season_summaries import register_routes as register_summary_routes
register_summary_routes(router)
from season_analytics import register_routes as register_analytics_routes
register_analytics_routes(router)
from materials import register_routes as register_material_routes
register_material_routes(router)

from directory import register_routes as register_directory_routes
from profile_features import register_routes as register_profile_feature_routes
register_profile_feature_routes(router)
from database import ACHIEVEMENT_PILOT
if ACHIEVEMENT_PILOT:
    import achievement_pilot
    achievement_pilot.register_routes(router)
from history import register_routes as register_history_routes
register_history_routes(router)
register_directory_routes(router)

from accounts import register_routes as register_account_routes
register_account_routes(router)

import task_reminders
task_reminders.register_worker(app)

from support import register_routes as register_support_routes, register_worker as register_support_worker
register_support_routes(router)
register_support_worker(app)
# After the support worker stops: the last connection copies -wal into the database file and
# removes -wal/-shm (PB-31). uvicorn re-raises SIGTERM after shutdown, so atexit hooks never run.
app.add_event_handler("shutdown", database_module.engine.dispose)
from guide_embeds import close_compiler
app.add_event_handler("shutdown", close_compiler)
# The service account follows ROOT_LOGIN/ROOT_PASSWORD_HASH of this start (SERVICE_ACCOUNT.md).
import service_account
app.add_event_handler("startup", service_account.sync)
from task_completion import migrate_calendar_accounting
app.add_event_handler("startup", migrate_calendar_accounting)

from tracker_collaboration import register_routes as register_tracker_collaboration_routes
register_tracker_collaboration_routes(router)

import bot_api
bot_api.register_routes(router)
import broadcasts  # after bot_api: /broadcasts/senders before /broadcasts/{broadcast_id}
broadcasts.register_routes(router)
import bot_console  # the console of stage 5, its status of stage 1 included
bot_console.register_routes(router)

import block_lifecycle
block_lifecycle.register_routes(router)
block_lifecycle.register_worker(app)

import block_kkr
block_kkr.register_routes(router)
import event_kkr
event_kkr.register_routes(router)

import pgas_pilot
pgas_pilot.register_routes(router)

app.include_router(router)
# The HereBot service routes: a service token instead of a user session (backend/docs/BOT_API.md).
app.include_router(bot_api.service_router)

def contract_openapi():
    if app.openapi_schema:return app.openapi_schema
    from fastapi.openapi.utils import get_openapi
    schema=get_openapi(title=app.title,version="1.3.0",routes=app.routes)
    legacy_auth = browser.legacy_enabled()
    public={"/api/auth/register","/api/auth/login","/api/auth/vk","/api/auth/refresh","/api/feedback"} | browser.BROWSER_ENTRY
    security_schemes = schema.setdefault('components', {}).setdefault('securitySchemes', {})
    if not legacy_auth:
        for path in browser.LEGACY_ENTRY:
            schema['paths'].pop(path, None)
        security_schemes.pop('OAuth2PasswordBearer', None)
    security_schemes['BotServiceToken']={
        'type':'http','scheme':'bearer',
        'description':'HereBot service token; the site keeps its SHA-256 in BOT_API_TOKEN_SHA256',
    }
    schema.setdefault('components',{}).setdefault('schemas',{})['DomainError']={
        'type':'object','required':['detail'],'properties':{'detail':{
            'type':'object','required':['code','message'],'properties':{
                'code':{'type':'string'},'message':{'type':'string'},
                'fields':{'type':'object','additionalProperties':True}
            }
        }}
    }

    for path,methods in schema['paths'].items():
        service=path.startswith(bot_api.PREFIX+'/')
        for method,operation in methods.items():
            if service:operation['security']=[{'BotServiceToken':[]}]
            elif path in public and method=='post':operation.pop('security',None)
            elif path == "/api/auth/browser/logout":operation['security']=[{'BrowserSession':[]}]
            elif path == "/api/auth/logout":operation['security']=[{'OAuth2PasswordBearer':[]}]
            else:
                operation['security']=[{'BrowserSession':[]}]
                if legacy_auth:
                    operation['security'].append({'OAuth2PasswordBearer':[]})
            if not legacy(path):
                for code in (('401','404','413','422') if service else ('401','403','404','409','422')):
                    operation.setdefault('responses',{})[code]={'description':'Domain error','content':{'application/json':{'schema':{'$ref':'#/components/schemas/DomainError'}}}}

    app.openapi_schema=schema
    return schema

app.openapi=contract_openapi
