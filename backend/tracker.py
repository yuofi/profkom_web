"""Shared task workflow, additive metadata and a public activity projection.

TaskTrackerORM.status is the authoritative shared workflow. AssignmentORM.status
also carries a private personal accounting outcome: assignee work actions preserve any
final personal outcome, inputs and credits. Only an authorized review changes that
accounting outcome. Task DTOs project the common workflow without leaking private
assessment changes; superseded assignments and legacy outcomes are never silently
rewritten. Public activity deliberately excludes assessment inputs/AuditLog.
"""
from datetime import datetime, timezone
from dataclasses import asdict
import json
import uuid

from sqlalchemy import event
from sqlalchemy.inspection import inspect
from sqlalchemy.orm import Session

from former_profiles import work_author

from database import (db, SessionLocal, engine, TaskORM, AssignmentORM, SubmissionORM,
    TaskTrackerORM, TaskRosterORM, TaskActivityORM, TaskSubmissionORM, CommentORM, FileRecordORM,
    SeasonORM, BlockORM, SubeventORM, EventORM, UserORM, AuditLogORM, _user_to_ref_dc,
    _recalculate_assignment_contribution, _task_caps, _assignment_orm_to_dc)
from errors import Conflict, Forbidden, InvalidInput, NotFound, revision_conflict, season_closed
from read_context import orm_rows, orm_get, cached

from tracker_status import BACKLOG, BACKLOG_STATUSES, STATUSES, TERMINAL_STATUSES, assignment_status_as_public, public_status
ACTIVE = {"assigned", "in_progress", "help_required", "submitted", "needs_revision"}
PUBLIC_ACTIVE = {"open", "in_progress", "completed"}
PENDING_WORK_STATUSES = {"open", "in_progress"}


def now(): return datetime.now(timezone.utc).isoformat()


def task_state(session, task):
    """Service tickets are seasonless; ordinary task creation still requires a season."""
    if task.season_id is None:
        return "open"
    return session.get(SeasonORM, task.season_id).state


def _rows(session, model, **filters):
    def load():
        rows = session.query(model).filter_by(**filters).all()
        rows += [obj for obj in session.new if isinstance(obj, model) and all(getattr(obj,k)==v for k,v in filters.items()) and obj not in rows]
        return rows
    return orm_rows(session,"tracker.rows",(model,tuple(sorted(filters.items()))),load)


def legacy_participants(session, task_id):
    """A former assignment explicitly replaced by reassign is historical, not a teammate."""
    rows = _rows(session, AssignmentORM, task_id=task_id)
    ids = {a.assignment_id for a in rows}
    superseded = set()
    logs = session.query(AuditLogORM).filter(AuditLogORM.target_kind=="assignment", AuditLogORM.target_id.in_(ids)).all() if ids else []
    logs += [x for x in session.new if isinstance(x,AuditLogORM) and x.target_kind=="assignment" and x.target_id in ids]
    for item in logs:
        data = json.loads(item.new_values_json or "{}")
        if data.get("new_assignment_id") in ids: superseded.add(item.target_id)
    return [a for a in rows if a.assignment_id not in superseded]


def roster(session,task_id):return _rows(session,TaskRosterORM,task_id=task_id)


def participants(session,task_id):
    metas=_rows(session,TaskTrackerORM,task_id=task_id)
    if not metas or not metas[0].roster_initialized:return legacy_participants(session,task_id)
    ids={m.assignment_id for m in roster(session,task_id) if m.role=="assignee" and m.assignment_id}
    return [a for a in _rows(session,AssignmentORM,task_id=task_id) if a.assignment_id in ids]


def ensure_roster(session,task,meta):
    if meta.roster_initialized:return
    for assignment in legacy_participants(session,task.task_id):
        if not any(m.user_id==assignment.assignee_user_id for m in roster(session,task.task_id)):
            session.add(TaskRosterORM(task_id=task.task_id,user_id=assignment.assignee_user_id,role="assignee",
                assignment_id=assignment.assignment_id,created_at=None,updated_at=None))
    meta.roster_initialized=True


def status_of(rows):
    return status_values({assignment_status_as_public(a.status) for a in rows})


def status_values(states):
    states={public_status(value) for value in states}
    if not states:return "open",False
    if len(states)==1:return next(iter(states)),False
    # This is an explicit legacy projection; never updates the individual outcomes.
    for status in ["in_progress","open","completed","closed"]:
        if status in states:return status,True


def metadata(session, task, queue=None):
    rows=_rows(session,TaskTrackerORM,task_id=task.task_id)
    if rows:return rows[0]
    status,mixed=status_of(participants(session,task.task_id))
    item=TaskTrackerORM(task_id=task.task_id,status=status,legacy_mixed_statuses=mixed,assessment_revision=task.revision or 1,
        public_statuses_json=json.dumps({a.assignment_id:assignment_status_as_public(a.status) for a in _rows(session,AssignmentORM,task_id=task.task_id)}),public_updated_at=None,files_json="[]")
    session.add(item)
    from task_queues import bind_task
    bind_task(session,task,item,queue)
    return item


def activity(session, task, kind, actor, description, *, at=None, before=None, after=None, changes=None):
    at=at or now();meta=metadata(session,task);meta.public_updated_at=at
    session.add(
        TaskActivityORM(
            event_id="activity-" + str(uuid.uuid4()),
            task_id=task.task_id,
            kind=kind,
            actor_user_id=actor,
            created_at=at,
            description=description,
            from_status=before,
            to_status=after,
            changes_json=json.dumps(
                changes
                or (
                    [dict(field="status", label="Статус", before=before, after=after)]
                    if before is not None or after is not None
                    else []
                ),
                ensure_ascii=False,
            ),
        )
    )


def seed_existing():
    """Repeatable public tracker upgrades preserve assignments, scores and dates."""
    from task_queues import migrate_columns
    from tracker_stage2 import migrate_milestones
    migrate_columns()
    from sqlalchemy import text
    with engine.begin() as connection:
        names={row[1] for row in connection.execute(text("pragma table_info(task_tracker)"))}
        if "public_statuses_json" not in names:connection.execute(text("alter table task_tracker add column public_statuses_json TEXT NOT NULL DEFAULT '{}'"))
    with SessionLocal() as session:
        for task in session.query(TaskORM).order_by(TaskORM.created_at,TaskORM.task_id):
            meta=metadata(session,task)
            # Only the public vocabulary changes. Historical events and private
            # assignment outcomes/scores are deliberately untouched.
            meta.status=public_status(meta.status)
            if not json.loads(meta.public_statuses_json or "{}"):
                meta.public_statuses_json=json.dumps({a.assignment_id:assignment_status_as_public(a.status) for a in _rows(session,AssignmentORM,task_id=task.task_id)})
            meta.public_statuses_json=json.dumps({key:public_status(value) for key,value in json.loads(meta.public_statuses_json or "{}").items()})
            ensure_roster(session,task,meta)
            revisions=json.loads(meta.public_revisions_json or "{}")
            for assignment in _rows(session,AssignmentORM,task_id=task.task_id):revisions.setdefault(assignment.assignment_id,assignment.revision or 1)
            meta.public_revisions_json=json.dumps(revisions)
        migrate_milestones(session)
        session.commit()
    from task_queues import migrate
    migrate()


def install_activity_hooks():
    if getattr(install_activity_hooks,"installed",False):return
    install_activity_hooks.installed=True
    @event.listens_for(Session,"before_flush")
    def public_changes(session,_context,_instances):
        if session.info.get("tracker_batch"):return
        from access import actor_id
        actor=actor_id.get() or session.info.get("tracker_actor")
        for obj in list(session.new):
            if isinstance(obj,TaskORM):
                ensure_roster(session,obj,metadata(session,obj))
                activity(session,obj,"task_created",obj.created_by_user_id,"Задача создана",at=obj.created_at,
                    changes=[dict(field="title",label="Название",before=None,after=obj.title),
                        dict(field="description",label="Описание",before=None,after=json.loads(obj.description_json or '{}').get('body','')),
                        dict(field="deadline_at",label="Срок",before=None,after=obj.deadline_at),
                        dict(field="status",label="Статус",before=None,after=metadata(session,obj).status)])
            elif isinstance(obj,AssignmentORM):
                task=session.get(TaskORM,obj.task_id)
                if task:
                    meta=metadata(session,task)
                    revisions=json.loads(meta.public_revisions_json or "{}")
                    revisions.setdefault(obj.assignment_id,obj.revision or 1);meta.public_revisions_json=json.dumps(revisions)
                    statuses=json.loads(meta.public_statuses_json or "{}")
                    statuses.setdefault(obj.assignment_id,public_status(meta.status));meta.public_statuses_json=json.dumps(statuses)
                    if meta.roster_initialized and not any(m.user_id==obj.assignee_user_id for m in roster(session,obj.task_id)):
                        session.add(TaskRosterORM(task_id=obj.task_id,user_id=obj.assignee_user_id,role="assignee",assignment_id=obj.assignment_id,created_at=None,updated_at=None))
            elif isinstance(obj,CommentORM):
                task=session.get(TaskORM,obj.task_id)
                if task:
                    changes=[dict(field="comment",label="Комментарий",comment_id=obj.comment_id,before=None,after=json.loads(obj.content_json or '{}').get('body',''))]
                    files=json.loads(obj.files_json or '[]')
                    if files:changes.append(dict(field="comment_attachments",label="Вложения комментария",comment_id=obj.comment_id,before=[],after=_file_refs(session,files)))
                    activity(session,task,"comment_added",obj.author_user_id,"Добавлен комментарий",at=obj.created_at,changes=changes)
        for obj in list(session.dirty):
            if isinstance(obj,TaskORM):
                fields=[name for name in ("title","description_json","deadline_at") if inspect(obj).attrs[name].history.has_changes()]
                if fields:
                    changes=[]
                    for name in fields:
                        hist=inspect(obj).attrs[name].history
                        before=hist.deleted[0] if hist.deleted else None
                        after=hist.added[0] if hist.added else getattr(obj,name)
                        field,label={"title":("title","Название"),"description_json":("description","Описание"),"deadline_at":("deadline_at","Срок")}[name]
                        if name=="description_json":
                            before=json.loads(before or '{}').get('body','');after=json.loads(after or '{}').get('body','')
                        changes.append(dict(field=field,label=label,before=before,after=after))
                    activity(session,obj,"task_updated",actor,"Изменены параметры задачи",changes=changes)
            elif isinstance(obj,CommentORM) and obj.comment_id in session.info.get("comment_activity_written",()):
                # The command wrote its own activity (a checklist mark is not an edit).
                session.info["comment_activity_written"].discard(obj.comment_id)
            elif isinstance(obj,CommentORM) and any(inspect(obj).attrs[name].history.has_changes() for name in ('content_json','files_json')):
                task=session.get(TaskORM,obj.task_id)
                if task:
                    changes=[]
                    if inspect(obj).attrs.content_json.history.has_changes():
                        hist=inspect(obj).attrs.content_json.history
                        before=json.loads(hist.deleted[0] if hist.deleted else '{}').get('body','')
                        after=json.loads(obj.content_json).get('body','')
                        changes.append(dict(field="comment",label="Комментарий",comment_id=obj.comment_id,before=before,after=after))
                    if inspect(obj).attrs.files_json.history.has_changes():
                        hist=inspect(obj).attrs.files_json.history
                        before=json.loads(hist.deleted[0] if hist.deleted else '[]')
                        after=json.loads(obj.files_json or '[]')
                        if before != after:
                            changes.append(
                                dict(
                                    field="comment_attachments",
                                    label="Вложения комментария",
                                    comment_id=obj.comment_id,
                                    before=_file_refs(session, before),
                                    after=_file_refs(session, after),
                                )
                            )
                    if changes:activity(session,task,"comment_edited",actor,"Комментарий отредактирован",at=obj.updated_at,changes=changes)
            # Assignment outcomes/inputs are private accounting. No raw status is
            # reaggregated into public Task workflow after its migration baseline.


def _file_refs(session, ids):
    result=[]
    for fid in ids:
        row=orm_get(session,FileRecordORM,fid)
        if row and row.state=="completed":result.append(dict(file_id=row.file_id,name=row.name,mime_type=row.mime_type,size_bytes=row.size_bytes))
    return result


class TaskFacts:
    """Access facts of one task for one DTO calculation, computed at most once.

    Assembling a task DTO asks the same central questions (readability, relations,
    control epic, public edit and close rights) once per assignment, capability and
    status. They cannot change while the DTO is assembled, so each is evaluated once
    by the ordinary checks. Values live only inside this calculation and are dropped
    at any session change (read_context.Calculation): no permission is kept between
    commands, write units or requests.
    """
    def __init__(self,session,task):
        from read_context import Calculation
        self.session,self.task=session,task
        self._calculation=Calculation(session)

    def value(self,key,load):
        return self._calculation.value(key,load)

    def readable(self,uid):
        return self.value(("read",uid),lambda:db.can_read_task(uid,self.task,self.session))

    def control(self):
        return self.value("control",lambda:is_control_task(self.session,self.task.task_id))

    def relations(self,uid):
        import access
        return self.value(("relations",uid),lambda:access.relations(uid,self.task.scope_kind,self.task.scope_id))

    def season_state(self):
        import access
        return self.value("season_state",lambda:access.season_state(self.task.season_id))


def _facts_for(facts,task):
    return facts if facts is not None and facts.task is task else None


def can_extend_deadline(session, task, meta, uid, state, facts=None):
    """Scoped exception for deadlines on tasks that have yet to be closed."""
    import access

    return bool(
        task.deadline_at
        and public_status(meta.status) not in TERMINAL_STATUSES
        and access.allowed(uid, "task.deadline.extend", task.scope_kind, task.scope_id,
                           state=state, rel=facts.relations(uid) if facts else None)
        and not (facts.control() if facts else is_control_task(session, task.task_id))
    )


def can_work(session,task,uid,facts=None):
    facts=_facts_for(facts,task)
    user=session.get(UserORM,uid)
    meta = metadata(session,task)
    from access import event_locked
    if event_locked(uid, task.scope_kind, task.scope_id):return False
    return bool(meta.task_type != BACKLOG and meta.status!="cancelled" and user and not user.banned and user.account_state=="active" and
        (facts.readable(uid) if facts else db.can_read_task(uid,task,session)) and
        any(a.assignee_user_id==uid for a in participants(session,task.task_id)))


def _submission_dict(session,row,shared=True):
    ref=work_author(session,row.created_by_user_id)
    return dict(submission_id=row.submission_id,submitted_at=row.submitted_at,
        submitted_by=asdict(ref) if ref else None,text=json.loads(row.text_json),
        links=json.loads(row.links_json),files=_file_refs(session,json.loads(row.files_json)))


def enrich_task(session,task,result,uid,facts=None):
    facts=_facts_for(facts,task)
    readable=facts.readable if facts else (lambda reader:db.can_read_task(reader,task,session))
    meta=metadata(session,task)
    if meta.task_number is None:session.flush()
    from task_queues import task_queue,queue_ref,task_read,can_read,public_task_key
    queue=task_queue(session,task)
    # Display only: whether the queue page opens for this reader; the queue itself still answers 403.
    result.queue=dict(queue_ref(queue),readable=can_read(session,queue,uid)) if queue else None
    result.task_key=public_task_key(meta.task_number,queue.key if queue else None,meta.queue_number)
    result.legacy_task_key=meta.legacy_task_key
    parent=session.get(TaskORM,meta.parent_task_id) if meta.parent_task_id else None
    result.parent_task_unavailable=bool(meta.parent_task_id and (not parent or not task_read(session,parent,uid)))
    result.parent_task_id=None if result.parent_task_unavailable else meta.parent_task_id
    if parent and not result.parent_task_unavailable:
        parent_meta=metadata(session,parent);parent_queue=task_queue(session,parent)
        result.parent_task=dict(task_id=parent.task_id,task_key=public_task_key(
            parent_meta.task_number,parent_queue.key if parent_queue else None,parent_meta.queue_number),title=parent.title)
    result.status=public_status(meta.status)
    result.closed_at=meta.closed_at if result.status!="cancelled" else None
    result.legacy_status_conflict=meta.legacy_mixed_statuses
    _project_assignments(session,task,meta,result.assignments,uid,facts)
    result.assignees=[_user_to_ref_dc(session.get(UserORM,a.assignee_user_id)) for a in participants(session,task.task_id)]
    result.assignees=[user for user in result.assignees if user is not None]
    result.watchers=[_user_to_ref_dc(session.get(UserORM,m.user_id)) for m in roster(session,task.task_id) if m.role=="watcher"]
    result.watchers=[user for user in result.watchers if user is not None]
    result.created_by=work_author(session,task.created_by_user_id)
    result.created_at=task.created_at
    result.updated_at=meta.public_updated_at
    owner = (
        session.get(BlockORM, task.scope_id)
        if task.scope_kind == "block"
        else session.get(SubeventORM, task.scope_id)
        if task.scope_kind == "subevent"
        else session.get(EventORM, task.scope_id)
        if task.scope_kind == "event"
        else None
    )
    result.scope_title=(owner.name if task.scope_kind=="block" else owner.title) if owner else "Работа председателя" if task.scope_kind=="chair" else queue.name if queue else "Команда"
    from membership import block_avatar_url
    from domain_models import BlockMetaORM
    block_metas = orm_rows(session,"block.scope_meta",owner.name,
        lambda:session.query(BlockMetaORM).filter_by(legacy_name=owner.name).limit(1).all()) if owner and task.scope_kind == "block" else []
    block_meta = block_metas[0] if block_metas else None
    result.scope_avatar_url = block_avatar_url(session, block_meta)
    result.attachments=_file_refs(session,json.loads(meta.files_json or "[]"))
    rows=orm_rows(session,"task.submissions",task.task_id,lambda:session.query(TaskSubmissionORM).filter_by(task_id=task.task_id).order_by(TaskSubmissionORM.submitted_at).all())
    result.submissions=[_submission_dict(session,row) for row in rows]
    if not rows:
        aids=[a.assignment_id for a in participants(session,task.task_id)]
        old = (
            orm_rows(
                session,
                "task.legacy_submissions",
                tuple(aids),
                lambda: session.query(SubmissionORM)
                .filter(SubmissionORM.assignment_id.in_(aids))
                .order_by(SubmissionORM.submitted_at)
                .all(),
            )
            if aids
            else []
        )
        result.submissions=[_submission_dict(session,row,False) for row in old]
    if uid:
        state=task_state(session,task)
        if readable(uid):
            from task_seasons import next_season_for_task
            if next_season_for_task(session, task, uid, facts):
                result.capabilities.append("carry_task_forward")
            if can_extend_deadline(session, task, meta, uid, state, facts):
                result.capabilities.append("extend_task_deadline")
            result.capabilities += ["change_task_status","start_task","resume_task","submit_task_result"]
            result.allowed_statuses=[status for status in STATUSES if can_change_status(session,task,uid,status,facts)]
            if "completed" not in result.allowed_statuses:result.capabilities.remove("submit_task_result")
            # A subtask is a new task in this queue and in the parent's season.
            from support import is_support_queue
            creation_states = {"planned", "open", "summarizing"} if task.scope_kind == "block" else {"open"} if task.scope_kind == "chair" else {"planned", "open"}
            if (queue and result.queue["readable"] and not queue.deleted_at and queue.key != "KKR"
                    and not is_support_queue(session, queue) and not (block_meta and block_meta.archived_at)
                    and (task.season_id is not None or task.scope_kind == "block") and state in creation_states
                    and not (facts.control() if facts else is_control_task(session,task.task_id))):
                result.capabilities.append("create_subtask")
        result.capabilities+=_task_caps(task,uid,{"review_task":"task.review","attach_task_file":"task.edit"},facts=facts)
        if can_edit_description(session,task,uid,facts):result.capabilities.append("edit_task_description")
        from tracker_collaboration import is_manager
        if is_manager(session,task,uid,facts):result.capabilities.append("manage_task_access")
        if readable(uid):
            member=next((m for m in roster(session,task.task_id) if m.user_id==uid),None)
            # A closed season gets new accounting rows only from its circle: the chair, deputies and HR master.
            import access
            closed_ledger=state=="closed" and not access.allowed(uid,"task.add_assignment",task.scope_kind,task.scope_id,state="closed")
            # The same rule as the roster command: a former assignee who still owns a row may rejoin.
            from task_roster import creates_closed_assignment
            new_row=closed_ledger and creates_closed_assignment(session,task,uid,uid)
            # The service account never takes part in a task (owner, 2026-11-08).
            from service_account import is_service_id
            outsider=is_service_id(uid)
            if result.status!="cancelled" and (not member or member.role!="assignee") and not new_row and not outsider:result.capabilities.append("join_task")
            if (
                result.status != "cancelled"
                and can_change_status(session, task, uid, "in_progress", facts)
                and (
                    not member
                    or member.role != "assignee"
                    or meta.status != "in_progress"
                    or meta.legacy_mixed_statuses
                )
                and not new_row
                and not outsider
            ):
                result.capabilities.append("take_task")
            if (not member or member.role not in {"assignee","watcher"}) and not outsider:result.capabilities.append("watch_task")
            if member and member.role=="watcher":result.capabilities.append("unwatch_task")
            manages_roster = can_manage_task_roster(session,task,uid,facts)
            if manages_roster or can_invite_task_watcher(session,task,uid,queue,facts):
                result.capabilities.append("add_task_watcher")
            if manages_roster:
                result.capabilities.append("remove_task_watcher")
                if not closed_ledger and result.status!="cancelled":result.capabilities.append("assign_task_participants")
                if participants(session,task.task_id):result.capabilities.append("remove_task_assignee")
            if can_edit_public(session,task,uid,facts):
                from task_moves import can_move
                if can_move(session,task,uid,facts):
                    result.capabilities.append("move_task")
            if is_assignee_with_roster_access(session,task,uid,facts):
                result.capabilities.append("remove_self_task_assignee")
    if result.status=="cancelled":
        result.capabilities=[cap for cap in result.capabilities if cap not in {"view_assessment_inputs","edit_assessment_inputs","edit_assessment_dates","review_task"}]
    if meta.task_type == BACKLOG:
        work_caps = {"view_assessment_inputs", "edit_assessment_inputs", "edit_assessment_dates",
                     "review_task", "join_task", "take_task", "assign_task_participants",
                     "remove_task_assignee", "remove_self_task_assignee", "create_subtask",
                     "start_task", "resume_task", "submit_task_result"}
        result.capabilities = [cap for cap in result.capabilities if cap not in work_caps]
    if facts.control() if facts else is_control_task(session,task.task_id):
        result.capabilities = [
            cap
            for cap in result.capabilities
            if cap
            not in {
                "view_assessment_inputs",
                "edit_assessment_inputs",
                "edit_assessment_dates",
                "edit_task",
                "edit_task_description",
                "attach_task_file",
                "review_task",
                "join_task",
                "take_task",
                "watch_task",
                "unwatch_task",
                "assign_task_participants",
                "remove_task_watcher",
                "remove_task_assignee",
                "change_task_status",
                "start_task",
                "resume_task",
                "submit_task_result",
            }
        ]
        result.allowed_statuses=[]
        for assignment in result.assignments:
            assignment.capabilities=[cap for cap in assignment.capabilities if cap not in {"view_assessment_inputs","edit_assessment_inputs"}]
    from tracker_stage2 import enrich
    result = enrich(session,task,result,uid,facts)
    from access import event_locked
    if event_locked(uid, task.scope_kind, task.scope_id):
        # A favourite is personal, and changes no shared task data.
        result.capabilities = [c for c in result.capabilities if c in {
            "view_assessment_inputs", "edit_assessment_inputs", "toggle_task_favorite", "view_unresolved_assignments"
        }]
        result.capabilities.append("event_read_only")
        if "closed" in result.allowed_statuses:
            result.capabilities.append("change_task_status")
    return result


def _project_assignments(session,task,meta,assignments,uid,facts=None):
    """The public projection enrich_task applies to the task's assignment DTOs."""
    status=public_status(meta.status)
    conflict=meta.legacy_mixed_statuses
    current_ids={a.assignment_id for a in participants(session,task.task_id)}
    public_statuses=json.loads(meta.public_statuses_json or "{}")
    public_revisions=json.loads(meta.public_revisions_json or "{}")
    season_state=task_state(session,task)
    worker_caps={"start_assignment","resume_assignment","request_help","submit_result"}
    for assignment in assignments:
        visible_status=public_status(public_statuses[assignment.assignment_id]) if assignment.assignment_id in public_statuses else assignment_status_as_public(assignment.status)
        if assignment.assignment_id in current_ids and not conflict:visible_status=status
        # Assignment command responses retain their legacy public vocabulary.
        assignment.status={"open":"assigned","completed":"submitted","closed":"accepted"}.get(visible_status,visible_status)
        assignment.revision=public_revisions.get(assignment.assignment_id,1)
        assignment.review_note=None
        assignment.capabilities=[c for c in assignment.capabilities if c not in worker_caps]
        if (assignment.assignment_id not in current_ids or status == "cancelled") and "reassign_assignment" in assignment.capabilities:
            assignment.capabilities.remove("reassign_assignment")
        if status=="cancelled":
            assignment.capabilities=[c for c in assignment.capabilities if c not in {"view_assessment_inputs","edit_assessment_inputs"}]
        if uid and season_state != "closed" and assignment.assignment_id in current_ids and assignment.assignee.user_id==uid and can_work(session,task,uid,facts):
            if visible_status=="open":assignment.capabilities += ["start_assignment","submit_result"]
            if visible_status=="in_progress":assignment.capabilities.append("submit_result")


def assignment_response(session,task_id,assignment_id,uid):
    """The entry of db.get_task(task_id,uid).assignments for one assignment.

    Legacy assignment commands answer with one assignment; they no longer assemble
    the whole task DTO (other assignments, links, history, capabilities) to pick it.
    The same converter, projection and control-epic rules apply, in the same order.
    """
    task=session.get(TaskORM,task_id)
    if uid is not None and not db.can_read_task(uid,task,session):raise NotFound("Task not found")
    facts=TaskFacts(session,task)
    assignment=_assignment_orm_to_dc(session,session.get(AssignmentORM,assignment_id),uid,facts=facts)
    meta=metadata(session,task)
    if meta.task_number is None:session.flush()
    _project_assignments(session,task,meta,[assignment],uid,facts)
    if facts.control():
        assignment.capabilities=[cap for cap in assignment.capabilities if cap not in {"view_assessment_inputs","edit_assessment_inputs"}]
    return assignment


def is_control_task(session,task_id):
    from domain_models import KkrControlEpicORM
    ids=cached(session,"kkr.control_task_ids",None,lambda:frozenset(row[0] for row in session.query(KkrControlEpicORM.task_id)),copy_result=False)
    return task_id in ids


def can_edit_public(session,task,uid,facts=None,*,relation_target=None):
    facts=_facts_for(facts,task)
    if relation_target is not None:
        from support import is_support_queue
        from task_queues import task_queue
        if is_support_queue(session, task_queue(session, relation_target)):
            # Editing a linked work item must not unlock support relations.
            return _can_edit_public(session,task,uid,facts,support_relation=True)
    if facts:return facts.value(("edit_public",uid),lambda:_can_edit_public(session,task,uid,facts))
    return _can_edit_public(session,task,uid,None)


def _can_edit_public(session,task,uid,facts,*,support_relation=False):
    import access
    if access.event_locked(uid, task.scope_kind, task.scope_id):return False
    if facts.control() if facts else is_control_task(session,task.task_id):return False
    if not (facts.readable(uid) if facts else db.can_read_task(uid,task,session)):return False
    from task_queues import task_queue,can_read
    from support import is_support_queue,is_staff
    queue=task_queue(session,task)
    state=task_state(session,task)
    support=is_support_queue(session,queue)
    # TODO(read-only): restore a separate reader level here when tasks can be
    # shared for viewing only. Every current grant edits ordinary public fields.
    if state!="closed" and not support and not support_relation and not (queue and queue.key=="KKR"):
        return True
    if support and not is_staff(session,uid):return False
    if queue and queue.is_private and not can_read(session,queue,uid):
        from tracker_collaboration import has_task_grant
        if has_task_grant(session,task.task_id,uid,watcher_only=True):return False
    if access.allowed(uid,"task.edit",task.scope_kind,task.scope_id,state=state):return True
    if state=="closed" and task.scope_kind!="queue":return False
    from task_queues import owns
    return current_author(session, task) == uid or owns(session, queue, uid)


def can_edit_description(session,task,uid,facts=None):
    return can_edit_public(session,task,uid,facts)


def can_invite_task_watcher(session, task, uid, queue, facts=None):
    """Only readers of the private queue can share one task by adding a watcher."""
    from support import is_support_queue
    from task_queues import can_read

    return bool(queue and not queue.deleted_at and queue.key != "KKR"
                and (queue.is_private or is_support_queue(session,queue))
                and can_read(session,queue,uid) and task_state(session,task) != "closed"
                and not (facts.control() if facts else is_control_task(session,task.task_id)))


def can_manage_task_roster(session,task,uid,facts=None):
    facts=_facts_for(facts,task)
    if facts:
        return facts.value(("manage_roster",uid),lambda:_can_manage_task_roster(session,task,uid,facts))
    return _can_manage_task_roster(session,task,uid,None)


def _can_manage_task_roster(session,task,uid,facts):
    from support import is_support_queue
    from task_queues import task_queue,can_read
    from tracker_collaboration import WATCHER_GRANT
    from tracker_collaboration_models import TaskAccessGrantORM
    if facts.control() if facts else is_control_task(session,task.task_id):
        return False
    if not (facts.readable(uid) if facts else db.can_read_task(uid,task,session)):
        return False
    queue=task_queue(session,task)
    closed = task_state(session, task) == "closed"
    support = is_support_queue(session, queue)
    if not closed and not support:
        # All readers may change roles. Granting access to a new reader is
        # checked separately by the assignee and watcher invitation commands.
        return True
    queue_access=bool(queue and can_read(session,queue,uid))
    grant=orm_get(session,TaskAccessGrantORM,(task.task_id,uid)) if not queue_access else None
    if grant and grant.active and grant.source in {"assignment", WATCHER_GRANT}:
        return False
    if can_edit_public(session,task,uid,facts):
        return True
    if closed or not queue_access:
        return False
    return (any(member.user_id==uid and member.role in {"assignee","watcher"} for member in roster(session,task.task_id))
            or any(assignment.assignee_user_id==uid for assignment in participants(session,task.task_id)))


def is_assignee_with_roster_access(session,task,uid,facts=None):
    facts=_facts_for(facts,task)
    if facts.control() if facts else is_control_task(session,task.task_id):return False
    if not (facts.readable(uid) if facts else db.can_read_task(uid,task,session)):return False
    return any(assignment.assignee_user_id==uid for assignment in participants(session,task.task_id))


def can_comment(session,task,uid):
    """Readers can comment unless the event itself has been closed."""
    from access import event_locked
    return bool(task and db.can_read_task(uid,task,session)
                and not event_locked(uid, task.scope_kind, task.scope_id))


def can_edit_comment(session,comment,uid):
    return can_comment(session,session.get(TaskORM,comment.task_id),uid)


def current_author(session, task):
    """Keep the original byline without reactivating old author rights on re-invitation."""
    from access import last_restored_at
    from participation import dt
    from support import owns_task

    uid = task.created_by_user_id
    restored = last_restored_at(session, uid)
    if not restored or (task.created_at and dt(task.created_at) > dt(restored)):
        return uid
    # Personal feedback remains attached to its submitter independently of team roles.
    return uid if owns_task(session, task.task_id, uid) else None


def can_close(session,task,uid,facts=None):
    """An unavailable author's queue owner may finish the task, with normal history. The
    service account is never an available author: a person finishes what it opened."""
    facts=_facts_for(facts,task)
    readable=facts.readable if facts else (lambda reader:db.can_read_task(reader,task,session))
    if not readable(uid):return False
    from task_queues import task_queue,active
    from service_account import is_service_id
    if is_service_id(uid):return True  # every right (owner, 2026-11-08)
    author=current_author(session, task)
    if author and not is_service_id(author) and active(session,author) and readable(author):return author==uid
    queue=task_queue(session,task)
    from task_queues import owns
    return owns(session, queue, uid)


def _team_can_close(session, task, uid, facts):
    """Team leadership permits closing only. A single-ticket grant is insufficient."""
    import access
    from support import is_support_queue
    from task_queues import can_read, task_queue

    if task.scope_kind not in {"block", "subevent"}:
        return False
    if not access.allowed(uid, "task.close_team", task.scope_kind, task.scope_id,
                          state=task_state(session, task), rel=facts.relations(uid) if facts else None):
        return False
    queue = task_queue(session, task)
    return bool(queue and not queue.deleted_at and queue.key not in {"KKR", "WEBSUPPORT"}
                and (queue.scope_kind, queue.scope_id) == (task.scope_kind, task.scope_id)
                and not is_support_queue(session, queue) and can_read(session, queue, uid))


def can_change_status(session,task,uid,status,facts=None):
    import access
    facts=_facts_for(facts,task)
    if facts.control() if facts else is_control_task(session,task.task_id):return False
    if not (facts.readable(uid) if facts else db.can_read_task(uid,task,session)):return False
    meta=metadata(session,task)
    if meta.task_type == BACKLOG and status not in BACKLOG_STATUSES:
        return False
    current=public_status(meta.status)
    if access.event_locked(uid, task.scope_kind, task.scope_id):
        return (status == "closed" and current not in TERMINAL_STATUSES
                and access.HR_MASTER in access.relations(uid))
    if "cancelled" in {status,current} and task_state(session,task)=="closed":
        return False
    if status in TERMINAL_STATUSES or current in TERMINAL_STATUSES:
        privileged = facts.value(("close", uid), lambda: can_close(session, task, uid, facts)) if facts else can_close(session, task, uid)
        return privileged or (status == "closed" and current not in TERMINAL_STATUSES
                              and _team_can_close(session, task, uid, facts))
    return status in STATUSES


def public_changes(session,event,uid):
    from database import TaskQueueORM
    from task_queues import can_read,task_read,task_queue

    allowed = {
        "title",
        "description",
        "deadline_at",
        "status",
        "comment",
        "comment_attachments",
        "result",
        "attachments",
        "parent_task_id",
        "assignees",
        "watchers",
        "season_id",
        "task_type",
        "priority",
        "starts_at",
        "starts_all_day",
        "checklist",
        "links",
        "queue_id",
    }
    changes=[]
    for raw in json.loads(event.changes_json or "[]"):
        if raw.get("field") not in allowed:continue
        item={k:raw[k] for k in ("field","label","before","after") if k in raw}
        if item['field']=='comment_attachments':
            # Public history displays file names like ordinary task attachments;
            # stable IDs/metadata remain in the comment's own version snapshots.
            for side in ('before','after'):
                if isinstance(item.get(side),list):
                    item[side]=[ref['name'] for ref in item[side]]
        if item['field'] in {'assignees','watchers'}:
            item['label']='Исполнители' if item['field']=='assignees' else 'Наблюдатели'
            for side in ('before','after'):
                values=item.get(side)
                if not isinstance(values,list):continue
                refs=[]
                for value in values:
                    ref=_user_to_ref_dc(session.get(UserORM,int(value))) if str(value).isdigit() else None
                    refs.append(asdict(ref) if ref else dict(user_id=None,display_name="Недоступный участник",avatar_url=None))
                item[side]=[ref['display_name'] for ref in refs]
                item[side+'_users']=refs
        if item['field']=='parent_task_id':
            for side in ('before','after'):
                parent=session.get(TaskORM,item.get(side)) if item.get(side) else None
                if parent and task_read(session,parent,uid):
                    q=task_queue(session,parent);m=metadata(session,parent)
                    item[side]=(q.key+'-'+str(m.queue_number)) if q else 'TASK-'+str(m.task_number)
                elif item.get(side):item[side]='Недоступная задача'
        if item['field']=='season_id':
            for side in ('before','after'):
                season=session.get(SeasonORM,item.get(side)) if item.get(side) else None
                if item.get(side):item[side]=season.title if season else 'Недоступный сезон'
        if item['field']=='queue_id':
            for side in ('before','after'):
                queue = session.get(TaskQueueORM, item.get(side)) if item.get(side) else None
                item[side] = queue.name if queue and can_read(session, queue, uid) else 'Недоступная очередь'
        if item['field']=='links':
            from tracker_stage2 import public_link_change
            for side in ('before','after'):
                item[side]=public_link_change(session,item.get(side),uid)
        changes.append(item)
    return changes


def visible_task(session,task_id,uid, *, write=False):
    task=session.get(TaskORM,task_id)
    if not task or not db.can_read_task(uid,task,session):raise NotFound("Task not found")
    if write:
        from access import require_event_write
        require_event_write(uid, task.scope_kind, task.scope_id)
    return task


def history(task_id,uid):
    with db._session() as session:
        task=visible_task(session,task_id,uid)
        events=session.query(TaskActivityORM).filter_by(task_id=task_id).order_by(TaskActivityORM.created_at,TaskActivityORM.event_id).all()
        result=[]
        if not any(e.kind=="task_created" for e in events):
            ref=work_author(session,task.created_by_user_id)
            result.append(
                dict(
                    event_id="created:" + task_id,
                    kind="task_created",
                    created_at=task.created_at,
                    actor=asdict(ref) if ref else None,
                    description="Задача создана",
                    from_status=None,
                    to_status=None,
                    changes=[],
                )
            )
        for row in events:
            ref=work_author(session,row.actor_user_id) if row.actor_user_id else None
            result.append(
                dict(
                    event_id=row.event_id,
                    kind=row.kind,
                    created_at=row.created_at,
                    actor=asdict(ref) if ref else None,
                    description=row.description,
                    from_status=row.from_status,
                    to_status=row.to_status,
                    changes=public_changes(session, row, uid),
                )
            )
        return result


def patch_files(task_id,uid,expected_revision,file_ids,*,increment_revision=True,build_response=True):
    from file_access import check_attachments
    with db._session() as session:
        task=visible_task(session,task_id,uid, write=True);state=task_state(session,task)
        db.require_task_right(uid,"task.edit",task,state,"Forbidden: cannot attach task files","Forbidden: cannot edit closed task files")
        if task.revision!=expected_revision:raise revision_conflict()
        check_attachments(session,file_ids,"task",task_id,uid)
        if any(session.get(FileRecordORM,fid).purpose!="attachment" for fid in file_ids):raise Forbidden("Forbidden: invalid task attachment purpose")
        meta=metadata(session,task);before=json.loads(meta.files_json or "[]")
        meta.files_json=json.dumps(file_ids)
        if increment_revision:task.revision+=1
        if before != file_ids:
            activity(
                session,
                task,
                "attachments_updated",
                uid,
                "Изменены вложения задачи",
                changes=[
                    dict(
                        field="attachments",
                        label="Вложения",
                        before=[x["name"] for x in _file_refs(session, before)],
                        after=[x["name"] for x in _file_refs(session, file_ids)],
                    )
                ],
            )
        session.commit()
        return db.get_task(task_id,uid) if build_response else None


def change_status(
    task_id,
    uid,
    expected_revision,
    status,
    *,
    text="",
    links=None,
    file_ids=None,
    message=None,
    evaluation=None,
    review_note=None,
    reason=None,
    evaluations=None,
    legacy_assignment=None,
    require_result=False,
    respond=None,
    season_id=None,
    season_supplied=False,
):
    """Readers change working status. Team leaders can also close eligible tasks.

    ``respond(session)`` replaces the full task DTO answer (legacy assignment commands)."""
    if respond is None:respond=lambda session:db.get_task(task_id,uid)
    from file_access import check_attachments
    from notifications import emit
    from task_completion import completion_at
    status=public_status(status)
    if status not in STATUSES:raise InvalidInput("Unsupported task status")
    if evaluation is not None or evaluations or review_note is not None:raise InvalidInput("Accounting values require an authorized accounting command")
    links=links or [];file_ids=file_ids or []
    has_result=bool(text.strip() or links or file_ids)
    if require_result and not has_result:raise InvalidInput("A result, link or file is required")
    with db.atomic():
      with db._session() as session:
        task=visible_task(session,task_id,uid);meta=metadata(session,task)
        # A closure by HR must not also submit work, add a comment or rebind the season.
        from access import event_locked, require_event_write
        if has_result or message or season_supplied:
            require_event_write(uid, task.scope_kind, task.scope_id)
        if task.revision!=expected_revision:raise revision_conflict()
        if is_control_task(session,task_id):raise Conflict("Control epic status is managed automatically","control_epic_managed")
        backlog = meta.task_type == BACKLOG
        if backlog and (has_result or status not in BACKLOG_STATUSES):
            raise InvalidInput("Backlogs do not track work or accept work results", "backlog_work_fields")
        if not can_change_status(session,task,uid,status):raise Forbidden("This status transition is not permitted","task_close_author_only")
        if season_supplied:
            if status != "closed":
                raise InvalidInput("A status command may select a season only while closing a block task", "task_season_scope")
            from task_seasons import assign
            assign(session, task, season_id, uid)
        if status=="closed" and not backlog:
            from task_seasons import require_season
            require_season(task)
            from domain_models import KkrControlEpicORM
            control=session.query(KkrControlEpicORM).filter_by(task_id=task_id).first()
            if control and task_state(session,task)!="closed":raise Conflict("Control epic closes only at the end of its season","control_epic_managed")
        if any(not link.startswith(("https://","http://")) for link in links):raise InvalidInput("Invalid result link")
        if file_ids:
            check_attachments(session,file_ids,"assignment" if legacy_assignment else "task",legacy_assignment or task_id,uid)
            if not legacy_assignment and any(session.get(FileRecordORM,fid).purpose!="submission" for fid in file_ids):raise Forbidden("Invalid result file purpose")
        old=public_status(meta.status);stamp=now()
        if status==old and not meta.legacy_mixed_statuses and not has_result and not message and not season_supplied:return respond(session)
        update_accounting = not backlog and old != status and status in TERMINAL_STATUSES and task_state(session, task) != "closed"
        rows = []
        if update_accounting:
            outcomes = AssignmentORM.status.in_(("accepted", "not_completed"))
            if status == "closed" and not meta.historical_entry:
                # Excluded assignees can be included again. Keep their automatic
                # date current without restoring their evaluation or their credit.
                outcomes = outcomes | (
                    (AssignmentORM.status == "cancelled") & AssignmentORM.completion_overridden.is_(False)
                )
            rows = session.query(AssignmentORM).filter(
                AssignmentORM.task_id == task_id, outcomes
            ).all()
        if has_result:
            session.add(TaskSubmissionORM(submission_id="task-submission-"+str(uuid.uuid4()),task_id=task_id,submitted_at=stamp,
                created_by_user_id=uid,text_json=json.dumps({"format":"markdown","body":text}),links_json=json.dumps(links),files_json=json.dumps(file_ids)))
            if legacy_assignment:
                session.add(SubmissionORM(submission_id="submission-"+str(uuid.uuid4()),assignment_id=legacy_assignment,submitted_at=stamp,
                    created_by_user_id=uid,text_json=json.dumps({"format":"markdown","body":text}),links_json=json.dumps(links),files_json=json.dumps(file_ids)))
            activity(session,task,"result_submitted",uid,"Сдан результат задачи",at=stamp,
                changes=[dict(field="result",label="Результат",before=None,after=text)])
        if message and message.strip():
            session.add(CommentORM(comment_id="comment-"+str(uuid.uuid4()),task_id=task_id,author_user_id=uid,
                content_json=json.dumps({"format":"markdown","body":message}),history_json="[]",created_at=stamp))
        meta.status=status;meta.legacy_mixed_statuses=False
        if status=="closed" and old!="closed":meta.closed_at=stamp
        public=json.loads(meta.public_statuses_json or "{}");revisions=json.loads(meta.public_revisions_json or "{}")
        for row in participants(session,task_id):
            public[row.assignment_id]=status;revisions[row.assignment_id]=revisions.get(row.assignment_id,1)+1
        meta.public_statuses_json=json.dumps(public);meta.public_revisions_json=json.dumps(revisions);task.revision+=1
        if old!=status:
            description="Изменён статус задачи"
            if {old,status} & TERMINAL_STATUSES and uid!=task.created_by_user_id:
                from service_account import is_service_id
                if not is_service_id(uid):
                    if event_locked(uid, task.scope_kind, task.scope_id):
                        description = "Задача закрыта мастером HR"
                    elif can_close(session, task, uid):
                        description += " владельцем очереди: автор недоступен"
                    else:
                        description = "Задача закрыта руководителем команды"
            activity(session,task,"status_changed",uid,description,at=stamp,before=old,after=status)
        recipients={m.user_id for m in roster(session,task_id) if m.role in {"assignee","watcher"}}
        if author := current_author(session, task):
            recipients.add(author)
        kind="task_status_changed"
        if status=="help_required":
            from task_queues import task_queue
            queue=task_queue(session,task)
            from task_queues import owner_ids
            recipients |= set(db.get_scope_leads(task.scope_kind,task.scope_id)) | set(owner_ids(session, queue))
            kind="task_help_required"
        emit(session,[u for u in recipients if db.can_read_task(u,task,session)],kind,
            dict(task_id=task_id,title=task.title,status=status,task_details=dict(
                previous_status=old,status=status,deadline_at=task.deadline_at)),
            "task-status:"+task_id+":"+str(task.revision),uid)
        if update_accounting:
            from database import _recalculate_assignment_contribution
            from season_summaries import refresh
            completed = completion_at(session, task, meta) if rows and status == "closed" else None
            for row in rows:
                if completed and not meta.historical_entry and (
                    row.completion_overridden is False or not row.effective_completed_at
                ):
                    row.effective_completed_at = completed
                    row.completion_overridden = False
                if row.status != "cancelled":
                    _recalculate_assignment_contribution(session,row,task)
            if task.season_id and any(row.status != "cancelled" for row in rows):
                refresh(session,task.season_id,uid,"Изменён статус задачи")
        session.commit()
        return respond(session)


def require_closed_task(session,task,state):
    """KKR of a task is filled after its author closed it, as in the accounting batch; a
    closed season's correction is not refused (owner 2026-11-01, SE-12). Callers check the
    right first, so a caller without it keeps its 403/404."""
    status=public_status(metadata(session,task).status)
    if status=="cancelled":
        raise Conflict("A cancelled task cannot be assessed", "task_cancelled")
    from task_seasons import require_season
    require_season(task)
    if state!="closed" and status!="closed":
        raise Conflict("Close the task before filling accounting","task_not_closed")


def private_review(assignment_id,uid,expected_revision,status,*,evaluation=None,reason=None,review_note=None,**_ignored):
    from season_summaries import refresh
    with db.atomic():
        with db._session() as session:
            row = session.get(AssignmentORM, assignment_id)
            if not row:
                raise NotFound("Assignment not found")
            task = visible_task(session, row.task_id, uid, write=True)
            state = task_state(session, task)
            db.require_task_right(
                uid,
                "task.review",
                task,
                state,
                "Forbidden: cannot review task accounting",
                "Forbidden: cannot review closed accounting",
            )
            if metadata(session, task).status == "cancelled":
                raise Conflict("A cancelled task cannot be assessed", "task_cancelled")
            if task.scope_kind == "queue":
                raise InvalidInput("Independent tasks have no accounting source")
            # «Принять работу» and «не выполнено» are KKR assessment; a return for revision and
            # an exclusion are not, and stay available on an open task.
            if status in {"accepted", "not_completed"}:
                require_closed_task(session, task, state)
            if row.inputs_revision != expected_revision:
                raise revision_conflict()
            note = reason or review_note or ""
            before = dict(
                status=row.status,
                hours=row.hours,
                evaluation=row.evaluation,
                effective_completed_at=row.effective_completed_at,
            )
            if status in {"cancelled", "not_completed", "needs_revision"} and not note.strip():
                raise InvalidInput("Reason is required")
            if status in {"cancelled", "not_completed"} and row.status not in ACTIVE:
                raise Conflict("Only unfinished private assignments may receive this outcome")
            if status == "accepted" and row.status in {"cancelled", "not_completed"}:
                raise Conflict("Private accounting outcome cannot be reopened by acceptance")
            if status == "needs_revision" and row.status not in {"submitted", "accepted"}:
                observed = (
                    session.query(TaskSubmissionORM).filter_by(task_id=task.task_id).first()
                    or session.query(SubmissionORM).filter_by(assignment_id=assignment_id).first()
                )
                if not observed:
                    raise Conflict("Private assignment has no reviewable result")
            if status == "accepted":
                if evaluation not in (1, 1.5):
                    raise InvalidInput("Evaluation must be 1 or 1.5")
                if row.hours is None:
                    raise InvalidInput("Hours must be set before acceptance")
                if not row.effective_completed_at:
                    from task_completion import completion_at

                    shared = (
                        session.query(TaskSubmissionORM)
                        .filter_by(task_id=task.task_id)
                        .order_by(TaskSubmissionORM.submitted_at.desc())
                        .first()
                    )
                    old = (
                        session.query(SubmissionORM)
                        .filter_by(assignment_id=assignment_id)
                        .order_by(SubmissionORM.submitted_at.desc())
                        .first()
                    )
                    observed = [s.submitted_at for s in (shared, old) if s]
                    row.effective_completed_at = completion_at(session, task) or (
                        max(observed) if observed else None
                    )
                    row.completion_overridden = False
                    if not row.effective_completed_at:
                        raise InvalidInput(
                            "A real submission or explicit authorized completion date is required"
                        )
            elif status == "not_completed":
                if evaluation not in (0, -1):
                    raise InvalidInput("Evaluation must be 0 or -1")
            elif status not in {"cancelled", "needs_revision"}:
                raise InvalidInput("Unsupported accounting outcome")
            row.status = status
            if status in {"accepted", "not_completed"}:
                row.evaluation = evaluation
            elif status == "cancelled":
                row.evaluation = None
            row.review_note = note
            row.revision += 1
            row.inputs_revision += 1
            row.updated_at = now()
            session.info.setdefault("manual_inputs_revision", set()).add(row.assignment_id)
            session.add(
                AuditLogORM(
                    target_kind="assignment",
                    target_id=assignment_id,
                    changed_by_user_id=uid,
                    reason=note or "Accounting decision",
                    old_values_json=json.dumps(before),
                    new_values_json=json.dumps(
                        dict(
                            status=status,
                            hours=row.hours,
                            evaluation=row.evaluation,
                            effective_completed_at=row.effective_completed_at,
                        )
                    ),
                    created_at=now(),
                )
            )
            try:
                _recalculate_assignment_contribution(session, row, task)
                refresh(session, task.season_id, uid, note or "Accounting decision")
                session.commit()
            finally:
                session.info.get("manual_inputs_revision", set()).discard(row.assignment_id)
            return assignment_response(session, task.task_id, assignment_id, uid)


def legacy_command(assignment_id,uid,expected_revision,status,*,required_source_status=None,**kwargs):
    if status in {"accepted","not_completed","cancelled","needs_revision"}:
        return private_review(assignment_id,uid,expected_revision,status,**kwargs)
    with db.atomic():
      with db._session() as session:
        row=session.get(AssignmentORM,assignment_id)
        if not row:raise NotFound("Assignment not found")
        task=session.get(TaskORM,row.task_id)
        if not task or not db.can_read_task(uid,task,session):raise NotFound("Assignment not found")  # GL-24
        from access import require_event_write
        require_event_write(uid, task.scope_kind, task.scope_id)
        if row.assignee_user_id!=uid:raise Forbidden("Forbidden: own assignment required")
        if row.assignment_id not in {r.assignment_id for r in participants(session,row.task_id)}:raise Conflict("Assignment is no longer current")
        if task_state(session,task)=="closed":raise season_closed()
        meta=metadata(session,task);revision=json.loads(meta.public_revisions_json or "{}").get(row.assignment_id,1)
        if revision!=expected_revision:raise revision_conflict()
        if required_source_status and public_status(meta.status)!=public_status(required_source_status):raise Conflict("Current public status does not permit this legacy command")
        return change_status(task.task_id,uid,task.revision,status,legacy_assignment=assignment_id,require_result=status=="submitted",
            respond=lambda current:assignment_response(current,task.task_id,assignment_id,uid),**kwargs)


def _facets(index,rows):
    """Authorized scope and assignee facets of the selection before personal filters."""
    from membership import scope_out
    scopes={};assignees={}
    for task in rows:
        scope=scope_out(task.scope)
        if scope['kind'] in {"block","subevent","event","chair"}:scopes[(scope['kind'],scope['id'])]=dict(**scope,title=index.scope_title(task))
        for user_id in task.assignee_ids:
            person=index.user_ref(user_id)
            if person and person.user_id is not None:assignees[person.user_id]=asdict(person)
    return dict(scopes=sorted(scopes.values(),key=lambda x:(x['title'],x['id'])),
        assignees=sorted(assignees.values(),key=lambda x:(x['display_name'],x['user_id'])))


def _selection(session,uid,queue_id,season_id,scope_kind,scope_id):
    from membership import legacy_name
    internal_scope=legacy_name(scope_id) if scope_kind=="block" and scope_id else scope_id
    if queue_id:
        # The queue's own check first: a missing or closed queue refuses its task list exactly
        # like GET /task-queues/{id}, before the reader's task index is built. The queue page
        # starts both reads together (PF-14). get() refuses exactly when can_read() is false.
        from task_queues import can_read, find_queue, get
        queue=find_queue(session,queue_id)
        if not can_read(session,queue,uid):
            get(queue_id,uid,include_assignable=False)
        queue_id=queue.queue_id
    from task_reads import TaskIndex
    index=TaskIndex(session,uid,season_id=season_id,scope_kind=scope_kind,scope_id=internal_scope)
    rows=index.readable()
    if queue_id:
        rows=[t for t in rows if t.queue and t.queue["queue_id"]==queue_id]
    return index,rows,internal_scope,queue_id


def task_facets(uid,*,queue_id=None,season_id=None,scope_kind=None,scope_id=None):
    """The facets task_page returns, for a filter panel that needs only them."""
    with db._session() as session:
        index,rows,_,_=_selection(session,uid,queue_id,season_id,scope_kind,scope_id)
        return _facets(index,rows)


def task_page(
    uid,
    *,
    queue_id=None,
    season_id=None,
    scope_kind=None,
    scope_id=None,
    mine=False,
    watching=False,
    live_only=False,
    status=None,
    q="",
    unfinished=False,
    overdue=False,
    assignee_user_id=None,
    task_type=None,
    priority=None,
    favorite=False,
    date_from=None,
    date_to=None,
    sort="deadline",
    order="asc",
    cursor=None,
    limit=20,
    converter,
    include_facets=True,
    exclude_kkr_control=False,
):
    from api_contract import cursor_page
    with db._session() as session:
        index,rows,internal_scope,queue_id=_selection(session,uid,queue_id,season_id,scope_kind,scope_id)
        if live_only:
            rows = [task for task in rows if index.live(task)]
        facets=_facets(index,rows) if include_facets else {}
        # Only narrows the reader's own list: the correction picker skips managed control epics (PF-06).
        if exclude_kkr_control:rows=[t for t in rows if not is_control_task(session,t.task_id)]
        if mine:
            rows = [t for t in rows if uid in t.assignee_ids or (watching and uid in t.watcher_ids)]
        if assignee_user_id is not None:rows=[t for t in rows if assignee_user_id in t.assignee_ids]
        if status:rows=[t for t in rows if t.status==public_status(status)]
        if task_type:rows=[t for t in rows if t.task_type==task_type]
        if priority:rows=[t for t in rows if t.priority==priority]
        if favorite:rows=[t for t in rows if t.is_favorite]
        from tracker_stage2 import _moment, PRIORITY_ORDER
        from validation import timestamp
        if date_from:date_from=timestamp(date_from)
        if date_to:date_to=timestamp(date_to)
        if date_from and date_to and _moment(date_from)>=_moment(date_to):raise InvalidInput("Date window must be increasing")
        if date_from:rows=[t for t in rows if t.deadline_at and _moment(t.deadline_at)>=_moment(date_from)]
        def planning_start(item):
            if item.task_type == BACKLOG:
                return None
            start = item.starts_at or item.created_at
            if not start:
                return item.deadline_at
            if item.deadline_at:
                return min(start, item.deadline_at, key=_moment)
            return start
        if date_to:rows=[t for t in rows if planning_start(t) and _moment(planning_start(t)) < _moment(date_to)]
        if unfinished:rows=[t for t in rows if t.status in PUBLIC_ACTIVE]
        if overdue:
            current=datetime.now(timezone.utc)
            rows=[t for t in rows if t.status in PENDING_WORK_STATUSES and t.deadline_at and datetime.fromisoformat(t.deadline_at.replace('Z','+00:00'))<current]
        needle=q.strip().casefold()
        if needle:rows=[t for t in rows if needle in t.title.casefold() or needle in t.task_key.casefold() or (t.legacy_task_key and needle in t.legacy_task_key.casefold())]
        field={'deadline':'deadline_at','updated':'updated_at','created':'created_at','priority':'priority','starts':'starts_at'}[sort]
        def key(item):
            if sort=='priority':value=str(PRIORITY_ORDER[item.priority])
            elif sort=='starts':value=planning_start(item) or ""
            else:value=getattr(item,field) or item.created_at or ""
            return value,item.task_id
        import base64,hashlib,binascii

        context = hashlib.sha256(
            json.dumps(
                dict(
                    uid=uid,
                    queue_id=queue_id,
                    season_id=season_id,
                    scope_kind=scope_kind,
                    scope_id=internal_scope,
                    mine=mine,
                    **({"watching": True} if mine and watching else {}),
                    **({"live_only": True} if live_only else {}),
                    status=status,
                    q=needle,
                    unfinished=unfinished,
                    overdue=overdue,
                    assignee_user_id=assignee_user_id,
                    task_type=task_type,
                    priority=priority,
                    favorite=favorite,
                    date_from=date_from,
                    date_to=date_to,
                    sort=sort,
                    order=order,
                    limit=limit,
                    **({"exclude_kkr_control": True} if exclude_kkr_control else {}),
                ),
                sort_keys=True,
            ).encode()
        ).hexdigest()
        inner=None
        if cursor:
            try:
                token=json.loads(base64.urlsafe_b64decode(cursor.encode('ascii')))
                if token.get('v')!=1 or token.get('context')!=context or not isinstance(token.get('key'),str):raise InvalidInput("Task cursor does not match these filters")
                inner=token['key']
            except (ValueError,TypeError,AttributeError,UnicodeError,binascii.Error):raise InvalidInput("Task cursor does not match these filters")
        page=cursor_page(rows,key,inner,descending=order=="desc",limit=limit)
        following=base64.urlsafe_b64encode(json.dumps(dict(v=1,context=context,key=page.next_cursor)).encode()).decode() if page.next_cursor else None
        index.prepare(page.items)
        return dict(items=[converter(index.project(item)) for item in page.items],next_cursor=following,total=len(rows),
            **facets)
