"""Move a task and its accounting between readable queues in one write unit."""

from database import (AssignmentORM, SeasonORM, TaskQueueORM, TaskQueueAddressORM, db,
                      _recalculate_assignment_contribution)
from errors import Conflict, Forbidden, NotFound, revision_conflict
from task_queues import can_read, queue_bindings, queue_ref, task_queue
from tracker import activity, can_edit_public, metadata, task_state, visible_task
from tracker_status import BACKLOG, public_status


def can_move(session, task, uid, facts=None):
    from support import is_support_queue
    queue = task_queue(session, task)
    return bool(queue and queue.key != "KKR" and not is_support_queue(session, queue)
                and task_state(session, task) != "closed" and can_edit_public(session,task,uid,facts))


def _season_for_destination(session, task, queue, binding):
    if not binding["task_creation"]["available"]:
        return False, None
    if binding["season"]:
        return True, binding["season"]["season_id"]
    if queue.scope_kind == "block":
        return True, task.season_id

    allowed = ("open",) if queue.scope_kind == "chair" else ("open", "planned")
    current = session.get(SeasonORM,task.season_id) if task.season_id else None
    if current:
        return current.state in allowed, current.season_id
    season = session.query(SeasonORM).filter(SeasonORM.state.in_(allowed)).order_by(
        SeasonORM.is_current.desc(), (SeasonORM.state == "open").desc(), SeasonORM.starts_at.desc()
    ).first()
    return bool(season), season.season_id if season else None


def _validate_destination(session, task, queue, binding):
    from task_seasons import validate_linked_season, validate_season_deadline
    available, season_id = _season_for_destination(session,task,queue,binding)
    if not available:
        raise Conflict("The queue cannot take this task in its current season", "queue_move_unavailable")
    meta = metadata(session, task)
    if (meta.task_type != BACKLOG and public_status(meta.status) == "closed"
            and queue.scope_kind == "block" and not season_id):
        raise Conflict("A closed block task must have a season", "task_season_required")
    if season_id != task.season_id:
        validate_season_deadline(task, session.get(SeasonORM, season_id))
        validate_linked_season(session,task,meta,season_id,ignore_controls=True)
    return season_id


def destinations(task_id, uid):
    from support import is_support_queue
    from errors import DomainError
    with db._session() as session:
        task = visible_task(session,task_id,uid)
        if not can_move(session,task,uid):
            raise Forbidden("Cannot move this task")
        source = task_queue(session,task)
        queues = [q for q in session.query(TaskQueueORM).filter_by(deleted_at=None).order_by(TaskQueueORM.key)
                  if q.queue_id != source.queue_id and q.key != "KKR" and not is_support_queue(session,q) and can_read(session,q,uid)]
        bindings = queue_bindings(session,queues)
        result = []
        for queue in queues:
            try:
                season_id = _validate_destination(session,task,queue,bindings[queue.queue_id])
            except DomainError:
                continue
            season = session.get(SeasonORM,season_id) if season_id else None
            result.append(dict(**queue_ref(queue),scope_title=bindings[queue.queue_id]["scope_title"],
                               season_title=season.title if season else None))
        return result


def move(task_id, uid, queue_id, expected_revision):
    from kkr_control import link_closed, sync_for_season, unlink_work
    from season_summaries import refresh
    from support import is_support_queue

    with db.atomic(), db._session() as session:
        task = visible_task(session,task_id,uid)
        if not can_move(session,task,uid):
            raise Forbidden("Cannot move this task")
        if task.revision != expected_revision:
            raise revision_conflict()
        target = session.get(TaskQueueORM,queue_id)
        if not target or target.deleted_at or target.key == "KKR" or is_support_queue(session,target) or not can_read(session,target,uid):
            raise NotFound("Queue not found")
        source = task_queue(session,task)
        if source.queue_id == target.queue_id:
            return db.get_task(task_id,uid)

        season_id = _validate_destination(session,task,target,queue_bindings(session,[target])[target.queue_id])
        previous_season = task.season_id
        previous_scope = (task.scope_kind,task.scope_id)
        meta = metadata(session,task)
        if not session.get(TaskQueueAddressORM,(source.queue_id,meta.queue_number)):
            session.add(TaskQueueAddressORM(queue_id=source.queue_id,queue_number=meta.queue_number,task_id=task_id))
        meta.queue_id = target.queue_id
        meta.queue_number = target.next_task_number
        target.next_task_number += 1
        task.scope_kind,task.scope_id = target.scope_kind,target.scope_id
        task.season_id = season_id
        task.revision += 1
        meta.assessment_revision += 1
        changes = [dict(field="queue_id",label="Очередь",before=source.queue_id,after=target.queue_id)]
        if previous_season != season_id:
            changes.append(dict(field="season_id",label="Сезон",before=previous_season,after=season_id))
        activity(session,task,"task_moved",uid,"Задача перенесена в другую очередь",changes=changes)
        session.flush()
        if meta.task_type != BACKLOG and (
            previous_scope != (task.scope_kind,task.scope_id) or previous_season != season_id
        ):
            unlink_work(session,task_id)
            for row in session.query(AssignmentORM).filter_by(task_id=task_id):
                _recalculate_assignment_contribution(session,row,task)
            for sid in {previous_season,season_id} - {None}:
                refresh(session,sid,uid,"Задача перенесена в другую очередь")
            if season_id and public_status(meta.status) == "closed" and not link_closed(session,[task_id],uid,touched=(task_id,)):
                sync_for_season(session,season_id,uid,already_changed_task_ids=(task_id,))
        return db.get_task(task_id,uid)
