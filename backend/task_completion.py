"""Recorded task completion, personal corrections and accounting upgrades."""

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


def completion_at(session, task, meta=None):
    """Use the final recorded transition by closure. Direct closure is also allowed."""
    from database import TaskTrackerORM

    if meta is None:
        meta = session.query(TaskTrackerORM).filter_by(task_id=task.task_id).one_or_none()
    if not meta or not _moment(meta.closed_at):
        return None
    return _last_transition(session, task, meta) or meta.closed_at


def _last_transition(session, task, meta):
    from database import TaskActivityORM

    closed = _moment(meta.closed_at)
    candidates = []
    for (recorded,) in session.query(TaskActivityORM.created_at).filter(
        TaskActivityORM.task_id == task.task_id,
        TaskActivityORM.kind == "status_changed",
        TaskActivityORM.to_status.in_(("completed", "submitted")),
    ):
        moment = _moment(recorded)
        if moment and moment <= closed:
            candidates.append((moment, recorded))
    return max(candidates, key=lambda value: value[0])[1] if candidates else None


def _legacy_automatic(task, meta, transition, *, before_calendar):
    """Reconstruct only the timestamp the old automatic rule would have saved."""
    if before_calendar:
        return _moment(meta.closed_at)
    candidates = [_moment(transition), _moment(task.deadline_at)]
    return max(filter(None, candidates), default=_moment(meta.closed_at))


def migrate_calendar_accounting():
    from database import AssignmentORM, SeasonORM, TaskORM, TaskTrackerORM, db
    from domain_models import MigrationORM
    from season_formula import _changes, season_rules
    from season_summaries import refresh

    calendar = "kkr-calendar-days-v1"
    version = "kkr-last-completed-v2"
    with db.atomic(), db._session() as session:
        before_calendar = session.get(MigrationORM, calendar) is None
        if session.get(MigrationORM, version):
            return
        stamp = datetime.now(timezone.utc).isoformat()
        for season in session.query(SeasonORM).filter(SeasonORM.state != "closed").all():
            rows = (
                session.query(AssignmentORM, TaskORM, TaskTrackerORM)
                .join(TaskORM, TaskORM.task_id == AssignmentORM.task_id)
                .join(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
                .filter(
                    TaskORM.season_id == season.season_id,
                    TaskTrackerORM.closed_at.isnot(None),
                    TaskTrackerORM.historical_entry.is_(False),
                    AssignmentORM.completion_overridden.is_(None),
                    (
                        AssignmentORM.effective_completed_at.isnot(None)
                        | AssignmentORM.status.in_(("accepted", "not_completed"))
                    ),
                )
            )
            dates = {}
            changed = set()
            for row, task, meta in rows:
                if not _moment(meta.closed_at):
                    continue
                if task.task_id not in dates:
                    transition = _last_transition(session, task, meta)
                    legacy = _legacy_automatic(
                        task, meta, transition, before_calendar=before_calendar
                    )
                    dates[task.task_id] = transition or meta.closed_at, legacy
                value, legacy = dates[task.task_id]
                previous = row.effective_completed_at
                row.completion_overridden = bool(previous and _moment(previous) != legacy)
                if not row.completion_overridden and value != previous:
                    row.effective_completed_at = value
                    meta.assessment_revision += 1
                    changed.add(row.assignment_id)
            session.flush()
            if not changed and not before_calendar:
                continue
            rules, rule_version = season_rules(session, season.season_id)
            refreshed = bool(changed)
            for entry, score in _changes(session, season, rules):
                if not before_calendar and entry.assignment_id not in changed:
                    continue
                if entry.score != score:
                    entry.score = score
                    entry.calculation_version = rule_version
                    entry.updated_at = stamp
                    refreshed = True
            if refreshed:
                refresh(
                    session, season.season_id, None, "Пересчёт ККР по фактической дате выполнения"
                )
        if before_calendar:
            session.add(MigrationORM(version=calendar, completed_at=stamp, report_json="{}"))
        session.add(MigrationORM(version=version, completed_at=stamp, report_json="{}"))
