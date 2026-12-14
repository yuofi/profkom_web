"""Read-only block KKR from visible paid work and approved season snapshots."""

from collections import Counter, defaultdict
from dataclasses import dataclass
import json
from math import fsum
from typing import Literal

from fastapi import Depends
from pydantic import BaseModel
from sqlalchemy import or_
from sqlalchemy.orm import joinedload

import access
from auth import get_current_user
from database import (
    AssignmentORM, BlockORM, ContributionORM, MeritORM, RoleAssignmentORM, SeasonORM, TaskORM,
    TaskQueueORM, TaskTrackerORM, UserORM, _calculate_master_bonuses_for_session,
    _user_ref_with_avatar, accounting_participant_id, db,
)
from directory import avatar_urls
from domain_contract import UserReference
from domain_models import BlockMetaORM, KkrControlEpicORM, MembershipORM, SummaryVersionORM
from errors import Forbidden, NotFound
from membership import legacy_name, meta_for
from models import User
from season_analytics import FACTS_KEY
from season_coefficients import weighted_score
from service_account import visible
from task_queues import public_task_key, readable_tasks
from tracker_status import BACKLOG


class Person(BaseModel):
    user: UserReference
    category: Literal["activist", "junior"] | None
    task_count: int
    hours: float | None
    task_score: float
    volunteer_score: float
    master_bonus_score: float
    total_score: float


class Assignment(BaseModel):
    assignee: UserReference
    hours: float | None
    evaluation: float | None
    score: float


class Task(BaseModel):
    task_id: str
    task_key: str | None
    title: str
    assignments: list[Assignment]
    total_score: float


class BlockKkr(BaseModel):
    block_id: str
    season_id: str
    people: list[Person]
    tasks: list[Task]


@dataclass(frozen=True)
class Credit:
    participant_id: str
    score: float
    kind: str
    task_id: str | None = None
    hours: float | None = None
    evaluation: float | None = None


SOURCE_KINDS = ("block_task", "block_volunteer", "master_bonus")
ANONYMOUS = UserReference(user_id=None, display_name="Обезличенный участник", avatar_url=None)


def _scoped_tasks(session, season_id, scopes, user_id):
    rows = session.query(TaskORM, TaskTrackerORM, TaskQueueORM).outerjoin(
        TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id
    ).outerjoin(TaskQueueORM, TaskQueueORM.queue_id == TaskTrackerORM.queue_id).filter(
        TaskORM.season_id == season_id,
        TaskORM.scope_kind == "block",
        TaskORM.scope_id.in_(scopes),
        or_(TaskTrackerORM.task_type != BACKLOG, TaskTrackerORM.task_type.is_(None)),
        ~TaskORM.task_id.in_(session.query(KkrControlEpicORM.task_id)),
    ).all()
    known = ({task.task_id: meta for task, meta, _ in rows if meta},
             {queue.queue_id: queue for _, _, queue in rows if queue})
    visible = {task.task_id for task in readable_tasks(session, [task for task, _, _ in rows], user_id, known=known)}
    tasks = {
        task.task_id: dict(task_id=task.task_id, title=task.title, task_key=(
            public_task_key(meta.task_number, queue.key if queue else None, meta.queue_number) if meta else None
        ))
        for task, meta, queue in rows if task.task_id in visible
    }
    assignments = {row.assignment_id: row for row in session.query(AssignmentORM).join(
        TaskORM, TaskORM.task_id == AssignmentORM.task_id
    ).filter(TaskORM.season_id == season_id, TaskORM.scope_kind == "block", TaskORM.scope_id.in_(scopes))
        if row.task_id in visible}
    return tasks, assignments


def _block_ledger(session, season_id, scopes, ambiguous):
    rows = session.query(ContributionORM, MeritORM).outerjoin(
        MeritORM, MeritORM.merit_id == ContributionORM.merit_id
    ).filter(ContributionORM.season_id == season_id, ContributionORM.source_id.in_(scopes),
             ContributionORM.source_kind.in_(SOURCE_KINDS))
    credits = {}
    for row, merit in rows:
        if row.source_kind == "block_volunteer":
            if merit is None:
                if row.merit_id is not None or row.source_id in ambiguous:
                    continue
            elif (merit.source_kind, merit.scope_kind) != ("block_volunteer", "block") or merit.scope_id not in scopes:
                continue
        if row.source_kind == "master_bonus" and row.source_id in ambiguous:
            continue
        credits[row.contribution_id] = row
    return credits


def _live_credits(session, raw, assignments):
    for row in raw.values():
        # Open seasons use the same provisional bonus as the season summary.
        if row.score is None or row.source_kind == "master_bonus":
            continue
        assignment = assignments.get(row.assignment_id) if row.source_kind == "block_task" else None
        if row.source_kind == "block_task" and assignment is None:
            continue
        score = weighted_score(session, row.season_id, row.source_kind, row.source_id, row.score)
        if row.source_kind == "block_volunteer":
            yield Credit(row.participant_id, score, row.source_kind)
        else:
            yield Credit(row.participant_id, score, row.source_kind, assignment.task_id, assignment.hours, assignment.evaluation)


def _frozen_credits(session, season_id, stable_id, scopes, ambiguous, raw, assignments):
    version = next((row for row in session.query(SummaryVersionORM).filter_by(season_id=season_id)
                    .order_by(SummaryVersionORM.version.desc()) if json.loads(row.summary_json).get("state") == "approved"), None)
    if version is None:
        raise NotFound("Approved season accounting not found", "block_kkr_snapshot_missing")
    facts = json.loads(version.summary_json).get(FACTS_KEY) or {}
    assessments = facts.get("block_assessments", {})
    historical_hours = defaultdict(list)
    for item in facts.get("accepted_assignments", []):
        historical_hours[item.get("task_id"), item.get("participant_id")].append(item.get("hours"))
    legacy_ids = {f"contrib-{aid}": aid for aid in assignments}
    assignment_counts = Counter((row.task_id, row.assignee_user_id) for row in assignments.values())
    for row in json.loads(version.contributions_json):
        kind, scope = row.get("source_kind"), row.get("source_id")
        score, participant = row.get("score"), row.get("participant_id")
        if kind not in SOURCE_KINDS or scope not in scopes or score is None or not participant:
            continue
        credit_id = row.get("contribution_id")
        live = raw.get(credit_id)
        # Old source names can be reused by a different block after a rename. Accept them
        # only when this exact ledger object is still bound to the selected block.
        if (scope != stable_id or scope in ambiguous) and (live is None or live.source_kind != kind):
            continue
        if kind != "block_task":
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
        yield Credit(participant, score, kind, assignment.task_id,
                     frozen.get("hours", hours[0] if len(hours) == 1 and unique_assignment else None), frozen.get("evaluation"))


def _master_participant_id(session, block):
    uid = block.master_user_id
    if uid is None:
        role = session.query(RoleAssignmentORM.user_id).filter_by(scope_kind="block", scope_id=block.name, role="master").first()
        if role:
            uid = role.user_id
    return accounting_participant_id(uid) if uid is not None else None


def _refs(session, participants):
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


def summary(block_id, season_id, user_id):
    with db._session() as session:
        name = legacy_name(block_id)
        if not access.allowed(user_id, "block.kkr.view", "block", name):
            raise Forbidden("Only this block's master, deputies and HR curator may view its accounting")
        block = session.get(BlockORM, name)
        season = session.get(SeasonORM, season_id)
        if block is None or season is None:
            raise NotFound("Block or season not found")
        stable_id = meta_for(session, name, persist=False).block_id
        scopes = {stable_id, name}
        ambiguous = set()
        if stable_id != name and session.get(BlockORM, stable_id) is not None:
            ambiguous.add(stable_id)
        named_id = session.get(BlockMetaORM, name)
        if named_id is not None and named_id.block_id != stable_id:
            ambiguous.add(name)
        # Task scope and merit scope normally hold the legacy name. A stable-id alias
        # is unsafe if it is also the stored name of another block.
        live_scopes = {name} | (scopes - ambiguous)
        active_memberships = session.query(MembershipORM.participant_id, MembershipORM.category).filter_by(
            block_id=stable_id, left_at=None
        )
        membership = {person: "activist" if role == "member" else "junior"
                      for person, role in active_memberships if role in ("member", "junior")}
        activists = active_memberships.join(UserORM, UserORM.user_id == MembershipORM.user_id).filter(
            MembershipORM.category == "member", UserORM.account_state == "active", UserORM.banned.is_(False), visible(),
        )
        tasks, assignments = _scoped_tasks(session, season_id, live_scopes, user_id)
        raw = _block_ledger(session, season_id, live_scopes, ambiguous)
        by_person = defaultdict(list, {person: [] for person, _ in activists})
        master = _master_participant_id(session, block)
        if master:
            by_person.setdefault(master, [])
        if season.state == "closed":
            credits = _frozen_credits(session, season_id, stable_id, scopes, ambiguous, raw, assignments)
        else:
            credits = _live_credits(session, raw, assignments)
            if master:
                bonus, = _calculate_master_bonuses_for_session(session, season_id, block=block)
                if bonus.recipient_participant_id and bonus.amount > 0:
                    # The official aggregate is visible in this block, without its underlying task/roster basis.
                    score = weighted_score(session, season_id, "master_bonus", bonus.block_id, bonus.amount)
                    by_person[bonus.recipient_participant_id].append(Credit(bonus.recipient_participant_id, score, "master_bonus"))
        by_task = defaultdict(list)
        for credit in credits:
            by_person[credit.participant_id].append(credit)
            if credit.task_id is not None:
                by_task[credit.task_id].append(credit)
        refs = _refs(session, by_person)
        people = []
        for person, rows in by_person.items():
            work = [row for row in rows if row.task_id is not None]
            hours = None if any(row.hours is None for row in work) else fsum(row.hours for row in work)
            task_score = fsum(row.score for row in work)
            volunteers = fsum(row.score for row in rows if row.kind == "block_volunteer")
            bonus = fsum(row.score for row in rows if row.kind == "master_bonus")
            people.append(dict(user=refs[person], category=None if person == master else membership.get(person),
                               task_count=len({row.task_id for row in work}), hours=hours,
                               task_score=task_score, volunteer_score=volunteers,
                               master_bonus_score=bonus, total_score=fsum((task_score, volunteers, bonus))))
        people.sort(key=lambda row: (-row["total_score"], row["user"].display_name.casefold()))
        result_tasks = []
        for tid, rows in by_task.items():
            result_tasks.append(dict(**tasks[tid], total_score=fsum(row.score for row in rows), assignments=[
                dict(assignee=refs[row.participant_id], hours=row.hours, evaluation=row.evaluation, score=row.score)
                for row in sorted(rows, key=lambda row: refs[row.participant_id].display_name.casefold())
            ]))
        result_tasks.sort(key=lambda row: (row["title"].casefold(), row["task_id"]))
        return dict(block_id=stable_id, season_id=season_id, people=people, tasks=result_tasks)


def register_routes(router):
    @router.get("/blocks/{block_id}/kkr", response_model=BlockKkr)
    def get_summary(block_id: str, season_id: str, cur: User = Depends(get_current_user)):
        return summary(block_id, season_id, cur.user_id)
