"""Public task participation is separate from immutable personal accounting outcomes."""

import json
import uuid
from database import db, TaskORM, TaskRosterORM, AssignmentORM, UserORM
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


def change(task_id, actor, expected_revision, command, target_uid=None):
    with db.atomic():
        with db._session() as session:
            task = visible_task(session, task_id, actor)
            from tracker import is_control_task

            if is_control_task(session, task_id):
                raise Forbidden("Control epic participants are managed automatically")
            meta = metadata(session, task)
            if task.revision != expected_revision:
                raise revision_conflict()
            if meta.task_type == BACKLOG and command in {"join", "take", "assign"}:
                raise InvalidInput("Backlogs do not have assignees", "backlog_has_no_assignees")
            if meta.status == "cancelled" and command in {"take", "join", "assign"}:
                raise Conflict("Reopen the cancelled task before assigning work", "task_cancelled")
            other_participant = command in {"remove", "assign", "add_watcher", "remove_watcher"}
            uid = target_uid if other_participant else actor
            if command in {"join", "take", "assign", "watch", "add_watcher"}:
                from service_account import refuse

                refuse(session, uid)  # never an assignee or watcher (owner, 2026-11-08)
            from task_queues import task_queue
            from tracker import can_invite_task_watcher

            invites_watcher = command == "add_watcher" and can_invite_task_watcher(
                session, task, actor, task_queue(session, task)
            )
            if (
                other_participant
                and not invites_watcher
                and not can_manage_task_roster(session, task, actor)
                and not (
                    command == "remove"
                    and uid == actor
                    and is_assignee_with_roster_access(session, task, actor)
                )
            ):
                raise Forbidden("Changing other participants requires independent task access")
            ensure_roster(session, task, meta)
            if command == "take" and not can_change_status(session, task, actor, "in_progress"):
                raise Forbidden("Only the task author may reopen a closed task")
            if command in {"join", "take", "assign"} and creates_closed_assignment(
                session, task, actor, uid
            ):
                raise season_closed(
                    "Only the chair, deputies and HR master add assignees in a closed season"
                )
            if command == "assign":
                from task_queues import active

                if not uid or not active(session, uid):
                    raise InvalidInput("Assignee must be active and approved")
                if not db.can_read_task(uid, task, session):
                    from support import is_support_queue

                    queue = task_queue(session, task)
                    if queue and is_support_queue(session, queue):
                        raise Forbidden("Support access is delegated by support leaders")
                    from tracker_collaboration import can_invite_assignee, approve_assignment_access

                    if not can_invite_assignee(session, task, actor, queue):
                        raise Forbidden(
                            "Сначала согласуйте доступ через призыв",
                            "task_access_approval_required",
                        )
                    approve_assignment_access(session, task, uid, actor)
                    # The notification's ACL lookup must see the newly approved grant.
                    session.flush()
            grant_watcher_access = False
            if command == "add_watcher":
                from task_queues import active

                if not uid or not active(session, uid):
                    raise InvalidInput("Watcher must be active and approved")
                if not db.can_read_task(uid, task, session):
                    if not invites_watcher:
                        raise Forbidden(
                            "Watcher must already have access to this task",
                            "task_access_approval_required",
                        )
                    grant_watcher_access = True
            member = _member(session, task, uid)
            old_roles = _current_roles(session, task)
            if command == "remove" and (not member or member.role != "assignee"):
                raise NotFound("Current task assignee not found")
            if command == "unwatch" and (not member or member.role != "watcher"):
                raise Conflict("User is not a task watcher")
            if command == "remove_watcher" and (not member or member.role != "watcher"):
                raise NotFound("Current task watcher not found")
            if (
                command in {"watch", "add_watcher"}
                and member
                and member.role in {"watcher", "assignee"}
            ):
                return db.get_task(task_id, actor)
            if command in {"join", "assign"} and member and member.role == "assignee":
                return db.get_task(task_id, actor)
            if (
                command == "take"
                and member
                and member.role == "assignee"
                and meta.status == "in_progress"
                and not meta.legacy_mixed_statuses
            ):
                return db.get_task(task_id, actor)
            previous_role = member.role if member else "left"
            if not member:
                member = TaskRosterORM(task_id=task_id, user_id=uid, role="left", created_at=now())
                session.add(member)
            stamp = now()
            old_status = meta.status
            session.info["tracker_batch"] = True
            departing_grant = None
            response = None
            try:
                if command in {"join", "take", "assign"}:
                    assignment = (
                        session.get(AssignmentORM, member.assignment_id)
                        if member.assignment_id
                        else None
                    )
                    if not assignment:
                        # Reuse the most recent personal ledger row; never duplicate a past credit.
                        assignment = (
                            session.query(AssignmentORM)
                            .filter_by(task_id=task_id, assignee_user_id=uid)
                            .order_by(
                                AssignmentORM.created_at.desc(), AssignmentORM.assignment_id.desc()
                            )
                            .first()
                        )
                    if not assignment:
                        assignment = AssignmentORM(
                            assignment_id="assignment-" + str(uuid.uuid4()),
                            task_id=task_id,
                            assignee_user_id=uid,
                            status="assigned",
                            hours=0,
                            revision=1,
                            created_at=stamp,
                        )
                        session.add(assignment)
                    member.assignment_id = assignment.assignment_id
                    member.role = "assignee"
                    if command in {"join", "assign"}:
                        revisions = json.loads(meta.public_revisions_json or "{}")
                        revisions[assignment.assignment_id] = (
                            revisions.get(assignment.assignment_id, 0) + 1
                        )
                        meta.public_revisions_json = json.dumps(revisions)
                        public = json.loads(meta.public_statuses_json or "{}")
                        public[assignment.assignment_id] = meta.status
                        meta.public_statuses_json = json.dumps(public)
                elif command == "remove":
                    member.role = "watcher"
                    assignment = (
                        session.get(AssignmentORM, member.assignment_id)
                        if member.assignment_id
                        else None
                    )
                    if assignment:
                        revisions = json.loads(meta.public_revisions_json or "{}")
                        revisions[assignment.assignment_id] = (
                            revisions.get(assignment.assignment_id, 1) + 1
                        )
                        meta.public_revisions_json = json.dumps(revisions)
                        public = json.loads(meta.public_statuses_json or "{}")
                        public[assignment.assignment_id] = "closed"
                        meta.public_statuses_json = json.dumps(public)
                elif command in {"watch", "add_watcher"}:
                    member.role = "watcher"
                    if grant_watcher_access:
                        from tracker_collaboration import grant_task_access, WATCHER_GRANT

                        grant_task_access(session, task_id, uid, actor, source=WATCHER_GRANT)
                        session.flush()
                elif command in {"unwatch", "remove_watcher"}:
                    member.role = "left"
                    from tracker_collaboration import WATCHER_GRANT
                    from tracker_collaboration_models import TaskAccessGrantORM

                    grant = session.get(TaskAccessGrantORM, (task_id, uid))
                    if grant and grant.active and grant.source == WATCHER_GRANT:
                        departing_grant = grant
                else:
                    raise Conflict("Unknown roster command")
                if command == "take":
                    # One public command: joining never resets an existing private ledger row.
                    meta.status = "in_progress"
                    meta.legacy_mixed_statuses = False
                    public = json.loads(meta.public_statuses_json or "{}")
                    revisions = json.loads(meta.public_revisions_json or "{}")
                    for assignment in participants(session, task_id):
                        public[assignment.assignment_id] = "in_progress"
                        revisions[assignment.assignment_id] = (
                            revisions.get(assignment.assignment_id, 0) + 1
                        )
                    meta.public_statuses_json = json.dumps(public)
                    meta.public_revisions_json = json.dumps(revisions)
                member.updated_at = stamp
                task.revision += 1
                after_roles = _current_roles(session, task)
                changes = [
                    dict(
                        field="assignees" if role == "assignee" else "watchers",
                        label="Исполнители (ID)" if role == "assignee" else "Наблюдатели (ID)",
                        before=old_roles[role],
                        after=after_roles[role],
                    )
                    for role in old_roles
                    if old_roles[role] != after_roles[role]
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
                if command == "take" and old_status != "in_progress":
                    activity(
                        session,
                        task,
                        "status_changed",
                        actor,
                        "Изменён статус задачи",
                        at=stamp,
                        before=old_status,
                        after="in_progress",
                    )
                from notifications import emit

                recipients = {
                    m.user_id for m in roster(session, task_id) if m.role in {"assignee", "watcher"}
                } | {task.created_by_user_id}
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
                                participant_id=uid,
                                previous_role=previous_role,
                                role=member.role,
                                status=meta.status,
                                deadline_at=task.deadline_at,
                            ),
                        ),
                        "task-roster:" + task_id + ":" + str(task.revision),
                        actor,
                    )
                if command == "take" and old_status != "in_progress":
                    emit(
                        session,
                        readers,
                        "task_status_changed",
                        dict(
                            task_id=task_id,
                            title=task.title,
                            status="in_progress",
                            task_details=dict(
                                previous_status=old_status,
                                status="in_progress",
                                deadline_at=task.deadline_at,
                            ),
                        ),
                        "task-status:" + task_id + ":" + str(task.revision),
                        actor,
                    )
                if departing_grant is not None:
                    # The command acknowledges the new roster even when the actor loses their
                    # own read access. Subsequent requests see the revoked grant.
                    if command == "unwatch":
                        session.flush()
                        response = db.get_task(task_id, actor)
                    departing_grant.active = False
                    departing_grant.revoked_at = stamp
                session.commit()
            finally:
                session.info.pop("tracker_batch", None)
            return response if response is not None else db.get_task(task_id, actor)
