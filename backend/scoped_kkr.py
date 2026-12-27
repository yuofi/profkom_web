"""Common task visibility, accounting snapshots and participants for local KKR views."""
from collections import Counter, defaultdict
from dataclasses import dataclass
import json
from math import fsum
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import and_, or_
from sqlalchemy.orm import joinedload

from database import (
    AssignmentORM, TaskORM, TaskQueueORM, TaskTrackerORM, UserORM, _user_ref_with_avatar,
)
from directory import avatar_urls
from domain_contract import UserReference
from domain_models import KkrControlEpicORM, SummaryVersionORM
from errors import NotFound
from season_analytics import FACTS_KEY, task_terms
from season_coefficients import weighted_score
from service_account import visible
from task_queues import public_task_key, readable_tasks
from tracker_status import BACKLOG, public_status


@dataclass(frozen=True)
class Credit:
    participant_id: str
    score: float
    kind: str
    task_id: str | None = None
    hours: float | None = None
    evaluation: float | None = None
    effective_completed_at: str | None = None
    frozen_terms: dict | None = None
    external_task: bool | None = None


ANONYMOUS = UserReference(user_id=None, display_name="Обезличенный участник", avatar_url=None)


class Assignment(BaseModel):
    assignee: UserReference
    hours: float | None
    evaluation: float | None
    effective_completed_at: str | None
    score: float


class TaskTerms(BaseModel):
    starts_at: str
    deadline_at: str | None
    closed_at: str | None
    criteria_factors: dict[str, float]
    scope_factor: float


class KkrTask(BaseModel):
    task_id: str
    can_edit: bool
    task_key: str | None
    title: str
    description: str
    scope_kind: Literal["block", "subevent"]
    terms: TaskTerms | None
    assignments: list[Assignment]
    total_score: float


def task_breakdown(tasks, by_person, refs):
    """Only credits already filtered by the seasonal snapshot and the reader's queue access."""
    by_task = defaultdict(list)
    for credits in by_person.values():
        for credit in credits:
            if credit.task_id is not None:
                by_task[credit.task_id].append(credit)
    result_tasks = []
    for tid, rows in by_task.items():
        task = tasks[tid]
        assignments = [
            dict(assignee=refs[row.participant_id], hours=row.hours, evaluation=row.evaluation,
                 effective_completed_at=row.effective_completed_at, score=row.score)
            for row in sorted(rows, key=lambda row: refs[row.participant_id].display_name.casefold())
        ]
        result_tasks.append(dict(task, terms=task["terms"] or rows[0].frozen_terms,
                                 total_score=fsum(row.score for row in rows), assignments=assignments))
    result_tasks.sort(key=lambda row: (row["title"].casefold(), row["task_id"]))
    return result_tasks


def _description(raw):
    try:
        value = json.loads(raw or "{}")
    except ValueError:
        return raw or ""
    body = value.get("body") if isinstance(value, dict) else value
    return body if isinstance(body, str) else ""


def scoped_tasks(session, season, scopes, user_id, *, include_tasks=True):
    import access

    season_id = season.season_id
    permissions = {}

    def can_edit(task, meta):
        if not meta or public_status(meta.status) != "closed":
            return False
        key = (task.scope_kind, task.scope_id)
        if key not in permissions:
            permissions[key] = access.allowed(user_id, "task.inputs.edit", *key, state=season.state)
        return permissions[key]

    in_scope = or_(*(and_(TaskORM.scope_kind == kind, TaskORM.scope_id.in_(ids))
                     for kind, ids in scopes.items()))
    rows = session.query(TaskORM, TaskTrackerORM, TaskQueueORM).outerjoin(
        TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id
    ).outerjoin(TaskQueueORM, TaskQueueORM.queue_id == TaskTrackerORM.queue_id).filter(
        TaskORM.season_id == season_id,
        in_scope,
        or_(TaskTrackerORM.task_type != BACKLOG, TaskTrackerORM.task_type.is_(None)),
        ~TaskORM.task_id.in_(session.query(KkrControlEpicORM.task_id)),
    ).all()
    known = ({task.task_id: meta for task, meta, _ in rows if meta},
             {queue.queue_id: queue for _, _, queue in rows if queue})
    visible = {task.task_id for task in readable_tasks(session, [task for task, _, _ in rows], user_id, known=known)}
    tasks = {
        task.task_id: dict(
            task_id=task.task_id, title=task.title, description=_description(task.description_json),
            scope_kind=task.scope_kind, can_edit=can_edit(task, meta),
            task_key=public_task_key(meta.task_number, queue.key if queue else None, meta.queue_number) if meta else None,
            terms=task_terms(session, task, meta) if season.state != "closed" else None,
        )
        for task, meta, queue in rows if task.task_id in visible
    } if include_tasks else {}
    assignments = {row.assignment_id: row for row in session.query(AssignmentORM).join(
        TaskORM, TaskORM.task_id == AssignmentORM.task_id
    ).filter(TaskORM.season_id == season_id, in_scope)
        if row.task_id in visible}
    return tasks, assignments


def bonus_credit(session, row):
    score = weighted_score(session, row.season_id, row.source_kind, row.source_id, row.score)
    return Credit(row.participant_id, score, row.source_kind)


def live_credits(session, raw, assignments):
    from leadership_bonuses import BONUSES
    for row in raw.values():
        # Open seasons use the same provisional bonus as the season summary.
        if row.score is None or row.source_kind in BONUSES:
            continue
        assignment = assignments.get(row.assignment_id) if row.source_kind.endswith("_task") else None
        if row.source_kind.endswith("_task") and assignment is None:
            continue
        score = weighted_score(session, row.season_id, row.source_kind, row.source_id, row.score)
        if assignment is None:
            yield Credit(row.participant_id, score, row.source_kind)
        else:
            yield Credit(row.participant_id, score, row.source_kind, assignment.task_id,
                         assignment.hours, assignment.evaluation, assignment.effective_completed_at)


def frozen_credits(session, season_id, sources, raw, assignments, *, area, require_live=()):
    """Match approved credits to readable tasks, retaining frozen scores and hours."""
    version = next((row for row in session.query(SummaryVersionORM).filter_by(season_id=season_id)
                    .order_by(SummaryVersionORM.version.desc()) if json.loads(row.summary_json).get("state") == "approved"), None)
    if version is None:
        raise NotFound("Approved season accounting not found", f"{area}_kkr_snapshot_missing")
    facts = json.loads(version.summary_json).get(FACTS_KEY) or {}
    assessments = facts.get(f"{area}_assessments", {})
    historical_hours = defaultdict(list)
    for item in facts.get("accepted_assignments", []):
        historical_hours[item.get("task_id"), item.get("participant_id")].append(item.get("hours"))
    legacy_ids = {f"contrib-{aid}": aid for aid in assignments}
    assignment_counts = Counter((row.task_id, row.assignee_user_id) for row in assignments.values())
    for row in json.loads(version.contributions_json):
        kind, scope = row.get("source_kind"), row.get("source_id")
        score, participant = row.get("score"), row.get("participant_id")
        if scope not in sources.get(kind, ()) or score is None or not participant:
            continue
        credit_id = row.get("contribution_id")
        live = raw.get(credit_id)
        # Old source names can be reused by a different block after a rename. Accept them
        # only when this exact ledger object is still bound to the selected block.
        if scope in require_live and (live is None or live.source_kind != kind):
            continue
        if not kind.endswith("_task"):
            yield Credit(participant, score, kind)
            continue
        frozen = assessments.get(credit_id, {})
        assignment_id = frozen.get("assignment_id") or (live.assignment_id if live else None) or legacy_ids.get(credit_id)
        assignment = assignments.get(assignment_id)
        # Scope, privacy and ticket access are evaluated today. Keep the approved score and never
        # fill historical hours or evaluation from the live assignment, which may have changed.
        if not assignment:
            continue
        hours = historical_hours[assignment.task_id, participant]
        unique_assignment = assignment_counts[assignment.task_id, assignment.assignee_user_id] == 1
        yield Credit(
            participant, score, kind, assignment.task_id,
            frozen.get("hours", hours[0] if len(hours) == 1 and unique_assignment else None),
            frozen.get("evaluation"), facts.get("contribution_dates", {}).get(credit_id),
            frozen_terms=facts.get("task_terms", {}).get(assignment.task_id),
            external_task=frozen.get("external_task"),
        )


def participant_refs(session, participants):
    identifiers = {}
    for person in participants:
        prefix, sep, value = person.partition("-")
        if prefix == "participant" and sep and value.isascii() and value.isdigit() and len(value) <= 19:
            uid = int(value)
            if uid < 2**63:
                identifiers[person] = uid
    users = session.query(UserORM).options(joinedload(UserORM.contact)).filter(
        UserORM.user_id.in_(identifiers.values()), visible()).all()
    avatars = avatar_urls(session, users)
    refs = {user.user_id: UserReference.model_validate(_user_ref_with_avatar(user, avatars.get(user.user_id)), from_attributes=True)
            for user in users}
    return {person: refs.get(identifiers.get(person), ANONYMOUS) for person in participants}


def task_totals(rows):
    """External work still counts as a task with hours, but its points go to volunteering."""
    work = [row for row in rows if row.task_id is not None]
    hours = None if any(row.hours is None for row in work) else fsum(row.hours for row in work)
    return dict(task_count=len({row.task_id for row in work}), hours=hours,
                task_score=fsum(row.score for row in work if not row.external_task))
