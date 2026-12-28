"""Public task participation is separate from immutable personal accounting outcomes."""

import json
import uuid
from dataclasses import dataclass

from database import db, TaskRosterORM, AssignmentORM
from errors import Conflict, NotFound, Forbidden, InvalidInput, revision_conflict, season_closed
from tracker import (
    visible_task,
    metadata,
    ensure_roster,
    roster,
    participants,
    activity,
    now,
    can_manage_task_roster,
    is_assignee_with_roster_access,
    can_change_status,
)
from tracker_status import BACKLOG


def add_initial_assignee(session, task_id, uid, created_at, hours=0):
    """Create the ledger and roster rows for an assignee already validated by the caller."""
    assignment_id = f"assignment-{uuid.uuid4()}"
    session.add(
        AssignmentORM(
            assignment_id=assignment_id,
            task_id=task_id,
            assignee_user_id=uid,
            status="assigned",
            hours=hours,
            revision=1,
            created_at=created_at,
        )
    )
    session.add(
        TaskRosterORM(
            task_id=task_id,
            user_id=uid,
            role="assignee",
            assignment_id=assignment_id,
            created_at=created_at,
        )
    )
    return assignment_id


def _member(session, task, uid):
    return next((m for m in roster(session, task.task_id) if m.user_id == uid), None)


def _current_roles(session, task):
    return {
        role: [str(m.user_id) for m in roster(session, task.task_id) if m.role == role]
        for role in ("assignee", "watcher")
    }


def creates_closed_assignment(session, task, actor, uid):
    """In a closed season only the chair, the deputies and the HR master create new accounting
    rows (task.add_assignment; owner, 2026-10-31, TR-05). Current and former assignees keep
    their own row; public status changes and take by them stay allowed."""
    from tracker import task_state
    import access

    if task_state(session, task) != "closed" or access.allowed(
        actor, "task.add_assignment", task.scope_kind, task.scope_id, state="closed"
    ):
        return False
    member = _member(session, task, uid)
    if member and member.assignment_id and session.get(AssignmentORM, member.assignment_id):
        return False
    return (
        session.query(AssignmentORM.assignment_id)
        .filter_by(task_id=task.task_id, assignee_user_id=uid)
        .first()
        is None
    )


_ASSIGN_COMMANDS = {"join", "take", "assign"}
_WATCH_COMMANDS = {"watch", "add_watcher"}
_TARGETED_COMMANDS = {"remove", "assign", "add_watcher", "remove_watcher"}


def _check_task(task, meta, expected_revision, command):
    if task.revision != expected_revision:
        raise revision_conflict()
    if command not in _ASSIGN_COMMANDS:
        return
    if meta.task_type == BACKLOG:
        raise InvalidInput("Backlogs do not have assignees", "backlog_has_no_assignees")
    if meta.status == "cancelled":
        raise Conflict("Reopen the cancelled task before assigning work", "task_cancelled")


def _check_target_permission(session, task, actor, command, uid, invites_watcher):
    if command not in _TARGETED_COMMANDS or invites_watcher:
        return
    if can_manage_task_roster(session, task, actor):
        return
    if (
        command == "remove"
        and uid == actor
        and is_assignee_with_roster_access(session, task, actor)
    ):
        return
    raise Forbidden("Changing other participants is unavailable for this task")


def _approve_guest_assignment(session, task, actor, uid):
    from support import is_support_queue
    from task_queues import task_queue

    queue = task_queue(session, task)
    if queue and is_support_queue(session, queue):
        raise Forbidden("Support access is delegated by support leaders")
    from tracker_collaboration import can_invite_assignee, approve_assignment_access

    if not can_invite_assignee(session, task, actor, queue):
        raise Forbidden("Сначала согласуйте доступ через призыв", "task_access_approval_required")
    approve_assignment_access(session, task, uid, actor)
    # The notification's ACL lookup must see the newly approved grant.
    session.flush()


def _prepare_participant(session, task, meta, actor, command, uid) -> bool:
    """Check permissions before inspecting roles. Return whether to grant watcher access on add."""
    from task_queues import active, task_queue
    from tracker import can_invite_task_watcher

    if command in _ASSIGN_COMMANDS or command in _WATCH_COMMANDS:
        from service_account import refuse

        refuse(session, uid)

    invites_watcher = command == "add_watcher" and can_invite_task_watcher(
        session, task, actor, task_queue(session, task)
    )
    _check_target_permission(session, task, actor, command, uid, invites_watcher)
    ensure_roster(session, task, meta)
    if command == "take" and not can_change_status(session, task, actor, "in_progress"):
        raise Forbidden("Only the task author may reopen a closed task")
    if command in _ASSIGN_COMMANDS and creates_closed_assignment(session, task, actor, uid):
        raise season_closed(
            "Only the chair, deputies and HR master add assignees in a closed season"
        )

    if command not in {"assign", "add_watcher"}:
        return False
    if not uid or not active(session, uid):
        role = "Assignee" if command == "assign" else "Watcher"
        raise InvalidInput(f"{role} must be active and approved")
    if db.can_read_task(uid, task, session):
        return False
    if command == "assign":
        _approve_guest_assignment(session, task, actor, uid)
        return False
    if not invites_watcher:
        raise Forbidden(
            "Watcher must already have access to this task", "task_access_approval_required"
        )
    return True


def _check_removal(command, role):
    if command == "remove" and role != "assignee":
        raise NotFound("Current task assignee not found")
    if command == "unwatch" and role != "watcher":
        raise Conflict("User is not a task watcher")
    if command == "remove_watcher" and role != "watcher":
        raise NotFound("Current task watcher not found")


def _already_applied(command, role, meta):
    if command in _WATCH_COMMANDS:
        return role in {"watcher", "assignee"}
    if command in {"join", "assign"}:
        return role == "assignee"
    return (
        command == "take"
        and role == "assignee"
        and meta.status == "in_progress"
        and not meta.legacy_mixed_statuses
    )


def _assignment_for(session, member, stamp):
    """Reuse the linked or most recent personal ledger row, preserving earlier credit."""
    if member.assignment_id:
        linked = session.get(AssignmentORM, member.assignment_id)
        if linked:
            return linked

    previous = (
        session.query(AssignmentORM)
        .filter_by(task_id=member.task_id, assignee_user_id=member.user_id)
        .order_by(AssignmentORM.created_at.desc(), AssignmentORM.assignment_id.desc())
        .first()
    )
    if previous:
        return previous

    assignment = AssignmentORM(
        assignment_id="assignment-" + str(uuid.uuid4()),
        task_id=member.task_id,
        assignee_user_id=member.user_id,
        status="assigned",
        hours=0,
        revision=1,
        created_at=stamp,
    )
    session.add(assignment)
    return assignment


def _update_public_assignment(meta, assignment_id, status, *, initial_revision):
    revisions = json.loads(meta.public_revisions_json or "{}")
    revisions[assignment_id] = revisions.get(assignment_id, initial_revision) + 1
    meta.public_revisions_json = json.dumps(revisions)
    public = json.loads(meta.public_statuses_json or "{}")
    public[assignment_id] = status
    meta.public_statuses_json = json.dumps(public)


def _take_work(session, task_id, meta):
    # Taking work also updates the public status of all current assignees.
    meta.status = "in_progress"
    meta.legacy_mixed_statuses = False
    public = json.loads(meta.public_statuses_json or "{}")
    revisions = json.loads(meta.public_revisions_json or "{}")
    for assignment in participants(session, task_id):
        public[assignment.assignment_id] = "in_progress"
        revisions[assignment.assignment_id] = revisions.get(assignment.assignment_id, 0) + 1
    meta.public_statuses_json = json.dumps(public)
    meta.public_revisions_json = json.dumps(revisions)


def _change_role(session, meta, member, command, actor, stamp, *, grant_watcher_access):
    """Apply one command. A departing watcher's temporary grant stays valid until the response."""
    if command in _ASSIGN_COMMANDS:
        assignment = _assignment_for(session, member, stamp)
        member.assignment_id = assignment.assignment_id
        member.role = "assignee"
        if command == "take":
            _take_work(session, member.task_id, meta)
        else:
            _update_public_assignment(
                meta, assignment.assignment_id, meta.status, initial_revision=0
            )
    elif command == "remove":
        member.role = "watcher"
        if member.assignment_id and session.get(AssignmentORM, member.assignment_id):
            # A legacy assignee without a recorded public revision already counts as revision 1.
            _update_public_assignment(meta, member.assignment_id, "closed", initial_revision=1)
    elif command in _WATCH_COMMANDS:
        member.role = "watcher"
        if grant_watcher_access:
            from tracker_collaboration import grant_task_access, WATCHER_GRANT

            grant_task_access(session, member.task_id, member.user_id, actor, source=WATCHER_GRANT)
            session.flush()
    elif command in {"unwatch", "remove_watcher"}:
        member.role = "left"
        from tracker_collaboration import WATCHER_GRANT
        from tracker_collaboration_models import TaskAccessGrantORM

        grant = session.get(TaskAccessGrantORM, (member.task_id, member.user_id))
        if grant and grant.active and grant.source == WATCHER_GRANT:
            return grant
    else:
        raise Conflict("Unknown roster command")
    return None


@dataclass(frozen=True)
class _PreviousRoster:
    roles: dict[str, list[str]]
    participant_role: str
    status: str


def _record_changes(session, task, meta, actor, member, before, *, started):
    task_id = task.task_id
    stamp = member.updated_at
    after_roles = _current_roles(session, task)
    changes = [
        dict(
            field="assignees" if role == "assignee" else "watchers",
            label="Исполнители (ID)" if role == "assignee" else "Наблюдатели (ID)",
            before=before.roles[role],
            after=after_roles[role],
        )
        for role in before.roles
        if before.roles[role] != after_roles[role]
    ]
    if changes:
        activity(
            session,
            task,
            "roster_changed",
            actor,
            "Изменён состав участников задачи",
            at=stamp,
            changes=changes,
        )
    if started:
        activity(
            session,
            task,
            "status_changed",
            actor,
            "Изменён статус задачи",
            at=stamp,
            before=before.status,
            after="in_progress",
        )
    from notifications import emit
    from tracker import current_author

    recipients = {
        m.user_id for m in roster(session, task_id) if m.role in {"assignee", "watcher"}
    }
    if author := current_author(session, task):
        recipients.add(author)
    readers = [u for u in recipients if db.can_read_task(u, task, session)]
    if changes:
        emit(
            session,
            readers,
            "task_roster_changed",
            dict(
                task_id=task_id,
                title=task.title,
                task_details=dict(
                    participant_id=member.user_id,
                    previous_role=before.participant_role,
                    role=member.role,
                    status=meta.status,
                    deadline_at=task.deadline_at,
                ),
            ),
            "task-roster:" + task_id + ":" + str(task.revision),
            actor,
        )
    if started:
        emit(
            session,
            readers,
            "task_status_changed",
            dict(
                task_id=task_id,
                title=task.title,
                status="in_progress",
                task_details=dict(
                    previous_status=before.status,
                    status="in_progress",
                    deadline_at=task.deadline_at,
                ),
            ),
            "task-status:" + task_id + ":" + str(task.revision),
            actor,
        )


def leave_all_tasks(session, uid, actor, stamp):
    """Retire public roles without deleting work or turning an assignee into a watcher."""
    from database import TaskORM, TaskTrackerORM

    # Legacy tasks may have an assignment ledger but no public roster yet.
    legacy = (session.query(TaskORM)
              .join(AssignmentORM, AssignmentORM.task_id == TaskORM.task_id)
              .outerjoin(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
              .filter(AssignmentORM.assignee_user_id == uid,
                      TaskTrackerORM.roster_initialized.is_not(True)))
    for task in legacy:
        ensure_roster(session, task, metadata(session, task))
    session.flush()
    for member in session.query(TaskRosterORM).filter(
        TaskRosterORM.user_id == uid, TaskRosterORM.role.in_(("assignee", "watcher"))
    ):
        task = session.get(TaskORM, member.task_id)
        meta = metadata(session, task)
        if member.role == "assignee" and member.assignment_id:
            _update_public_assignment(meta, member.assignment_id, "closed", initial_revision=1)
        member.role = "left"
        member.updated_at = stamp
        task.revision += 1
        activity(session, task, "roster_changed", actor, "Участник выбыл при архивации аккаунта",
                 at=stamp)


def change(task_id, actor, expected_revision, command, target_uid=None):
    from tracker import is_control_task

    with db.atomic(), db._session() as session:
        task = visible_task(session, task_id, actor, write=True)
        if is_control_task(session, task_id):
            raise Forbidden("Control epic participants are managed automatically")
        meta = metadata(session, task)
        _check_task(task, meta, expected_revision, command)

        uid = target_uid if command in _TARGETED_COMMANDS else actor
        grant_watcher_access = _prepare_participant(session, task, meta, actor, command, uid)
        member = _member(session, task, uid)
        before = _PreviousRoster(
            roles=_current_roles(session, task),
            participant_role=member.role if member else "left",
            status=meta.status,
        )
        _check_removal(command, before.participant_role)
        if _already_applied(command, before.participant_role, meta):
            return db.get_task(task_id, actor)

        if not member:
            member = TaskRosterORM(task_id=task_id, user_id=uid, role="left", created_at=now())
            session.add(member)
        stamp = now()
        session.info["tracker_batch"] = True
        response = None
        try:
            departing_grant = _change_role(
                session,
                meta,
                member,
                command,
                actor,
                stamp,
                grant_watcher_access=grant_watcher_access,
            )
            member.updated_at = stamp
            task.revision += 1
            started = command == "take" and before.status != "in_progress"
            _record_changes(session, task, meta, actor, member, before, started=started)
            if departing_grant is not None:
                # The departing watcher can still read this response, then loses access.
                if uid == actor:
                    session.flush()
                    response = db.get_task(task_id, actor)
                departing_grant.active = False
                departing_grant.revoked_at = stamp
            session.commit()
        finally:
            session.info.pop("tracker_batch", None)
        return response if response is not None else db.get_task(task_id, actor)
