"""Aware UTC dates and immutable closed event metadata."""

from errors import Conflict, InvalidInput
from participation import dt
from validation import season_limit, task_time, timestamp


def series_already_used():
    return Conflict("Subevent series already used in this event", "subevent_series_used")


def schedule_exceeds(start, end, all_day, limit):
    # The calendar stores the last all-day date at Moscow midnight. A start
    # without an explicit end still occupies that entire day.
    if start and dt(start) > limit:
        return True
    if all_day and (end or start):
        end = task_time(end or start, all_day=True, end=True)
    return bool(end and dt(end) > limit)


def event_after_end(session, events, ends_at):
    """Check all main announcements against a changed limit in one metadata read."""
    from event_workspace_models import EventWorkspaceMetaORM as Meta

    all_day = {row.owner_id for row in session.query(Meta.owner_id).filter(
        Meta.owner_kind == "event", Meta.owner_id.in_([ev.event_id for ev in events]),
        Meta.all_day.is_(True),
    )}
    limit = season_limit(ends_at)
    for event in events:
        if schedule_exceeds(event.starts_at, event.ends_at, event.event_id in all_day, limit):
            return event.title
    return None


def dates(season, starts_at, ends_at, *, all_day=False):
    start = timestamp(starts_at) if starts_at is not None else None
    end = timestamp(ends_at) if ends_at is not None else None
    if start and end and dt(start) > dt(end):
        raise InvalidInput("Event dates are reversed")
    if schedule_exceeds(start, end, all_day, season_limit(season.ends_at)):
        raise InvalidInput("Event dates exceed season")
    return start, end


def subevent_after_end(session, event_ids, ends_at):
    """Return a conflicting child title, ignoring legacy children without dates."""
    from database import SubeventORM
    from event_workspace_models import EventWorkspaceMetaORM

    meta = EventWorkspaceMetaORM
    rows = (
        session.query(SubeventORM.title, meta.starts_at, meta.ends_at, meta.all_day)
        .join(meta, meta.owner_id == SubeventORM.subevent_id)
        .filter(meta.owner_kind == "subevent", SubeventORM.event_id.in_(event_ids))
    )
    limit = season_limit(ends_at)
    for title, start, end, all_day in rows:
        if schedule_exceeds(start, end, all_day, limit):
            return title
    return None
