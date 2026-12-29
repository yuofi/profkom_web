"""First season placement for block tasks; existing accounting moves remain corrections."""

from sqlalchemy import or_

from database import SeasonORM, TaskORM, TaskTrackerORM, TaskLinkORM, AssignmentORM, ContributionORM
from errors import Conflict, Forbidden, InvalidInput, NotFound, season_closed


def can_assign(session, task, uid, facts=None):
    if task.scope_kind != "block" or task.season_id is not None:
        return False
    from tracker import can_edit_public, can_close, is_control_task
    if facts.control() if facts is not None else is_control_task(session, task.task_id):
        return False
    return can_edit_public(session, task, uid, facts) or can_close(session, task, uid, facts)


def next_season_for_task(session, task, uid, facts=None):
    """Return only the direct successor available to this block's leadership."""
    import access
    from read_context import cached
    from tracker import is_control_task, metadata, participants, task_state
    from tracker_status import public_status, TERMINAL_STATUSES

    if task.scope_kind != "block" or not task.season_id:
        return None
    state = task_state(session, task)
    if not access.allowed(uid, "task.carry_forward", "block", task.scope_id,
                          state=state, rel=facts.relations(uid) if facts else None):
        return None
    if facts.control() if facts else is_control_task(session, task.task_id):
        return None
    if public_status(metadata(session, task).status) in TERMINAL_STATUSES:
        return None
    # Reopening a ticket preserves its private KKR outcomes.
    if any(row.status in {"accepted", "not_completed"} for row in participants(session, task.task_id)):
        return None
    return cached(session, "task.next_season", task.season_id, lambda: session.query(
        SeasonORM.season_id).filter(SeasonORM.previous_season_id == task.season_id,
                                    SeasonORM.state.in_(("open", "summarizing"))).scalar())


def can_carry_forward(session, task, uid, target_id):
    """The limited block-lead permission also checks credits on former assignments."""
    if not target_id or next_season_for_task(session, task, uid) != target_id:
        return False
    return session.query(ContributionORM).join(
        AssignmentORM, ContributionORM.assignment_id == AssignmentORM.assignment_id
    ).filter(AssignmentORM.task_id == task.task_id).first() is None


def require_season(task):
    if task.scope_kind == "block" and not task.season_id:
        raise Conflict("Select a season before closing or assessing this task", "task_season_required")


def period(assigned, deadline, season, *, start="assigned_at", start_moved=False):
    """Seasonless tasks keep their own date ordering without an invented season end."""
    from validation import period as seasonal_period
    from participation import dt
    if season is not None:
        return seasonal_period(assigned, deadline, season.ends_at, start=start, start_moved=start_moved)
    if dt(assigned) <= dt(deadline):
        return
    if start_moved and start:
        raise InvalidInput("Assigned date must not be after the deadline", "assigned_out_of_range",
                           latest=dt(deadline).isoformat(), **{start: "out_of_range"})
    raise InvalidInput("Deadline must not be before the assigned date", "deadline_out_of_range",
                       deadline_at="out_of_range", earliest=dt(assigned).isoformat())


def creation_dates(current, season, deadline_at, deadline_all_day, planning, *,
                   historical_entry, created_by_user_id, scope_kind, scope_id, assignees, criteria_dict):
    """Normalize a new task's time window before writing any assignments."""
    from participation import dt
    from tracker_status import BACKLOG
    from validation import task_time

    deadline_at = task_time(deadline_at, all_day=deadline_all_day, end=True)
    if planning.get("task_type") == BACKLOG and (
        assignees or deadline_at is not None or deadline_all_day or
        historical_entry or any((criteria_dict or {}).values())
    ):
        raise InvalidInput("Backlogs do not have assignees, deadlines or accounting inputs", "backlog_work_fields")
    assigned_at = current.isoformat()
    if historical_entry:
        from task_queues import can_record_historical_task
        if not can_record_historical_task(created_by_user_id, scope_kind, scope_id, season, current):
            raise Forbidden("Recording past tasks is unavailable", "task_backdating_disabled")
        start = task_time(planning.get("starts_at"), all_day=bool(planning.get("starts_all_day")))
        if not start or not deadline_at or dt(deadline_at) >= current or dt(start) > dt(deadline_at):
            raise InvalidInput("Past work requires a start and a past deadline on or after it", "invalid_historical_dates")
        if season is not None and dt(deadline_at) < dt(season.starts_at):
            raise InvalidInput("Past deadline must fall within the selected season", "invalid_historical_dates")
        if season is not None and dt(start) < dt(season.starts_at):
            raise InvalidInput("Past assignment must fall within the selected season", "invalid_historical_dates")
        assigned_at = start
    if deadline_at is not None:
        period(assigned_at, deadline_at, season, start="assigned_at" if historical_entry else None)
    return assigned_at, deadline_at


def validate_season_dates(task, meta, season):
    if task.deadline_at:
        from participation import dt
        # A previously accepted past deadline can be placed in a season later.
        period(min(task.assigned_at, task.deadline_at, key=dt), task.deadline_at, season)
    else:
        from validation import validate_planned_start
        validate_planned_start(meta.starts_at, None, season)


def assign(session, task, season_id, uid):
    """Apply one first placement inside the caller's write unit; caller bumps public revision.

    Neither input/KKR records nor an already assigned season can be moved here. A
    refusal after any mixed command is rolled back by the same outer transaction.
    """
    if task.scope_kind != "block":
        raise InvalidInput("Only block tasks can select a season separately", "task_season_scope")
    if task.season_id is not None:
        raise Conflict("Use season correction to change an assigned season", "task_season_correction_required")
    if not can_assign(session, task, uid):
        raise Forbidden("Cannot select the task season", "task_season_forbidden")
    if not season_id:
        require_season(task)
    season = session.get(SeasonORM, season_id)
    if season is None:
        raise NotFound("Season not found")
    if season.state == "closed":
        raise season_closed("Cannot assign a task to a closed season")
    if season.state not in {"planned", "open", "summarizing"}:
        raise Conflict("Season is not available", "task_season_unavailable")
    from tracker import metadata, activity
    meta = metadata(session, task)
    validate_season_dates(task, meta, season)
    # Refuse corrupt/imported accounting too; never adopt a season implicitly.
    if session.query(ContributionORM).join(AssignmentORM, ContributionORM.assignment_id == AssignmentORM.assignment_id).filter(
            AssignmentORM.task_id == task.task_id).first():
        raise Conflict("Existing accounting requires a season correction", "task_season_correction_required")
    validate_linked_season(session,task,meta,season_id)
    task.season_id = season_id
    meta.assessment_revision = (meta.assessment_revision or 1) + 1
    activity(session, task, "task_updated", uid, "Указан сезон задачи", changes=[
        dict(field="season_id", label="Сезон", before=None, after=season_id)])
    return True


def validate_linked_season(session, task, meta, season_id, *, ignore_controls=False):
    from support import is_support_reference
    neighbors = set()
    if meta.parent_task_id:
        neighbors.add(meta.parent_task_id)
    neighbors.update(row.task_id for row in session.query(TaskTrackerORM.task_id).filter_by(parent_task_id=task.task_id))
    for link in session.query(TaskLinkORM).filter(or_(TaskLinkORM.source_task_id == task.task_id,
                                                     TaskLinkORM.target_task_id == task.task_id)):
        other_id = link.target_task_id if link.source_task_id == task.task_id else link.source_task_id
        if link.kind == "related" and is_support_reference(session, task, session.get(TaskORM, other_id), link.kind):
            continue
        neighbors.add(other_id)
    if ignore_controls and neighbors:
        from domain_models import KkrControlEpicORM
        neighbors.difference_update(row.task_id for row in session.query(KkrControlEpicORM.task_id).filter(
            KkrControlEpicORM.task_id.in_(neighbors)))
    if neighbors and session.query(TaskORM.task_id).filter(TaskORM.task_id.in_(neighbors),
            or_(TaskORM.season_id.is_(None), TaskORM.season_id != season_id)).first():
        # Do not disclose the linked task's title or identity when it is hidden.
        raise Conflict("Remove incompatible task hierarchy or links before selecting a season", "task_season_relations")
