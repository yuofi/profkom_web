"""Opt-in user collection. No automatic grants in the manual awards ledger."""
from datetime import datetime, timezone
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Depends, Request
from uuid import UUID
from pydantic import Field, ConfigDict

import materials
import support
from auth import get_current_user
from database import (db, AssignmentORM, TaskORM, TaskTrackerORM, SeasonORM, UserORM,
                      AchievementPilotORM)
from domain_models import MaterialORM, ParticipationORM
from former_profiles import FORMER_STATES, card_for
from models import User
from profile_features import profile_target, activity
from registration import fail, now
from support_models import FeedbackORM
from validation import Command

# The public contract never includes the trigger or progress of a secret.
GOALS = dict(start=1, kkr=1, excellent=3, online=1, first=1, reliable=50, machine=100,
             delegate=1, generator=25, veteran=9, pension=12, master=1, control=1,
             chief=1, bug=1, sanitary=10)
SITES = ("/", "/blocks", "/events", "/calendar", "/tasks", "/contacts", "/materials")
SITE_GUIDE = "dd268682-8837-4b24-a072-d053cab7fadb"


class Idea(Command):
    model_config = ConfigDict(str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=support.IDEA_TITLE_LIMIT)
    body: str = Field(min_length=1, max_length=support.IDEA_BODY_LIMIT)
    token: UUID


class Action(Command):
    kind: Literal["visit", "tour", "read", "find", "pin", "hide", "show"]
    value: str = Field(default="", max_length=100)


class Reorder(Command):
    kind: Literal["reorder"]
    order: list[str] = Field(max_length=len(GOALS) + 3)


def instant(value):
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def night(stamp, zone):
    try:
        return 2 <= instant(stamp).astimezone(ZoneInfo(zone)).hour < 6
    except (ValueError, ZoneInfoNotFoundError):
        return False


def seasons(s, uid, stamp):
    periods = [(instant(p.started_at), instant(p.ended_at or stamp))
               for p in s.query(ParticipationORM).filter_by(user_id=uid)]
    return sum(any(start < instant(row.ends_at) and end > instant(row.starts_at)
                   for start, end in periods)
               for row in s.query(SeasonORM).filter(SeasonORM.state != "planned")
               if row.starts_at and row.ends_at and instant(row.starts_at) <= instant(stamp))


GUIDES = {
    SITE_GUIDE: "site",
    "6d7192f2-74cb-4967-9e35-3938e8a0b15c": "tracker",
    materials.KKR_GUIDE_ID: "kkr",
}


def guide(m):
    if not m or m.deleted or not m.published_body or m.kind != "guide":
        return None
    return GUIDES.get(m.material_id)


def progress(s, user, read, stamp):
    uid = user.user_id
    done = (s.query(TaskORM.task_id).join(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
            .join(AssignmentORM, AssignmentORM.task_id == TaskORM.task_id)
            .filter(TaskTrackerORM.status == "closed", TaskTrackerORM.task_type == "task",
                    AssignmentORM.status == "accepted",
                    ~TaskORM.task_id.in_(s.query(FeedbackORM.task_id).filter(FeedbackORM.task_id.isnot(None)))))
    own = done.filter(AssignmentORM.assignee_user_id == uid).distinct().count()
    given = done.filter(TaskORM.created_by_user_id == uid,
                        AssignmentORM.assignee_user_id != uid).distinct().count()
    bugs = (s.query(FeedbackORM).join(TaskTrackerORM, TaskTrackerORM.task_id == FeedbackORM.task_id)
            .filter(FeedbackORM.user_id == uid, FeedbackORM.kind == "bug", TaskTrackerORM.status == "closed").count())
    roles = {a["role"] for a in activity(s, uid)}
    total = seasons(s, uid, stamp)
    return dict(start=int("site" in read), kkr=int("kkr" in read), excellent=len(read),
                online=int(user.bot_link_state == "ok"), first=own, reliable=own, machine=own,
                delegate=given, generator=given, veteran=total, pension=total,
                master=int("master" in roles), control=int("subevent_leader" in roles),
                chief=int("event_leader" in roles), bug=bugs, sanitary=bugs)


def _grant_reached_goals(earned, scores, stamp):
    for key, goal in GOALS.items():
        if scores[key] >= goal:
            earned.setdefault(key, stamp)


def collection(s, user, self_view, action=None):
    row = s.get(AchievementPilotORM, user.user_id)
    state = dict(row.data) if row else {}
    earned = dict(state.get("earned", {}))
    hidden = set(state.get("hidden", []))
    order = list(state.get("order", []))
    read = set(state.get("read", []))
    found = set(state.get("found", []))
    stamp = now()
    if isinstance(action, Reorder):
        # A reorder may neither award a badge nor change its visibility.
        visible_keys = set(earned) - hidden
        if len(action.order) != len(visible_keys) or set(action.order) != visible_keys:
            fail(422, "Expected every visible award exactly once")
        order = list(action.order)
    elif action:
        value = action.value
        if action.kind == "visit" and night(stamp, value):
            earned.setdefault("night", stamp)
        elif action.kind == "tour":
            read.add("site")
        elif action.kind == "read":
            key = guide(s.get(MaterialORM, value))
            if not key or not materials.can_read(value, user.user_id):
                fail(404, "Guide not available")
            read.add(key)
        elif action.kind == "find":
            if value not in SITES:
                fail(422, "Unknown location")
            found.add(value)
            earned.setdefault("duck", stamp)
            if set(SITES) == found:
                earned.setdefault("hunter", stamp)
        elif action.kind in ("pin", "hide", "show"):
            if value not in earned:
                fail(422, "Award not earned")
            hidden.discard(value)
            if action.kind == "hide":
                hidden.add(value)
            else:
                order = [value] + [k for k in order if k != value]

    scores = progress(s, user, read, stamp) if self_view else {}
    if isinstance(action, Action):
        _grant_reached_goals(earned, scores, stamp)
    if action:
        updated = dict(earned=earned, read=sorted(read), found=sorted(found),
                       order=order, hidden=sorted(hidden))
        if updated != state:
            if row is None:
                row = AchievementPilotORM(user_id=user.user_id)
                s.add(row)
            row.data = updated
            s.commit()
    visible = [key for key in dict.fromkeys(order + list(reversed(earned))) if key not in hidden]
    if not self_view:
        return dict(earned={k: earned[k] for k in visible}, visible=visible)
    return dict(earned=earned, visible=visible, found=sorted(found), read=sorted(read),
                goals=GOALS, scores={k: min(GOALS[k], n) for k, n in scores.items()})


def anonymize(s, uid, old_pid, new_pid):
    row = s.get(AchievementPilotORM, uid)
    if row is None:
        return
    if card_for(s, uid) is None:
        s.delete(row)
        return
    # Keep visibility and the owner's ordering, never the reading or hunt history.
    row.data = {key: row.data[key] for key in ("earned", "order", "hidden") if key in row.data}


def register_routes(router):
    @router.post("/profile/me/collection/ideas")
    def suggest(payload: Idea, request: Request, cur: User = Depends(get_current_user)):
        with db._session() as s:
            profile_target(s, cur.user_id)
        report = support.FeedbackIn(kind="feature", title="[Ачивка] " + payload.title,
                                    body=payload.body, idempotency_key=str(payload.token))
        return support.create_feedback(cur.user_id, report, request.client.host if request.client else "unknown",
                                       achievement_idea=True)

    @router.get("/profiles/{user_id}/collection")
    def view(user_id: int, cur: User = Depends(get_current_user)):
        with db._session() as s:
            user = s.get(UserORM, user_id)
            if user and user.account_state in FORMER_STATES:
                if user.is_service or card_for(s, user_id) is None:
                    fail(404, "Profile is unavailable")
                return collection(s, user, self_view=False)
            return collection(s, profile_target(s, user_id), user_id == cur.user_id)

    @router.post("/profile/me/collection")
    def update(action: Action | Reorder, cur: User = Depends(get_current_user)):
        with db._session() as s:
            return collection(s, profile_target(s, cur.user_id), True, action)
