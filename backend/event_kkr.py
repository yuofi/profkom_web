"""Read-only people totals for one event (including children) or one subevent."""

from collections import defaultdict
import json
from math import fsum
from typing import Literal

from fastapi import Depends
from pydantic import BaseModel
from sqlalchemy import and_, or_

import access
from auth import get_current_user
from database import (
    ContributionORM, EventORM, RoleAssignmentORM, SeasonORM, SubeventORM, UserORM, db,
)
from domain_contract import UserReference
from errors import Forbidden, NotFound
from event_workspace_models import EventWorkspaceMetaORM
from leadership_bonuses import SUBEVENT_BONUSES, subevent_bonuses
from models import User
from scoped_kkr import (
    KkrTask, bonus_credit, frozen_credits, live_credits, participant_refs,
    scoped_tasks, task_breakdown, task_totals,
)
from service_account import visible


EventRole = Literal["event_leader", "event_deputy", "subevent_leader", "subevent_deputy", "organizer", "subevent_hr"]
LEADERS = {
    "event_leader": "event_leader", "deputy_event_leader": "event_deputy",
    "subevent_leader": "subevent_leader", "deputy_subevent_leader": "subevent_deputy",
}


class Person(BaseModel):
    user: UserReference
    roles: list[EventRole]
    task_count: int
    hours: float | None
    task_score: float
    volunteer_score: float | None
    head_merit_score: float | None
    leadership_bonus_score: float
    total_score: float


class EventKkr(BaseModel):
    season_id: str
    includes_volunteering: bool
    people: list[Person]


class SubeventKkr(EventKkr):
    tasks: list[KkrTask]


def _team(session, scopes, children):
    roles = defaultdict(set)
    leaders = session.query(RoleAssignmentORM.user_id, RoleAssignmentORM.role).filter(
        RoleAssignmentORM.role.in_(LEADERS),
        or_(*(and_(RoleAssignmentORM.scope_kind == kind, RoleAssignmentORM.scope_id.in_(ids))
              for kind, ids in scopes.items())),
    )
    for uid, role in leaders:
        roles[uid].add(LEADERS[role])
    for child in children:
        for uid in json.loads(child.organizer_user_ids_json or "[]"):
            roles[uid].add("organizer")
    for (uid,) in session.query(EventWorkspaceMetaORM.hr_user_id).filter(
        EventWorkspaceMetaORM.owner_kind == "subevent", EventWorkspaceMetaORM.owner_id.in_(scopes["subevent"]),
        EventWorkspaceMetaORM.hr_user_id.isnot(None),
    ):
        roles[uid].add("subevent_hr")
    # Only current, active users start with zero. Historical credits retain their own accounting identity.
    active = session.query(UserORM.user_id).filter(
        UserORM.user_id.in_(roles), UserORM.account_state == "active", UserORM.banned.is_(False), visible(),
    )
    order = [*LEADERS.values(), "organizer", "subevent_hr"]
    return {f"participant-{uid}": [role for role in order if role in roles[uid]] for (uid,) in active}


def summary(kind, identifier, uid):
    if not access.allowed(uid, f"{kind}.kkr.view", kind, identifier):
        raise Forbidden("No access to KKR for this event or subevent")
    with db._session() as session:
        parent = kind == "event"
        if parent:
            event = session.get(EventORM, identifier)
            children = session.query(SubeventORM).filter_by(event_id=identifier).all()
        else:
            child = session.get(SubeventORM, identifier)
            children = [child] if child else []
            event = session.get(EventORM, child.event_id) if child else None
        if not event:
            raise NotFound("Event not found")
        season = session.get(SeasonORM, event.season_id)
        if not season:
            raise NotFound("Season not found")

        sub_ids = {child.subevent_id for child in children}
        scopes = {"subevent": sub_ids}
        sources = dict.fromkeys({"subevent_task", *SUBEVENT_BONUSES}, sub_ids)
        if parent:
            scopes["event"] = {identifier}
            sources["event_task"] = {identifier}
            if access.allowed(uid, "merit.view.head_merit", kind, identifier):
                sources["head_merit"] = {identifier}
        # A subevent lead may see task scores without access to volunteer credits.
        if access.allowed(uid, "merit.view.subevent_volunteer", kind, identifier):
            sources["subevent_volunteer"] = sub_ids

        tasks, assignments = scoped_tasks(session, season, scopes, uid, include_tasks=not parent)
        ledger = session.query(ContributionORM).filter(
            ContributionORM.season_id == season.season_id,
            or_(*(and_(ContributionORM.source_kind == source, ContributionORM.source_id.in_(ids))
                  for source, ids in sources.items())),
        )
        raw = {row.contribution_id: row for row in ledger}
        if season.state == "closed":
            credits = frozen_credits(session, season.season_id, sources, raw, assignments, area="event")
        else:
            bonuses, _ = subevent_bonuses(session, season.season_id, children, raw.values())
            credits = list(live_credits(session, raw, assignments))
            credits.extend(bonus_credit(session, row) for row in bonuses)
        team = _team(session, scopes, children)
        by_person = defaultdict(list, {person: [] for person in team})
        for credit in credits:
            by_person[credit.participant_id].append(credit)
        refs = participant_refs(session, by_person)
        people = []
        for person, rows in by_person.items():
            people.append(dict(
                user=refs[person], roles=team.get(person, []), **task_totals(rows),
                volunteer_score=(fsum(row.score for row in rows if row.kind == "subevent_volunteer")
                                 if "subevent_volunteer" in sources else None),
                head_merit_score=(fsum(row.score for row in rows if row.kind == "head_merit")
                                  if "head_merit" in sources else None),
                leadership_bonus_score=fsum(row.score for row in rows if row.kind in SUBEVENT_BONUSES),
                total_score=fsum(row.score for row in rows),
            ))
        people.sort(key=lambda row: (-row["total_score"], row["user"].display_name.casefold()))
        result = dict(season_id=season.season_id, includes_volunteering="subevent_volunteer" in sources, people=people)
        if not parent:
            result["tasks"] = task_breakdown(tasks, by_person, refs)
        return result


def register_routes(router):
    @router.get("/events/{event_id}/kkr", response_model=EventKkr)
    def event_summary(event_id: str, cur: User = Depends(get_current_user)):
        return summary("event", event_id, cur.user_id)

    @router.get("/subevents/{subevent_id}/kkr", response_model=SubeventKkr)
    def subevent_summary(subevent_id: str, cur: User = Depends(get_current_user)):
        return summary("subevent", subevent_id, cur.user_id)
