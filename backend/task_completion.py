"""Recorded completion and the one-time switch to calendar-day accounting."""

from datetime import datetime, timezone


def kkr_issue_date(created_at, planned_start):
    """Use the task's planned start, with the creation date for legacy tasks."""
    return planned_start or created_at


def _moment(value):
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)


def completion_at(session, task, meta=None, *, deadline_at=None):
    from database import TaskActivityORM, TaskTrackerORM

    if meta is None:
        meta = session.query(TaskTrackerORM).filter_by(task_id=task.task_id).one_or_none()
    if not meta or not meta.closed_at:
        return None
    closed = _moment(meta.closed_at)
    if closed is None:
        return None
    candidates = []
    for (recorded,) in session.query(TaskActivityORM.created_at).filter(
        TaskActivityORM.task_id == task.task_id,
        TaskActivityORM.kind == "status_changed",
        TaskActivityORM.to_status.in_(("completed", "submitted")),
    ):
        moment = _moment(recorded)
        if moment and moment <= closed:
            candidates.append((moment, recorded))
    deadline_at = deadline_at or task.deadline_at
    deadline = _moment(deadline_at)
    if deadline:
        candidates.append((deadline, deadline_at))
    # A close-only task with no deadline still has a recorded date.
    return max(candidates, key=lambda value: value[0])[1] if candidates else meta.closed_at


def migrate_calendar_accounting():
    from database import AssignmentORM, ContributionORM, SeasonORM, TaskORM, TaskTrackerORM, db
    from domain_models import MigrationORM
    from season_formula import _changes, season_rules
    from season_summaries import refresh

    version = "kkr-calendar-days-v1"
    with db.atomic(), db._session() as session:
        if session.get(MigrationORM, version):
            return
        stamp = datetime.now(timezone.utc).isoformat()
        for season in session.query(SeasonORM).filter(SeasonORM.state != "closed").all():
            rows = session.query(AssignmentORM, TaskORM, TaskTrackerORM).select_from(ContributionORM).join(
                AssignmentORM, AssignmentORM.assignment_id == ContributionORM.assignment_id
            ).join(TaskORM, TaskORM.task_id == AssignmentORM.task_id).join(
                TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id
            ).filter(ContributionORM.season_id == season.season_id, TaskTrackerORM.status == "closed",
                     TaskTrackerORM.historical_entry.is_(False))
            dates = {}
            changed = False
            for row, task, meta in rows:
                # Old batch saves used the closure stamp. Keep independently recorded dates.
                previous = row.effective_completed_at
                if previous and (not _moment(meta.closed_at) or _moment(previous) != _moment(meta.closed_at)):
                    continue
                if task.task_id not in dates:
                    dates[task.task_id] = completion_at(session, task, meta)
                value = dates[task.task_id]
                if value and value != previous:
                    row.effective_completed_at = value
                    meta.assessment_revision += 1
                    changed = True
            session.flush()
            rules, rule_version = season_rules(session, season.season_id)
            for entry, score in _changes(session, season, rules):
                if entry.score != score:
                    entry.score = score
                    entry.calculation_version = rule_version
                    entry.updated_at = stamp
                    changed = True
            if changed:
                refresh(session, season.season_id, None, "Пересчёт ККР по календарным дням")
        session.add(MigrationORM(version=version, completed_at=stamp, report_json="{}"))
