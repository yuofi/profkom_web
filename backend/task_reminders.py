"""One durable, optional reminder per task. The notification and consumption commit together."""
import asyncio
from datetime import datetime, time, timedelta, timezone
import logging
from zoneinfo import ZoneInfo

from fastapi import Depends
from pydantic import BaseModel, Field
from sqlalchemy import event, inspect, or_, select
from sqlalchemy.orm import Session

from auth import get_current_user, recheck_current_user
from database import TaskORM, TaskReminderScheduleORM, TaskTrackerORM, db
from errors import Forbidden, InvalidInput, revision_conflict
from participation import dt
from task_queues import active, task_queue
from tracker import metadata, visible_task
from tracker_collaboration import can_remind_assignees, notify_assignees
from tracker_status import BACKLOG, public_status
from validation import Command


MOSCOW = ZoneInfo("Europe/Moscow")
POLL_SECONDS = 30
BATCH_SIZE = 50
logger = logging.getLogger(__name__)


def now():
    return datetime.now(timezone.utc)


def stamp(at):
    return at.astimezone(timezone.utc).isoformat(timespec="microseconds")


def due_time(deadline, days_before):
    if not deadline:
        return None
    day = dt(deadline).astimezone(MOSCOW).date() - timedelta(days=days_before)
    return datetime.combine(day, time(12), MOSCOW).astimezone(timezone.utc)


class ScheduleOut(BaseModel):
    revision: int
    days_before: int | None
    due_at: str | None
    sent_at: str | None


class ScheduleIn(Command):
    expected_revision: int = Field(ge=1, strict=True)
    days_before: int | None = Field(ge=1, le=90, strict=True)


def projection(row):
    if row is None:
        return ScheduleOut(revision=1, days_before=None, due_at=None, sent_at=None)
    return ScheduleOut(revision=row.revision, days_before=row.days_before,
                       due_at=row.due_at, sent_at=row.sent_at)


def authorized_task(session, task_id, actor):
    task = visible_task(session, task_id, actor)
    if not can_remind_assignees(task, metadata(session, task), actor, task_queue(session, task)):
        raise Forbidden("You cannot configure reminders for this task")
    return task


def update_schedule(task_id, cur, payload):
    with db.atomic(), db._session() as session:
        actor = recheck_current_user(cur, working=True).user_id
        task = authorized_task(session, task_id, actor)
        row = session.get(TaskReminderScheduleORM, task_id)
        if projection(row).revision != payload.expected_revision:
            raise revision_conflict()

        due_at = None
        if payload.days_before is not None:
            due = due_time(task.deadline_at, payload.days_before)
            if due is None:
                raise InvalidInput("A deadline is required", "task_reminder_deadline_required")
            if due <= now():
                raise InvalidInput("The scheduled reminder is already past", "task_reminder_in_past")
            due_at = stamp(due)

        if row is None:
            if due_at is None:
                return projection(None)
            row = TaskReminderScheduleORM(task_id=task_id, revision=1)
            session.add(row)
        row.revision += 1
        row.days_before = payload.days_before
        row.due_at = due_at
        row.actor_user_id = actor if due_at is not None else None
        row.retry_at = row.sent_at = None
        return projection(row)


def anonymize(session, uid, _old_pid, _new_pid):
    """Cancel pending actions of a purged author. Keep the fact of a past send."""
    schedules = session.query(TaskReminderScheduleORM).filter_by(actor_user_id=uid)
    for row in schedules:
        if row.sent_at is None:
            clear(row)
        else:
            row.actor_user_id = None


def clear(row, *, sent_at=None):
    row.due_at = row.retry_at = None
    row.sent_at = sent_at
    if sent_at is None:
        row.days_before = row.actor_user_id = None
    row.revision += 1


@event.listens_for(Session, "before_flush")
def sync_schedule_with_task(session, _context, _instances):
    changed_ids = set()
    for item in session.dirty:
        if isinstance(item, TaskORM) and inspect(item).attrs.deadline_at.history.has_changes():
            changed_ids.add(item.task_id)
        elif isinstance(item, TaskTrackerORM):
            attrs = inspect(item).attrs
            if attrs.status.history.has_changes() or attrs.task_type.history.has_changes():
                changed_ids.add(item.task_id)
    if not changed_ids:
        return

    rows = session.execute(select(TaskReminderScheduleORM, TaskORM, TaskTrackerORM)
        .join(TaskORM, TaskORM.task_id == TaskReminderScheduleORM.task_id)
        .join(TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id)
        .where(TaskReminderScheduleORM.task_id.in_(changed_ids), TaskReminderScheduleORM.due_at.is_not(None)))
    for row, task, meta in rows:
        if meta.task_type == BACKLOG or public_status(meta.status) not in {"open", "in_progress"}:
            clear(row)
            continue
        due = due_time(task.deadline_at, row.days_before)
        if due is None:
            clear(row)
        elif stamp(due) != row.due_at:
            if due <= now():
                clear(row)
            else:
                row.due_at, row.retry_at = stamp(due), None
                row.revision += 1


def process_due(at=None):
    at = at if at is not None else now()
    timestamp = stamp(at)
    with db.atomic(write=False), db._session() as session:
        due = session.execute(select(TaskReminderScheduleORM.task_id, TaskReminderScheduleORM.revision)
            .where(TaskReminderScheduleORM.due_at <= timestamp,
                   or_(TaskReminderScheduleORM.retry_at.is_(None), TaskReminderScheduleORM.retry_at <= timestamp))
            .order_by(TaskReminderScheduleORM.due_at, TaskReminderScheduleORM.task_id).limit(BATCH_SIZE)).all()

    sent = 0
    for task_id, revision in due:
        try:
            with db.atomic(), db._session() as session:
                row = session.get(TaskReminderScheduleORM, task_id)
                if (row is None or row.revision != revision or not row.due_at or row.due_at > timestamp
                        or (row.retry_at and row.retry_at > timestamp)):
                    continue
                task = session.get(TaskORM, task_id)
                actor = row.actor_user_id
                if (not task or not task.deadline_at or dt(task.deadline_at) <= at
                        or not active(session, actor) or not db.can_read_task(actor, task, session)
                        or not can_remind_assignees(task, metadata(session, task), actor, task_queue(session, task))):
                    clear(row)
                    continue
                current_due = stamp(due_time(task.deadline_at, row.days_before))
                if current_due > timestamp:
                    row.due_at, row.retry_at = current_due, None
                    row.revision += 1
                    continue
                count = notify_assignees(session, task, None, f"task-reminder-scheduled:{task_id}:{revision}")
                clear(row, sent_at=timestamp if count else None)
            sent += count
        except Exception:
            logger.warning("Task reminder postponed after a failed attempt")
            with db.atomic(), db._session() as session:
                row = session.get(TaskReminderScheduleORM, task_id)
                if row is not None and row.revision == revision and row.due_at is not None:
                    row.retry_at = stamp(at + timedelta(minutes=5))
    return sent


def register_routes(router):
    @router.get("/tasks/{task_id}/reminder-schedule", response_model=ScheduleOut)
    def get_schedule(task_id: str, cur=Depends(get_current_user)):
        with db._session() as session:
            authorized_task(session, task_id, cur.user_id)
            return projection(session.get(TaskReminderScheduleORM, task_id))

    @router.put("/tasks/{task_id}/reminder-schedule", response_model=ScheduleOut)
    def put_schedule(task_id: str, payload: ScheduleIn, cur=Depends(get_current_user)):
        return update_schedule(task_id, cur, payload)


def register_worker(app):
    running = {}

    async def run(stop):
        while not stop.is_set():
            try:
                await asyncio.to_thread(process_due)
            except Exception:
                logger.warning("Task reminder processing is deferred")
            try:
                await asyncio.wait_for(stop.wait(), timeout=POLL_SECONDS)
            except TimeoutError:
                pass

    async def start():
        loop = asyncio.get_running_loop()
        stop = asyncio.Event()
        running[loop] = stop, loop.create_task(run(stop))

    async def shutdown():
        entry = running.pop(asyncio.get_running_loop(), None)
        if entry:
            stop, worker = entry
            stop.set()
            await worker

    app.add_event_handler("startup", start)
    app.add_event_handler("shutdown", shutdown)
