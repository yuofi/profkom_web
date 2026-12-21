"""Read-only block KKR from visible paid work and approved season snapshots."""

from collections import defaultdict
from math import fsum
from typing import Literal

from fastapi import Depends
from pydantic import BaseModel

import access
from auth import get_current_user
from database import (
    BlockORM, ContributionORM, MeritORM, RoleAssignmentORM, SeasonORM, UserORM,
    _calculate_master_bonuses_for_session, accounting_participant_id, db,
)
from domain_contract import UserReference
from domain_models import BlockMetaORM, MembershipORM
from errors import Forbidden, NotFound
from leadership_bonuses import block_deputy_bonuses
from membership import legacy_name, meta_for
from models import User
from scoped_kkr import Credit, bonus_credit, frozen_credits, live_credits, participant_refs, scoped_tasks, task_totals
from season_coefficients import weighted_score
from service_account import visible


class Person(BaseModel):
    user: UserReference
    category: Literal["activist", "junior"] | None
    task_count: int
    hours: float | None
    task_score: float
    volunteer_score: float
    master_bonus_score: float
    deputy_bonus_score: float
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


SOURCE_KINDS = ("block_task", "block_volunteer", "master_bonus", "block_deputy_bonus")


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
        if row.source_kind in ("master_bonus", "block_deputy_bonus") and row.source_id in ambiguous:
            continue
        credits[row.contribution_id] = row
    return credits


def _master_participant_id(session, block):
    uid = block.master_user_id
    if uid is None:
        role = session.query(RoleAssignmentORM.user_id).filter_by(scope_kind="block", scope_id=block.name, role="master").first()
        if role:
            uid = role.user_id
    return accounting_participant_id(uid) if uid is not None else None


def summary(block_id, season_id, user_id):
    with db._session() as session:
        name = legacy_name(block_id)
        if not access.allowed(user_id, "block.kkr.view", "block", name):
            raise Forbidden("No access to KKR for this block")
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
        tasks, assignments = scoped_tasks(session, season_id, {"block": live_scopes}, user_id)
        raw = _block_ledger(session, season_id, live_scopes, ambiguous)
        by_person = defaultdict(list, {person: [] for person, _ in activists})
        master = _master_participant_id(session, block)
        if master:
            by_person.setdefault(master, [])
        if season.state == "closed":
            credits = frozen_credits(session, season_id, dict.fromkeys(SOURCE_KINDS, scopes), raw, assignments,
                                     require_live=(scopes - {stable_id}) | ambiguous, area="block")
        else:
            credits = live_credits(session, raw, assignments)
            if master:
                bonus, = _calculate_master_bonuses_for_session(session, season_id, block=block)
                for deputy in block_deputy_bonuses(session, [bonus]):
                    by_person[deputy.participant_id].append(bonus_credit(session, deputy))
                if bonus.recipient_participant_id and bonus.amount > 0:
                    # The official aggregate is visible in this block, without its underlying task/roster basis.
                    score = weighted_score(session, season_id, "master_bonus", bonus.block_id, bonus.amount)
                    by_person[bonus.recipient_participant_id].append(Credit(bonus.recipient_participant_id, score, "master_bonus"))
        by_task = defaultdict(list)
        for credit in credits:
            by_person[credit.participant_id].append(credit)
            if credit.task_id is not None:
                by_task[credit.task_id].append(credit)
        refs = participant_refs(session, by_person)
        people = []
        for person, rows in by_person.items():
            totals = task_totals(rows)
            volunteers = fsum(row.score for row in rows if row.kind == "block_volunteer")
            bonus = fsum(row.score for row in rows if row.kind == "master_bonus")
            deputy = fsum(row.score for row in rows if row.kind == "block_deputy_bonus")
            people.append(dict(user=refs[person], category=None if person == master else membership.get(person),
                               **totals, volunteer_score=volunteers,
                               master_bonus_score=bonus, deputy_bonus_score=deputy, total_score=fsum(row.score for row in rows)))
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
