"""Local read model of the bound VK audience, and the block's exclusion policy."""
from datetime import timedelta
import hashlib
import json
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from bot_models import BotLinkORM
from database import UserORM
from domain_models import MembershipORM, ScopeChatAudienceORM as Audience
from errors import Conflict, InvalidInput, revision_conflict

FEATURE = "chat_audiences_v1"
MAX_MEMBERS = 1000
ROSTER_TTL = timedelta(minutes=30)
VkId = Annotated[int, Field(strict=True, gt=0, lt=2_000_000_000)]


class RosterMember(BaseModel):
    model_config = ConfigDict(extra="forbid")
    vk_id: VkId
    name: str = Field(max_length=100)


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(pattern=r"^[0-9a-f]{64}$")
    mode: Literal["all", "assignees", "juniors", "selected", "none"]
    vk_ids: list[VkId] = Field(default_factory=list, max_length=MAX_MEMBERS)

    @model_validator(mode="after")
    def check_recipients(self):
        if (self.mode == "selected") != bool(self.vk_ids) or len(self.vk_ids) != len(set(self.vk_ids)):
            raise ValueError("Selected recipients require a nonempty list of unique VK IDs")
        self.vk_ids.sort()
        return self


class Exclusions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    binding_revision: int = Field(ge=1)
    expected_revision: int = Field(ge=0)
    excluded_vk_ids: list[VkId] = Field(max_length=MAX_MEMBERS)


def excluded_ids(row):
    return json.loads(row.excluded_json) if row else []


def fresh_roster(row, at):
    if row and row.roster_at and row.roster_at > (at - ROSTER_TTL).isoformat():
        return json.loads(row.roster_json)
    return None


def juniors_in_chat(session, binding, member_ids):
    if binding.scope_kind != "block" or not member_ids:
        return set()
    rows = session.query(BotLinkORM.vk_user_id).join(
        MembershipORM, MembershipORM.user_id == BotLinkORM.user_id).join(
        UserORM, UserORM.user_id == BotLinkORM.user_id).filter(
        MembershipORM.block_id == binding.scope_id, MembershipORM.left_at.is_(None),
        MembershipORM.category == "junior",
        UserORM.account_state == "active", UserORM.banned.is_(False), UserORM.is_service.is_(False))
    return {vk_id for vk_id, in rows}.intersection(member_ids)


def projection(session, binding, row, assignment_vk_ids, at):
    members = fresh_roster(row, at)
    if members is None:
        return None
    ids = [member["vk_id"] for member in members]
    juniors = juniors_in_chat(session, binding, ids)
    token_value = [binding.binding_id, binding.revision, row.revision, ids, sorted(juniors), assignment_vk_ids]
    return dict(token=hashlib.sha256(json.dumps(token_value).encode()).hexdigest(),
                revision=row.revision, excluded_vk_ids=excluded_ids(row),
                members=[{**member, "junior": member["vk_id"] in juniors} for member in members],
                assignment_vk_ids=assignment_vk_ids)


def resolve(view, selection, assignment_vk_ids, has_assignments, missing):
    mode = selection.mode if selection else ("assignees" if has_assignments else "all")
    if selection and selection.token != view["token"]:
        raise Conflict("The chat audience changed", "chat_audience_changed")
    if mode == "none":
        return "none", [], None
    ids = {person["vk_id"] for person in view["members"]}
    excluded = set(view["excluded_vk_ids"])
    assignment_snapshot = None
    if mode == "selected":
        targets = set(selection.vk_ids)
        if not targets <= ids:
            raise InvalidInput("A recipient is outside the bound conversation", "recipient_not_in_chat")
    elif mode == "assignees":
        if missing:
            raise Conflict("Some assignees have no confirmed VK identity", "missing_vk")
        if not has_assignments:
            raise Conflict("No assignees to mention", "recipient_missing")
        assignment_snapshot = assignment_vk_ids
        targets = set(assignment_vk_ids) - excluded
        if not targets <= ids:
            raise Conflict("An assignee is outside the bound conversation", "recipient_not_in_chat")
    elif mode == "juniors":
        targets = {person["vk_id"] for person in view["members"] if person["junior"]} - excluded
    else:
        targets = ids - excluded
    if not targets:
        raise Conflict("Nobody to mention in the bound conversation", "recipient_missing")
    return "selected", sorted(targets), assignment_snapshot


def save_exclusions(row, payload, at):
    if row.revision != payload.expected_revision:
        raise revision_conflict()
    members = fresh_roster(row, at)
    if members is None:
        raise Conflict("The bot has not supplied a current chat roster", "chat_audience_unavailable")
    before = excluded_ids(row)
    allowed = {member["vk_id"] for member in members} | set(before)
    ids = sorted(set(payload.excluded_vk_ids))
    if not set(ids) <= allowed:
        raise InvalidInput("An exclusion is outside the bound conversation", "recipient_not_in_chat")
    if ids != before:
        row.revision += 1
        row.excluded_json = json.dumps(ids)
    return len(before), len(ids)
