"""One automatic reminder per ordinary task and Moscow deadline date."""
import asyncio
from datetime import datetime, time, timedelta, timezone
import logging
from zoneinfo import ZoneInfo

from sqlalchemy import event, inspect, or_, select
from sqlalchemy.orm import Session

from database import TaskORM, TaskReminderScheduleORM, TaskTrackerORM, db, UserORM
from notifications import emit
from participation import dt
from service_account import visible
from tracker import participants
from tracker_status import public_status


MOSCOW = ZoneInfo("Europe/Moscow")
POLL_SECONDS = 30
BATCH_SIZE = 50
logger = logging.getLogger(__name__)


def now():
    return datetime.now(timezone.utc)


def stamp(at):
    return at.astimezone(timezone.utc).isoformat(timespec="microseconds")


def due_time(deadline, days_before=2):
    if not deadline:
        return None
    day = dt(deadline).astimezone(MOSCOW).date() - timedelta(days=days_before)
    return datetime.combine(day, time(12), MOSCOW).astimezone(timezone.utc)


def anonymize(session, uid, _old_pid, _new_pid):
    """Cancel pending actions of a purged author. Keep the fact of a past send."""
    schedules = session.query(TaskReminderScheduleORM).filter_by(actor_user_id=uid)
    for row in schedules:
        if row.sent_at is None:
            clear(row)
        else:
            row.actor_user_id = None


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


def desired_time(task, meta):
    if not task or not meta or meta.task_type != "task" or public_status(meta.status) not in {"open", "in_progress"}:
        return None
    return due_time(task.deadline_at)


def reconcile(session, task_ids=None):
    """Reuse the indexed queue. Supersede manual schedules and never backfill past noon."""
    at = now()
    query = session.query(TaskORM, TaskTrackerORM, TaskReminderScheduleORM).join(
        TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id
    ).outerjoin(TaskReminderScheduleORM, TaskReminderScheduleORM.task_id == TaskORM.task_id)
    if task_ids is None:
        query = query.filter(or_(TaskReminderScheduleORM.due_at.is_not(None),
            (TaskTrackerORM.task_type == "task") & TaskORM.deadline_at.is_not(None)
            & TaskTrackerORM.status.in_(("open", "in_progress", "assigned", "help_required", "needs_revision"))))
    else:
        query = query.filter(TaskORM.task_id.in_(task_ids))
    for task, meta, row in query:
        due = desired_time(task, meta)
        if row and row.actor_user_id is None and due and row.due_at == stamp(due):
            continue  # never drop a queued event when a worker restarts after noon
        if not due or due <= at:
            if row and row.due_at:
                clear(row)
            continue
        if row is None:
            row = TaskReminderScheduleORM(task_id=task.task_id, revision=0)
            session.add(row)
        row.revision += 1
        row.days_before, row.due_at = 2, stamp(due)
        row.actor_user_id = row.retry_at = row.sent_at = None


@event.listens_for(Session, "before_flush")
def track(session, _context, _instances):
    for obj in (*session.new, *session.dirty):
        if not isinstance(obj, (TaskORM, TaskTrackerORM)):
            continue
        fields = ("deadline_at",) if isinstance(obj, TaskORM) else ("status", "task_type")
        if obj in session.new or any(inspect(obj).attrs[f].history.has_changes() for f in fields):
            session.info.setdefault("deadline_changes", set()).add(obj.task_id)


@event.listens_for(Session, "before_commit")
def sync_schedule_with_task(session):
    if session.info.get("profkom_read_context") is not None:
        return
    session.flush()
    ids = list(session.info.pop("deadline_changes", ()))
    for i in range(0, len(ids), 400):
        reconcile(session, ids[i:i+400])


@event.listens_for(Session, "after_rollback")
def reset_changes(session):
    session.info.pop("deadline_changes", None)


def seed():
    with db.atomic(), db._session() as session:
        reconcile(session)


def notify_assignees(session, task, due):
    assigned = {a.assignee_user_id for a in participants(session, task.task_id) if a.status != "cancelled"}
    recipients = [uid for uid, in session.query(UserORM.user_id).filter(
        UserORM.user_id.in_(assigned), UserORM.account_state == "active",
        UserORM.banned.is_(False), visible()
    ) if db.can_read_task(uid, task, session)]
    emit(session, recipients, "task_reminder",
         dict(task_id=task.task_id, title=task.title, deadline_at=task.deadline_at, days_before=2),
         f"deadline:{task.task_id}:{stamp(due)}")
    return len(recipients)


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
                meta = session.query(TaskTrackerORM).filter_by(task_id=task_id).first()
                current_due = desired_time(task, meta)
                if (row.actor_user_id is not None or not current_due or stamp(current_due) != row.due_at
                        or at.astimezone(MOSCOW).date() != current_due.astimezone(MOSCOW).date()):
                    clear(row)
                    continue
                count = notify_assignees(session, task, current_due)
                clear(row, sent_at=timestamp if count else None)
            sent += count
        except Exception:
            logger.warning("Task reminder postponed after a failed attempt")
            with db.atomic(), db._session() as session:
                row = session.get(TaskReminderScheduleORM, task_id)
                if row is not None and row.revision == revision and row.due_at is not None:
                    row.retry_at = stamp(at + timedelta(minutes=5))
    return sent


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
        await asyncio.to_thread(seed)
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
