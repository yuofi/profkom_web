"""Public planning, checklist, relations and private favorites for the task tracker.

Planning changes can reprice existing task credits. Both public revisions/history
advance together when adding or removing a link. Personal favorites do not advance
either counter.
"""
from datetime import datetime, timezone
import uuid

from sqlalchemy import or_
from database import db, SeasonORM, TaskORM, TaskTrackerORM, TaskChecklistORM, TaskLinkORM, TaskFavoriteORM, refresh_task_start_accounting
from errors import Forbidden, InvalidInput, NotFound, Conflict, revision_conflict
from read_context import orm_rows, prime_rows, cached
from tracker_status import BACKLOG

TYPES = ("task", BACKLOG, "epic")
PRIORITIES = ("low", "normal", "high", "urgent")
PRIORITY_ORDER = {name: index for index, name in enumerate(PRIORITIES)}
FIELDS = {"task_type", "priority", "starts_at", "starts_all_day", "checklist"}
LABELS = {"task_type": "Тип задачи", "priority": "Приоритет", "starts_at": "Плановое начало", "checklist": "Чеклист"}


def migrate_milestones(session):
    """Keep existing task IDs and turn milestone membership into ordinary links."""
    milestones = session.query(TaskTrackerORM).filter_by(task_type="milestone").all()
    links = (
        session.query(TaskLinkORM).filter_by(kind="milestone")
        .order_by(TaskLinkORM.created_at, TaskLinkORM.link_id).all()
    )
    if not milestones and not links:
        return
    affected = {meta.task_id for meta in milestones}
    for meta in milestones:
        meta.task_type = "task"
    if links:
        pairs = {
            tuple(sorted((source, target)))
            for source, target in session.query(
                TaskLinkORM.source_task_id, TaskLinkORM.target_task_id
            ).filter_by(kind="related")
        }
        for link in links:
            pair = tuple(sorted((link.source_task_id, link.target_task_id)))
            affected.update(pair)
            if pair in pairs:
                session.delete(link)
            else:
                link.source_task_id, link.target_task_id = pair
                link.kind = "related"
                pairs.add(pair)
    session.query(TaskORM).filter(TaskORM.task_id.in_(affected)).update(
        {TaskORM.revision: TaskORM.revision + 1}, synchronize_session=False
    )


def _moment(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def checklist_rows(session, task_id):
    def load():
        rows = session.query(TaskChecklistORM).filter_by(task_id=task_id).all()
        rows += [row for row in session.new if isinstance(row, TaskChecklistORM) and row.task_id == task_id and row not in rows]
        return rows
    rows = orm_rows(session, "task.checklist", task_id, load)
    return sorted((row for row in rows if row not in session.deleted), key=lambda row: (row.position, row.item_id))


def _checklist_snapshot(rows):
    return [f"- [{'x' if row.checked else ' '}] {row.text}" for row in rows]


def _replace_checklist(session, task, values, initial=False):
    if not isinstance(values, list) or len(values) > 200:
        raise InvalidInput("At most 200 checklist items are allowed")
    existing = {row.item_id: row for row in checklist_rows(session, task.task_id)}
    seen, prepared = set(), []
    for value in values:
        text = value.get("text")
        if not isinstance(text, str) or not text.strip() or len(text.strip()) > 1000:
            raise InvalidInput("Each checklist item must contain 1–1000 characters")
        item_id = value.get("item_id")
        if item_id:
            if initial or item_id not in existing:
                raise InvalidInput("Checklist item does not belong to this task")
            if item_id in seen:
                raise InvalidInput("Duplicate checklist item")
        else:
            item_id = "checkitem-" + str(uuid.uuid4())
        seen.add(item_id)
        checked = value.get("checked", False)
        if not isinstance(checked, bool):
            raise InvalidInput("Checklist state must be boolean")
        prepared.append((item_id, text.strip(), checked))
    for row in existing.values():
        if row.item_id not in seen:
            session.delete(row)
    for position, (item_id, text, checked) in enumerate(prepared):
        row = existing.get(item_id)
        if row is None:
            row = TaskChecklistORM(item_id=item_id, task_id=task.task_id, text=text, checked=checked, position=position)
            session.add(row)
        else:
            row.text, row.checked, row.position = text, checked, position


def _public_planned_start(session, task, meta, value, all_day):
    from validation import planned_start, validate_planned_start

    start = planned_start(value, all_day=all_day, previous=meta.starts_at)
    if start is None:
        return start
    if task.deadline_at:
        # Public planning retains its original error code for a missed deadline.
        if _moment(start) > _moment(task.deadline_at):
            raise InvalidInput("Planned start must not be later than the deadline")
    elif task.season_id and start != meta.starts_at:
        validate_planned_start(start, None, session.get(SeasonORM, task.season_id))
    return start


def apply_fields(session, task, values, uid=None, *, initial=False):
    """Validate and apply inside the caller's task unit of work; caller owns revision."""
    from tracker import metadata, activity
    meta = metadata(session, task)
    if "starts_all_day" in values and "starts_at" not in values:
        raise InvalidInput("The all-day setting requires a planned start field")
    current_type = meta.task_type or "task"
    planned_type = values.get("task_type", current_type)
    if not initial and planned_type != current_type and BACKLOG in {planned_type, current_type}:
        raise InvalidInput("Backlogs are a separate task type", "task_type_conflict")
    if planned_type == BACKLOG and (values.get("starts_at", meta.starts_at) is not None or values.get("starts_all_day")):
        raise InvalidInput("Backlogs do not have planned work dates", "backlog_work_fields")
    if "task_type" in values and not initial:
        for link in session.query(TaskLinkORM).filter(
            TaskLinkORM.kind == "epic",
            or_(TaskLinkORM.source_task_id == task.task_id, TaskLinkORM.target_task_id == task.task_id),
        ):
            source_type = planned_type if link.source_task_id == task.task_id else metadata(session, session.get(TaskORM, link.source_task_id)).task_type
            target_type = planned_type if link.target_task_id == task.task_id else metadata(session, session.get(TaskORM, link.target_task_id)).task_type
            if source_type != "task" or target_type != link.kind:
                raise InvalidInput("Remove incompatible epic links before changing task type", "task_type_conflict")
    changes = []
    for name in ("task_type", "priority", "starts_at"):
        if name not in values:
            continue
        after = values[name]
        if name == "task_type":
            if after not in TYPES:
                raise InvalidInput("Unsupported task type")
            before = meta.task_type or "task"
        elif name == "priority":
            if after not in PRIORITIES:
                raise InvalidInput("Unsupported priority")
            before = meta.priority or "normal"
        else:
            all_day = bool(values.get("starts_all_day"))
            after = _public_planned_start(session, task, meta, after, all_day)
            before = meta.starts_at
            if bool(meta.starts_all_day) != all_day:
                changes.append(dict(field="starts_all_day", label="Начало на весь день",
                                    before="Да" if meta.starts_all_day else "Нет", after="Да" if all_day else "Нет"))
                meta.starts_all_day = all_day
        setattr(meta, name, after)
        if before != after:
            changes.append(dict(field=name, label=LABELS[name], before=before, after=after))
    if "checklist" in values:
        before_rows = checklist_rows(session, task.task_id)
        before_identity = [(row.item_id, row.text, row.checked) for row in before_rows]
        before = _checklist_snapshot(before_rows)
        _replace_checklist(session, task, values["checklist"], initial=initial)
        after_rows = checklist_rows(session, task.task_id)
        after_identity = [(row.item_id, row.text, row.checked) for row in after_rows]
        after = _checklist_snapshot(after_rows)
        # Text can be identical while IDs/order changed (two equal labels, or an
        # explicit delete-and-recreate). Those writes still invalidate old commands.
        if before_identity != after_identity:
            changes.append(dict(field="checklist", label="Чеклист", before=before, after=after))
    if changes and not initial:
        activity(session, task, "task_updated", uid, "Изменены параметры задачи", changes=changes)
    return bool(changes)


def patch(task_id, uid, expected_revision, values):
    """One public revision for a mixed classic/planning/checklist edit, all-or-nothing."""
    from tracker import visible_task, can_edit_public, can_edit_description, metadata, patch_files
    values = dict(values)
    extras = {name: values[name] for name in FIELDS if name in values}
    classic = {name: values[name] for name in ("title", "description", "parent_task_id", "file_ids") if name in values}
    with db.atomic():
        with db._session() as session:
            task = visible_task(session, task_id, uid, write=True)
            if task.revision != expected_revision:
                raise revision_conflict()
            if any(name in extras for name in ("starts_at","starts_all_day","task_type","priority")) and not can_edit_public(session, task, uid):
                raise Forbidden("Cannot edit task planning")
            if "checklist" in extras and not can_edit_description(session, task, uid):
                raise Forbidden("Cannot edit task checklist")
            if classic:
                # The response is built once below; the intermediate DTOs were discarded.
                db.patch_task(task_id, expected_revision, classic.get("title"), classic.get("description"), uid,
                    parent_task_id=classic.get("parent_task_id"), parent_supplied="parent_task_id" in classic,
                    build_response=False)
                if classic.get("file_ids") is not None:
                    patch_files(task_id, uid, task.revision, classic["file_ids"], increment_revision=False,
                                build_response=False)
            meta = metadata(session, task) if "starts_at" in extras else None
            old_start = meta.starts_at if meta is not None else None
            changed = apply_fields(session, task, extras, uid)
            if "season_id" in values:
                from task_seasons import assign
                changed = assign(session, task, values["season_id"], uid) or changed
            if changed and not classic:
                task.revision += 1
            if meta is not None and meta.starts_at != old_start:
                meta.assessment_revision = (meta.assessment_revision or 1) + 1
                season = session.get(SeasonORM, task.season_id) if task.season_id else None
                refresh_task_start_accounting(session, task, meta, season, uid, "Изменено плановое начало задачи")
            session.commit()
            return db.get_task(task_id, uid)


def can_edit_own_task_start(session, task, meta, uid, facts=None):
    from support import is_staff, is_support_queue
    from task_queues import active, task_queue
    from tracker import current_author, is_control_task

    if uid != task.created_by_user_id or meta.task_type == BACKLOG or not active(session, uid):
        return False
    if current_author(session, task) != uid:
        return False
    if facts.control() if facts is not None else is_control_task(session, task.task_id):
        return False
    if not (facts.readable(uid) if facts is not None else db.can_read_task(uid, task, session)):
        return False
    queue = task_queue(session, task)
    return not is_support_queue(session, queue) or is_staff(session, uid)


def correct_own_task_start(task_id, uid, expected_revision, starts_at, starts_all_day, reason):
    from tracker import activity, metadata, visible_task
    from validation import planned_start, validate_planned_start

    with db.atomic(), db._session() as session:
        task = visible_task(session, task_id, uid, write=True)
        meta = metadata(session, task)
        if not can_edit_own_task_start(session, task, meta, uid):
            raise Forbidden("Only the task author can change its planned start with this action")
        if task.revision != expected_revision:
            raise revision_conflict()
        if not reason.strip():
            raise InvalidInput("Reason is required")

        start = planned_start(starts_at, all_day=starts_all_day, previous=meta.starts_at)
        old_all_day = bool(meta.starts_all_day)
        if (start, starts_all_day) != (meta.starts_at, old_all_day):
            season = session.get(SeasonORM, task.season_id) if task.season_id else None
            validate_planned_start(start, task.deadline_at, season)
            before = {"starts_at": meta.starts_at, "starts_all_day": old_all_day}
            after = {"starts_at": start, "starts_all_day": starts_all_day}
            changes = [dict(field="starts_at", label=LABELS["starts_at"], before=meta.starts_at, after=start)] if start != meta.starts_at else []
            if starts_all_day != old_all_day:
                changes.append(dict(field="starts_all_day", label="Начало на весь день",
                                    before="Да" if old_all_day else "Нет", after="Да" if starts_all_day else "Нет"))
            meta.starts_at, meta.starts_all_day = start, starts_all_day
            meta.assessment_revision = (meta.assessment_revision or 1) + 1
            task.revision += 1
            db.record_task_inputs_audit(session, task, uid, reason, before, after)
            activity(session, task, "task_updated", uid, "Изменено плановое начало задачи",
                     at=task.updated_at, changes=changes)
            if start != before["starts_at"]:
                refresh_task_start_accounting(session, task, meta, season, uid, reason, allow_closed=True)
            session.commit()
        return db.get_task(task_id, uid)


def task_ref(session, task_id, uid, *, link_source=None):
    from support import is_support_queue
    from tracker import metadata, can_edit_public
    from tracker_status import public_status
    from task_queues import task_read, task_queue
    task = session.get(TaskORM, task_id)
    if not task or uid is None or not task_read(session, task, uid):
        return None
    meta = metadata(session, task)
    queue = task_queue(session, task)
    key = queue.key + "-" + str(meta.queue_number) if queue else "TASK-" + str(meta.task_number)
    ref = dict(task_id=task.task_id, task_key=key, title=task.title, status=public_status(meta.status),
        deadline_at=task.deadline_at, starts_at=meta.starts_at, task_type=meta.task_type or "task")
    if link_source is not None and is_support_queue(session, queue):
        ref["can_manage_relation"] = can_edit_public(session, link_source, uid, relation_target=task)
    return ref


def enrich(session, task, result, uid, facts=None):
    from tracker import metadata, can_edit_public, can_edit_description, is_control_task, _facts_for
    facts = _facts_for(facts, task)
    meta = metadata(session, task)
    result.task_type = meta.task_type or "task"
    result.priority = meta.priority or "normal"
    result.starts_at = meta.starts_at
    result.starts_all_day = bool(meta.starts_all_day)
    result.deadline_all_day = bool(meta.deadline_all_day)
    result.is_favorite = bool(uid and cached(session,"task.favorite",(task.task_id,uid),lambda:bool(session.get(TaskFavoriteORM, (task.task_id, uid))),copy_result=False))
    result.checklist = [dict(item_id=row.item_id, text=row.text, checked=row.checked) for row in checklist_rows(session, task.task_id)]
    result.links = []
    for link in orm_rows(
        session,
        "task.links",
        task.task_id,
        lambda: session.query(TaskLinkORM)
        .filter(
            or_(
                TaskLinkORM.source_task_id == task.task_id,
                TaskLinkORM.target_task_id == task.task_id,
            )
        )
        .order_by(TaskLinkORM.created_at, TaskLinkORM.link_id)
        .all(),
    ):
        outgoing = link.source_task_id == task.task_id
        other = link.target_task_id if outgoing else link.source_task_id
        ref = task_ref(session, other, uid, link_source=task)
        if ref:
            kind = link.kind if outgoing or link.kind == "related" else {"blocks":"blocked_by", "epic":"epic_member"}[link.kind]
            from access import event_locked
            target = session.get(TaskORM, other)
            managed = ((facts.control() if facts else is_control_task(session, task.task_id))
                       or is_control_task(session, other)
                       or event_locked(uid, target.scope_kind, target.scope_id))
            result.links.append(dict(link_id=link.link_id, kind=kind, task=ref, managed=managed))
    result.children = []
    def hierarchy_ref(ref):
        other = session.get(TaskORM, ref["task_id"])
        ref["can_manage_relation"] = _can_manage_hierarchy(session, task, other, uid, facts)
        return ref

    if result.parent_task:
        parent_ref = task_ref(session, result.parent_task["task_id"], uid)
        if parent_ref:
            result.parent_task = hierarchy_ref(parent_ref)
    for child in orm_rows(
        session,
        "task.children",
        task.task_id,
        lambda: session.query(TaskTrackerORM)
        .filter_by(parent_task_id=task.task_id)
        .order_by(TaskTrackerORM.queue_id, TaskTrackerORM.queue_number)
        .all(),
    ):
        ref = task_ref(session, child.task_id, uid)
        if ref:
            result.children.append(hierarchy_ref(ref))
    if uid:
        from task_seasons import can_assign
        if can_edit_own_task_start(session, task, meta, uid, facts):
            result.capabilities.append("edit_own_task_start")
        if can_assign(session, task, uid, facts):
            result.capabilities.append("assign_season")
        if can_edit_public(session, task, uid, facts):
            result.capabilities += ["edit_task_metadata", "add_task_links", "manage_task_links", "change_task_priority"]
            if result.task_type != BACKLOG:
                result.capabilities.append("change_task_type")
        elif _support_assignee_can_add_link(session, task, uid, facts):
            result.capabilities.append("add_task_links")
        if can_edit_description(session, task, uid, facts):
            result.capabilities.append("edit_task_checklist")
        result.capabilities.append("toggle_task_favorite")
        # Control epic content is generated; its description marks are refused.
        if not is_control_task(session, task.task_id):
            result.capabilities.append("toggle_task_checklist")
    return result


def prepare_relations(session, task_ids, uid):
    """Prime selected task planning relations without changing reference ACL."""
    from collections import defaultdict
    from read_context import _context
    context = _context(session)
    if not task_ids or context is None or not context.usable():
        return
    checks, links, children = defaultdict(list), defaultdict(list), defaultdict(list)
    favorites = set()
    for offset in range(0, len(task_ids), 500):
        batch = task_ids[offset:offset+500]
        for row in session.query(TaskChecklistORM).filter(TaskChecklistORM.task_id.in_(batch)):
            checks[row.task_id].append(row)
        for row in session.query(TaskLinkORM).filter(or_(TaskLinkORM.source_task_id.in_(batch), TaskLinkORM.target_task_id.in_(batch))).order_by(TaskLinkORM.created_at, TaskLinkORM.link_id):
            for task_id in {row.source_task_id, row.target_task_id} & set(batch):
                links[task_id].append(row)
        for row in session.query(TaskTrackerORM).filter(TaskTrackerORM.parent_task_id.in_(batch)).order_by(TaskTrackerORM.queue_id, TaskTrackerORM.queue_number):
            children[row.parent_task_id].append(row)
        if uid:
            favorites.update(row.task_id for row in session.query(TaskFavoriteORM).filter(TaskFavoriteORM.user_id == uid, TaskFavoriteORM.task_id.in_(batch)))
    for task_id in task_ids:
        prime_rows(session,"task.checklist",task_id,checks[task_id])
        prime_rows(session,"task.links",task_id,links[task_id])
        prime_rows(session,"task.children",task_id,children[task_id])
        # bool is immutable, and only this read UOW can observe the hint.
        cached(session,"task.favorite",(task_id,uid),lambda task_id=task_id:task_id in favorites,copy_result=False)


def toggle_checklist(task_id, item_id, uid, expected_revision, checked):
    """Readers may mark one stored item; text/order/full replacement keep old ACL."""
    from tracker import visible_task, activity
    if not isinstance(checked, bool):
        raise InvalidInput("Checklist state must be boolean")
    with db.atomic():
        with db._session() as session:
            task = visible_task(session, task_id, uid, write=True)
            if task.revision != expected_revision:
                raise revision_conflict()
            item = session.get(TaskChecklistORM, item_id)
            if not item or item.task_id != task_id:
                raise NotFound("Checklist item not found")
            if item.checked == checked:
                return db.get_task(task_id, uid)
            before = _checklist_snapshot(checklist_rows(session, task_id))
            item.checked = checked
            after = _checklist_snapshot(checklist_rows(session, task_id))
            task.revision += 1
            activity(session, task, "task_updated", uid, "Изменена отметка чеклиста",
                changes=[dict(field="checklist", label="Чеклист", before=before, after=after)])
            session.commit()
            return db.get_task(task_id, uid)


def set_favorite(task_id, uid, favorite):
    from tracker import visible_task
    with db.atomic():
        with db._session() as session:
            visible_task(session, task_id, uid)
            row = session.get(TaskFavoriteORM, (task_id, uid))
            if favorite and row is None:
                session.add(TaskFavoriteORM(task_id=task_id, user_id=uid))
            elif not favorite and row is not None:
                session.delete(row)
            session.commit()
            return db.get_task(task_id, uid)


def _canonical(source, target, kind):
    if source == target:
        raise InvalidInput("A task cannot link to itself")
    if kind not in {"related", "blocks", "blocked_by", "epic", "epic_member"}:
        raise InvalidInput("Unsupported task relation")
    if kind == "related":
        source, target = sorted((source, target))
    elif kind == "blocked_by":
        source, target, kind = target, source, "blocks"
    elif kind == "epic_member":
        source, target, kind = target, source, "epic"
    return source, target, kind


def _check_dependency_cycle(session, source, target):
    graph = {}
    for link in session.query(TaskLinkORM).filter_by(kind="blocks"):
        graph.setdefault(link.source_task_id, set()).add(link.target_task_id)
    stack, seen = [target], set()
    while stack:
        current = stack.pop()
        if current == source:
            raise InvalidInput("Dependency cycle is not allowed")
        if current not in seen:
            seen.add(current)
            stack.extend(graph.get(current, ()))


def _support_assignee_can_add_link(session, task, uid, facts=None):
    from support import is_support_queue
    from task_queues import can_read, task_queue
    from tracker import is_assignee_with_roster_access, is_control_task, task_state

    if task_state(session, task) == "closed" or (facts.control() if facts else is_control_task(session, task.task_id)):
        return False
    queue = task_queue(session, task)
    return is_support_queue(session, queue) and can_read(session, queue, uid) and is_assignee_with_roster_access(session, task, uid, facts)


def _editable(session, task_id, uid, expected_revision, *, adding=False):
    from tracker import visible_task, can_edit_public, is_control_task
    task = visible_task(session, task_id, uid, write=True)
    if is_control_task(session,task_id):raise Conflict("Control epic relations are managed automatically","control_epic_managed")
    if not can_edit_public(session, task, uid) and not (adding and _support_assignee_can_add_link(session, task, uid)):
        raise Forbidden("Cannot edit task relations")
    if task.revision != expected_revision:
        raise revision_conflict()
    return task


def _relation_activity(session, link, actor, removed=False):
    from tracker import activity
    for task_id, other_id in ((link.source_task_id, link.target_task_id), (link.target_task_id, link.source_task_id)):
        task = session.get(TaskORM, task_id)
        kind = link.kind if task_id == link.source_task_id or link.kind == "related" else {"blocks":"blocked_by", "epic":"epic_member"}[link.kind]
        value = kind + ":" + other_id
        task.revision += 1
        activity(session, task, "task_link_removed" if removed else "task_link_added", actor,
            "Удалена связь задач" if removed else "Добавлена связь задач",
            changes=[dict(field="links", label="Связи задач", before=[value] if removed else [], after=[] if removed else [value])])


def add_link(task_id, uid, expected_revision, target_task_id, kind, *, build_response=True):
    from tracker import visible_task
    with db.atomic():
        with db._session() as session:
            task = _editable(session, task_id, uid, expected_revision, adding=True)
            target = visible_task(session, target_task_id, uid, write=True)
            _insert_link(session, task, target, uid, kind)
            session.commit()
            return db.get_task(task_id, uid) if build_response else None


def _insert_link(session, task, target, uid, kind, *, replacing_hierarchy=False):
    from support import is_staff, is_support_queue, is_support_reference
    from task_queues import task_queue
    from tracker import can_edit_public, is_control_task, metadata, task_state
    if is_control_task(session, target.task_id):
        raise Conflict("Control epic relations are managed automatically", "control_epic_managed")
    target_support = is_support_queue(session, task_queue(session, target))
    different_seasons = task.season_id != target.season_id
    support_reference = ((different_seasons or target_support)
                         and is_support_reference(session, task, target, kind)
                         and is_staff(session, uid))
    if not replacing_hierarchy and target_support and not support_reference and not can_edit_public(session, task, uid, relation_target=target):
        raise Forbidden("Cannot link support tickets")
    if different_seasons:
        if not support_reference:
            raise InvalidInput("Linked tasks must belong to the same season")
        if task_state(session, target) == "closed" and not can_edit_public(session, target, uid):
            raise Forbidden("Cannot edit task relations")
    source_id, target_id, kind = _canonical(task.task_id, target.task_id, kind)
    if session.query(TaskLinkORM).filter_by(source_task_id=source_id, target_task_id=target_id, kind=kind).first():
        return
    if kind == "epic":
        source_type = metadata(session, session.get(TaskORM, source_id)).task_type or "task"
        target_type = metadata(session, session.get(TaskORM, target_id)).task_type or "task"
        if source_type != "task" or target_type != "epic":
            raise InvalidInput("Epic membership requires a task and an epic")
        if session.query(TaskLinkORM).filter_by(source_task_id=source_id, kind="epic").first():
            raise Conflict("A task may belong to only one epic", "task_epic_conflict")
    if kind == "blocks":
        _check_dependency_cycle(session, source_id, target_id)
    link = TaskLinkORM(link_id="tasklink-" + str(uuid.uuid4()), source_task_id=source_id,
        target_task_id=target_id, kind=kind, created_by_user_id=uid,
        created_at=datetime.now(timezone.utc).isoformat())
    session.add(link)
    _relation_activity(session, link, uid)


def _can_manage_hierarchy(session, task, other, uid, facts=None):
    from tracker import can_edit_public, is_control_task
    from access import event_locked
    if event_locked(uid, task.scope_kind, task.scope_id) or event_locked(uid, other.scope_kind, other.scope_id):
        return False
    return bool(uid and not is_control_task(session, task.task_id) and not is_control_task(session, other.task_id)
                and (can_edit_public(session, task, uid, facts, relation_target=other)
                     or can_edit_public(session, other, uid, relation_target=task)))


def _write_parent(session, child, parent, uid, *, removing=False):
    from tracker import activity, metadata
    values = (parent.task_id, None) if removing else (None, parent.task_id)
    metadata(session, child).parent_task_id = values[1]
    child.revision += 1
    parent.revision += 1
    activity(session, child, "task_updated", uid, "Изменена родительская задача",
             changes=[dict(field="parent_task_id", label="Родительская задача", before=values[0], after=values[1])])
    activity(session, parent, "task_link_removed" if removing else "task_link_added", uid,
             "Отвязана подзадача" if removing else "Добавлена подзадача",
             changes=[dict(field="links", label="Связи задач", before=["child:" + child.task_id] if removing else [],
                           after=[] if removing else ["child:" + child.task_id])])


def change_relation(task_id, uid, expected_revision, target_id, relation, link_id, kind):
    from task_queues import validate_parent
    from tracker import can_edit_public, is_control_task, metadata, visible_task
    with db.atomic(), db._session() as session:
        task = visible_task(session, task_id, uid, write=True)
        target = visible_task(session, target_id, uid, write=True)
        if is_control_task(session, task_id) or is_control_task(session, target_id):
            raise Conflict("Control epic relations are managed automatically", "control_epic_managed")
        if task.revision != expected_revision:
            raise revision_conflict()
        if relation == "link":
            if not can_edit_public(session, task, uid, relation_target=target):
                raise Forbidden("Cannot edit task relations")
            link = session.get(TaskLinkORM, link_id)
            if not link or {link.source_task_id, link.target_task_id} != {task_id, target_id}:
                raise NotFound("Task relation not found")
            if kind and kind != "parent" and _canonical(task_id, target_id, kind) == (link.source_task_id, link.target_task_id, link.kind):
                return db.get_task(task_id, uid)
            _relation_activity(session, link, uid, removed=True)
            session.delete(link)
        else:
            child, parent = (task, target) if relation == "parent" else (target, task)
            if not _can_manage_hierarchy(session, task, target, uid):
                raise Forbidden("Cannot edit task relations")
            if metadata(session, child).parent_task_id != parent.task_id:
                raise NotFound("Task relation not found")
            if relation == kind:
                return db.get_task(task_id, uid)
            _write_parent(session, child, parent, uid, removing=True)
        session.flush()
        if kind == "parent":
            if not can_edit_public(session, task, uid, relation_target=target):
                raise Forbidden("Cannot edit the task's parent")
            if metadata(session, task).parent_task_id:
                raise Conflict("The task already has a parent", "task_parent_conflict")
            validate_parent(session, task_id, task.season_id, target_id, uid)
            _write_parent(session, task, target, uid)
        elif kind:
            _insert_link(session, task, target, uid, kind, replacing_hierarchy=relation!="link")
        session.commit()
        return db.get_task(task_id, uid)


def remove_link(task_id, uid, expected_revision, link_id):
    from tracker import can_edit_public, visible_task
    with db.atomic():
        with db._session() as session:
            task = _editable(session, task_id, uid, expected_revision)
            link = session.get(TaskLinkORM, link_id)
            if not link or task_id not in (link.source_task_id, link.target_task_id):
                raise NotFound("Task relation not found")
            other = link.target_task_id if link.source_task_id == task_id else link.source_task_id
            target = visible_task(session, other, uid, write=True)
            if not can_edit_public(session, task, uid, relation_target=target):
                raise Forbidden("Cannot edit task relations")
            from tracker import is_control_task
            if is_control_task(session,task_id) or is_control_task(session,other):raise Conflict("Control epic relations are managed automatically","control_epic_managed")
            _relation_activity(session, link, uid, removed=True)
            session.delete(link)
            session.commit()
            return db.get_task(task_id, uid)


def public_link_change(session, values, uid):
    """Do not retain cached title/key or reveal a revoked target in activity diffs."""
    if not isinstance(values, list):
        return []
    names = {"child": "Подзадача", "related": "Связана с", "blocks": "Блокирует", "blocked_by": "Зависит от",
        "epic":"Эпик", "epic_member":"Задача эпика", "milestone":"Связана с", "milestone_member":"Связана с"}
    result = []
    for value in values:
        kind, _, task_id = str(value).partition(":")
        ref = task_ref(session, task_id, uid)
        result.append(names.get(kind, "Связь") + ": " + (ref["task_key"] if ref else "Недоступная задача"))
    return result
