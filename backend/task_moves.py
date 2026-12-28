"""Move a task between readable queues and clear its assessment in one write unit."""

import json

import access
from database import (ASSESSMENT_INPUTS, NO_CRITERIA_JSON, AssignmentORM, ContributionORM, SeasonORM,
                      TaskQueueORM, TaskQueueAddressORM, db)
from errors import Conflict, Forbidden, InvalidInput, NotFound, revision_conflict
from registration import audit, now
from task_queues import can_read, queue_bindings, queue_ref, task_queue
from tracker import activity, can_edit_public, metadata, participants, task_state, visible_task
from tracker_status import BACKLOG, public_status


_MOVE_REASON = "Задача перенесена в другую очередь"


def can_move(session, task, uid, facts=None):
    from support import is_support_queue
    queue = task_queue(session, task)
    return bool(queue and queue.key != "KKR" and not is_support_queue(session, queue)
                # Moving also shares the existing conversation with a new audience.
                and (not queue.is_private or can_read(session, queue, uid))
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


def _changes_season(task, season_id):
    return task.season_id is not None and task.season_id != season_id


def _validate_destination(session, task, queue, binding, uid):
    from task_seasons import can_carry_forward, validate_linked_season, validate_season_dates
    from access import require_event_write
    require_event_write(uid, queue.scope_kind, queue.scope_id)
    available, season_id = _season_for_destination(session,task,queue,binding)
    if not available:
        raise Conflict("The queue cannot take this task in its current season", "queue_move_unavailable")
    meta = metadata(session, task)
    if (meta.task_type != BACKLOG and public_status(meta.status) == "closed"
            and queue.scope_kind == "block" and not season_id):
        raise Conflict("A closed block task must have a season", "task_season_required")
    if season_id != task.season_id:
        target = session.get(SeasonORM, season_id)
        if _changes_season(task, season_id):
            if not access.allowed(uid, "season.correct") and not can_carry_forward(session, task, uid, season_id):
                raise Forbidden("Cannot change the assigned season", "task_season_forbidden")
            if target.state not in ("open", "summarizing"):
                raise Conflict("Cannot move individual work to this season", "task_season_unavailable")
        validate_season_dates(task, meta, target)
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
                season_id = _validate_destination(session,task,queue,bindings[queue.queue_id],uid)
            except DomainError:
                continue
            season = session.get(SeasonORM,season_id) if season_id else None
            result.append(dict(**queue_ref(queue),scope_title=bindings[queue.queue_id]["scope_title"],
                               season_title=season.title if season else None,
                               requires_reason=_changes_season(task, season_id)))
        return result


def _clear_accounting(session, task, uid, reason):
    """Keep the roster, public workflow and private audit. Never carry scores to the destination."""
    before = json.loads(task.criteria_json)
    task.criteria_json = NO_CRITERIA_JSON
    after = json.loads(task.criteria_json)
    if before != after:
        audit(session, "task", task.task_id, uid, reason, {"criteria": before}, {"criteria": after})

    current = {row.assignment_id for row in participants(session, task.task_id)}
    rows = session.query(AssignmentORM).filter_by(task_id=task.task_id).all()
    inputs = (*ASSESSMENT_INPUTS, "completion_overridden", "accounting_comment")
    fields = (*inputs, "review_note")
    stamp = now()
    for row in rows:
        old = {field: getattr(row, field) for field in fields}
        old["status"] = row.status
        # A previously excluded former participant must not become required again.
        if row.assignment_id in current or row.status != "cancelled":
            row.status = "assigned"
        for field in fields:
            setattr(row, field, None)
        new = dict.fromkeys(fields)
        new["status"] = row.status
        if old != new:
            audit(session, "assignment", row.assignment_id, uid, reason, old, new)
        row.revision += 1
        row.updated_at = stamp
        # The flush hook advances changed input versions. Also invalidate empty drafts.
        if all(old[key] == new[key] for key in (*inputs, "status")):
            row.inputs_revision += 1
    session.query(ContributionORM).filter(
        ContributionORM.assignment_id.in_([row.assignment_id for row in rows])
    ).delete(synchronize_session=False)


def move(task_id, uid, queue_id, expected_revision, reason=None):
    from season_corrections import record_correction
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

        season_id = _validate_destination(session,task,target,queue_bindings(session,[target])[target.queue_id],uid)
        previous_season = task.season_id
        reason = (reason or "").strip()
        if _changes_season(task, season_id):
            if not reason:
                raise InvalidInput("A season change requires a reason", "task_move_reason_required")
            record_correction(session, "task", task.task_id, previous_season, season_id, reason, uid)
        meta = metadata(session,task)
        if meta.task_type != BACKLOG:
            _clear_accounting(session, task, uid, reason or _MOVE_REASON)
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
        activity(session,task,"task_moved",uid,_MOVE_REASON,changes=changes)
        session.flush()
        if meta.task_type != BACKLOG:
            for sid in {previous_season,season_id} - {None}:
                refresh(session,sid,uid,reason or _MOVE_REASON)
        return db.get_task(task_id,uid)
