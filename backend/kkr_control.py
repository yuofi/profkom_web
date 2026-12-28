"""Season controls and reminders share one projection of readable work."""
from collections import defaultdict
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from fastapi import Depends
from sqlalchemy.orm import joinedload

import access
from database import (db, AssignmentORM, BlockORM, EventORM, LeadershipORM, NotificationORM,
                      RoleAssignmentORM, SeasonORM, SubeventORM, TaskORM, TaskQueueORM,
                      TaskTrackerORM, UserORM, _user_to_ref_dc)
from domain_models import BlockMetaORM
from errors import Conflict, Forbidden, NotFound
from models import User
from notifications import emit
from participation import dt
from read_context import cached
from service_account import visible
from task_queues import readable_tasks
from tracker_status import public_status

COOLDOWN = timedelta(hours=3)
KIND = "task_kkr_summon"


def now():
    return datetime.now(timezone.utc)


def _block_fallback(session):
    """Without a current team lead, prefer the active HR master to site leadership."""
    from notifications import recipients_among

    candidates = access.holders(["task.review"])
    reviewers = recipients_among(session, candidates, lambda uid: access.allowed(uid, "task.review"))
    masters = {uid for uid in reviewers if access.HR_MASTER in access.relations(uid)}
    return masters or {uid for uid in reviewers if access.TACHKI & access.relations(uid)}


def _block_scopes(session, roles, active_ids, work):
    fallback = None
    for block, meta in session.query(BlockORM, BlockMetaORM).join(
        BlockMetaORM, BlockMetaORM.legacy_name == BlockORM.name
    ):
        key = ("block", block.name)
        archived = bool(meta.archived_at)
        # A saved roster documents the archive. It cannot receive a new summons.
        if archived and work is not None and key not in work:
            continue
        leaders = set() if archived else (roles[key] | {block.master_user_id}) & active_ids
        if not leaders and (work is None or key in work):
            if fallback is None:
                fallback = _block_fallback(session)
            leaders = fallback
        title = f"Блок {block.name}" + (" (архив)" if archived else "")
        yield key, meta.block_id, title, leaders


def _scopes(session, season_id, active_ids, work):
    """Current leaders of each team. A parent event does not inherit child obligations."""
    roles = defaultdict(set)
    for row in session.query(RoleAssignmentORM).filter(RoleAssignmentORM.role.in_(
        ("deputy_master", "event_leader", "deputy_event_leader", "subevent_leader", "deputy_subevent_leader")
    )):
        roles[row.scope_kind, row.scope_id].add(row.user_id)
    yield from _block_scopes(session, roles, active_ids, work)
    events = {e.event_id: e.title for e in session.query(EventORM).filter_by(season_id=season_id)}
    for eid, title in events.items():
        key = ("event", eid)
        yield key, eid, title, roles[key]
    for sub in session.query(SubeventORM).filter(SubeventORM.event_id.in_(events)):
        key = ("subevent", sub.subevent_id)
        yield key, sub.subevent_id, f"{events[sub.event_id]} · {sub.title}", roles[key]
    leadership = session.get(LeadershipORM, 1)
    yield ("chair", "chair"), "chair", "Работа председателя", {leadership.chair_user_id} if leadership else set()


def _active_people(session):
    return session.query(UserORM).filter(
        visible(), UserORM.banned.is_(False), UserORM.account_state == "active")


def _teams(session, season_id, work=()):
    people = {u.user_id: u for u in _active_people(session).options(joinedload(UserORM.contact))}
    teams = {key: (identity, title, leaders.intersection(people))
             for key, identity, title, leaders in _scopes(session, season_id, people.keys(), work)}
    return people, teams


def _work(session, season_id, uid):
    """Return one row per readable work ticket. Incomplete assignments count only once."""
    from tracker import PUBLIC_ACTIVE
    missing = defaultdict(list)
    for tid, person in session.query(AssignmentORM.task_id, AssignmentORM.assignee_user_id).join(
        TaskORM, TaskORM.task_id == AssignmentORM.task_id
    ).filter(TaskORM.season_id == season_id, AssignmentORM.status != "cancelled",
             (AssignmentORM.hours.is_(None) | AssignmentORM.evaluation.is_(None))):
        missing[tid].append(person)
    # A working epic has its own ledger. Never join children or multiply rows
    # by the number of people assigned to the epic.
    has_work = session.query(AssignmentORM.assignment_id).filter(
        AssignmentORM.task_id == TaskORM.task_id, AssignmentORM.status != "cancelled"
    ).exists()
    rows = session.query(TaskORM, TaskTrackerORM, TaskQueueORM.key).join(
        TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id
    ).outerjoin(TaskQueueORM, TaskQueueORM.queue_id == TaskTrackerORM.queue_id).filter(
        TaskORM.season_id == season_id,
        (TaskTrackerORM.task_type == "task") | ((TaskTrackerORM.task_type == "epic") & has_work)
    ).order_by(TaskORM.title, TaskORM.task_id).all()
    tasks = {t.task_id: t for t in readable_tasks(session, [r[0] for r in rows], uid)}
    work = defaultdict(list)
    for task, meta, queue_key in rows:
        status = public_status(meta.status)
        if task.task_id not in tasks or not (status in PUBLIC_ACTIVE or (status == "closed" and missing[task.task_id])):
            continue
        key = f"{queue_key}-{meta.queue_number}" if queue_key else None
        item = dict(task_id=task.task_id, task_key=key, title=task.title, task_type=meta.task_type)
        work[task.scope_kind, task.scope_id].append((task, item, missing[task.task_id] if status == "closed" else []))
    return work


def _prefix(season_id):
    return f"kkr-summon:{season_id}:"


def _timing(session, season_id):
    last = session.query(NotificationORM.created_at).filter(
        NotificationORM.kind == KIND,
        NotificationORM.event_key.startswith(_prefix(season_id), autoescape=True)
    ).order_by(NotificationORM.created_at.desc()).first()
    return dict(last_sent_at=last[0] if last else None,
                next_allowed_at=(dt(last[0]) + COOLDOWN).isoformat() if last else None)


def projection(season_id, uid, *, personal=False, timing_only=False):
    if not personal and not access.allowed(uid, "summary.view"):
        raise Forbidden("Summary reader required")
    with db._session() as session:
        season = session.get(SeasonORM, season_id)
        if not season:
            raise NotFound("Season not found")
        can_send = not personal and access.allowed(uid, "kkr.remind", state=season.state)
        timing = _timing(session, season_id) if can_send else {}
        if timing_only:
            return timing
        work = _work(session, season_id, uid)
        people, teams = _teams(session, season_id, work)
        result = []
        for key, (identity, title, leaders) in teams.items():
            if personal and (uid not in leaders or not work[key]):
                continue
            open_tasks, incomplete = [], []
            for _, item, missing in work[key]:
                if missing:
                    item["missing_assignees"] = [] if personal else [
                        asdict(_user_to_ref_dc(people[i])) for i in missing if i in people]
                    incomplete.append(item)
                else:
                    open_tasks.append(item)
            result.append(dict(control_id=f"{key[0]}:{identity}", source_kind=key[0], source_id=identity,
                               title=title, status="closed" if season.state == "closed" else "open",
                               responsibles=[] if personal else [asdict(_user_to_ref_dc(people[i])) for i in sorted(leaders)],
                               open_tasks=open_tasks, missing_tasks=incomplete, missing_count=len(incomplete)))
        return dict(items=result, capabilities=["remind_kkr"] if can_send else [], **timing)


def _message(teams):
    lines = ["Пора заполнить ККР"]
    for row in teams:
        lines.append(f"{row['title']} — закрыть задач: {row['open']}, заполнить ККР: {row['missing']}")
    if len(teams) > 1:
        lines.append(f"Итого — закрыть задач: {sum(t['open'] for t in teams)}, заполнить ККР: {sum(t['missing'] for t in teams)}")
    return "\n".join(lines)


def notification(session, uid, payload):
    """A transfer must not expose the previous team's counts to its former lead."""
    from task_queues import active
    if not active(session, uid):
        return None
    # Keep historical counts after completion but recheck the current recipient.
    def current_teams():
        ids = _active_people(session).with_entities(UserORM.user_id)
        scopes = _scopes(session, payload["season_id"], {row[0] for row in ids}, work=None)
        return frozenset((key[0], identity) for key, identity, _, leaders in scopes if uid in leaders)

    authorized = cached(session, "kkr.notification", (uid, payload["season_id"]),
                        current_teams, copy_result=False)
    rows = [r for r in payload["teams"] if (r["kind"], r["id"]) in authorized]
    return _message(rows) if rows else None


def remind(season_id, uid):
    # The season-wide cooldown and the complete fan-out share BEGIN IMMEDIATE.
    with db.atomic(), db._session() as session:
        season = session.get(SeasonORM, season_id)
        if not season:
            raise NotFound("Season not found")
        if not access.allowed(uid, "kkr.remind", state=season.state):
            raise Forbidden("Only HR leadership may summon in an active season")
        timing = _timing(session, season_id)
        if timing["next_allowed_at"] and dt(timing["next_allowed_at"]) > now():
            raise Conflict("Already sent", "kkr_reminder_cooldown", **timing)
        work = _work(session, season_id, uid)
        _, teams = _teams(session, season_id, work)
        by_user = defaultdict(list)
        for key, (identity, title, leaders) in teams.items():
            if work[key]:
                for leader in leaders:
                    by_user[leader].append((key, identity, title))
        event_key = _prefix(season_id) + str(uuid4())
        count = 0
        for leader, groups in by_user.items():
            # A private queue or support task cannot leak through the summary.
            allowed = {t.task_id for t in readable_tasks(session, [
                t for key, _, _ in groups for t, _, _ in work[key]], leader)}
            rows = []
            for key, identity, title in groups:
                included = [missing for t, _, missing in work[key] if t.task_id in allowed]
                if included:
                    missing = sum(bool(ids) for ids in included)
                    rows.append(dict(kind=key[0], id=identity, title=title, open=len(included)-missing, missing=missing))
            if rows:
                emit(session, [leader], KIND, dict(season_id=season_id, teams=rows), event_key)
                count += 1
        session.flush()
        return dict(recipient_count=count, **_timing(session, season_id))


def register_routes(router):
    from auth import get_current_user

    @router.get("/seasons/{season_id}/kkr-control")
    def controls(season_id: str, personal: bool = False, timing_only: bool = False, cur: User = Depends(get_current_user)):
        return projection(season_id, cur.user_id, personal=personal, timing_only=timing_only)

    @router.post("/seasons/{season_id}/kkr-control/remind")
    def remind_controls(season_id: str, cur: User = Depends(get_current_user)):
        return remind(season_id, cur.user_id)
