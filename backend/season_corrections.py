"""An administrative season correction moves the complete hierarchy atomically."""

from errors import Conflict, Forbidden, InvalidInput, NotFound, revision_conflict, season_closed
import uuid
from database import (
    db,
    SeasonORM,
    EventORM,
    SubeventORM,
    TaskORM,
    TaskTrackerORM,
    MeritORM,
    ReportORM,
    AssignmentORM,
    ContributionORM,
    SeasonCorrectionORM,
)
from models import SeasonCorrectionResult
from event_rules import event_after_end, subevent_after_end
from validation import season_limit
from participation import dt
from registration import now, audit
from season_formula import reprice_moved_work
from season_summaries import refresh


def preview_event(event_id, uid):
    import access
    if not access.allowed(uid, "season.correct"):
        raise Forbidden("Forbidden: season correction requires leadership access")
    with db._session() as session:
        from domain_models import KkrControlEpicORM
        control_ids={r.task_id for r in session.query(KkrControlEpicORM)}
        event = session.get(EventORM, event_id)
        if not event:
            raise NotFound("Event not found")
        season = session.get(SeasonORM, event.season_id)
        if not season or season.state == "closed":
            raise season_closed("Conflict: source season is closed")
        from access import require_event_write
        require_event_write(uid, "event", event_id)
        subs = [row.subevent_id for row in session.query(SubeventORM).filter_by(event_id=event_id)]
        return dict(
            object_id=event_id,
            source_season_id=event.season_id,
            revision=event.revision,
            counts=dict(
                subevents=len(subs),
                tasks=session.query(TaskORM)
                .filter(~TaskORM.task_id.in_(control_ids))
                .filter(
                    (TaskORM.scope_kind == "subevent") & TaskORM.scope_id.in_(subs)
                    | ((TaskORM.scope_kind == "event") & (TaskORM.scope_id == event_id))
                )
                .count(),
                reports=session.query(ReportORM)
                .filter(
                    ((ReportORM.owner_kind == "event") & (ReportORM.owner_id == event_id))
                    | ((ReportORM.owner_kind == "subevent") & ReportORM.owner_id.in_(subs))
                )
                .count(),
                merits=session.query(MeritORM)
                .filter(
                    (MeritORM.event_id == event_id)
                    | ((MeritORM.scope_kind == "subevent") & MeritORM.scope_id.in_(subs))
                )
                .count(),
            ),
        )


def record_correction(session, kind, object_id, source_id, target_id, reason, uid):
    session.add(SeasonCorrectionORM(
        correction_id=str(uuid.uuid4()),
        object_kind=kind,
        object_id=object_id,
        source_season_id=source_id,
        target_season_id=target_id,
        changed_by_user_id=uid,
        reason=reason,
        created_at=now(),
    ))
    audit(session, kind, object_id, uid, reason, dict(season_id=source_id), dict(season_id=target_id))


def correct(kind, id, revision, target_id, reason, uid):
    import access

    with db.atomic():
        with db._session() as s:
            carry_forward = not access.allowed(uid, "season.correct")
            if carry_forward:
                from task_seasons import can_carry_forward
                if kind != "block_task":
                    raise Forbidden("Season correction requires leadership access")
                task = s.get(TaskORM, id)
                if not task or task.scope_kind != "block" or not db.can_read_task(uid, task, s):
                    raise NotFound("Block task not found")
                if not can_carry_forward(s, task, uid, target_id):
                    raise Forbidden("Cannot carry this task into the requested season")
            if not reason or not reason.strip():
                raise InvalidInput("Reason is required")
            from domain_models import KkrControlEpicORM
            control_ids={r.task_id for r in s.query(KkrControlEpicORM)}
            target = s.get(SeasonORM, target_id)
            if not target:
                raise NotFound("Target season not found")
            if target.state == "closed":
                raise season_closed("Conflict: target season is closed")
            tasks = []
            merits = []
            reports = []
            if kind == "event":
                from access import require_event_write
                require_event_write(uid, "event", id)
                obj = s.get(EventORM, id)
                if not obj:
                    raise NotFound("Event not found")
                if s.get(SeasonORM, obj.season_id).state == "closed":
                    raise season_closed("Conflict: source season is closed")
                subs = [
                    r.subevent_id for r in s.query(SubeventORM).filter_by(event_id=id)
                ]
                tasks = (
                    s.query(TaskORM).filter(~TaskORM.task_id.in_(control_ids))
                    .filter(
                        ((TaskORM.scope_kind == "subevent") & TaskORM.scope_id.in_(subs)) | ((TaskORM.scope_kind == "event") & (TaskORM.scope_id == id))
                    )
                    .all()
                )
                merits = (
                    s.query(MeritORM)
                    .filter(
                        (MeritORM.event_id == id)
                        | (
                            (MeritORM.scope_kind == "subevent")
                            & MeritORM.scope_id.in_(subs)
                        )
                    )
                    .all()
                )
                reports = (
                    s.query(ReportORM)
                    .filter(
                        ((ReportORM.owner_kind == "event") & (ReportORM.owner_id == id))
                        | (
                            (ReportORM.owner_kind == "subevent")
                            & ReportORM.owner_id.in_(subs)
                        )
                    )
                    .all()
                )
                if event_after_end(s, [obj], target.ends_at) is not None:
                    raise InvalidInput("Event dates exceed target season")
                subject = subevent_after_end(s, [id], target.ends_at)
                if subject is not None:
                    raise InvalidInput(
                        "Subevent dates exceed target season", "subevent_season_dates", subject=subject
                    )
            elif kind == "block_task":
                obj = s.get(TaskORM, id)
                if not obj or obj.scope_kind != "block" or id in control_ids:
                    raise NotFound("Block task not found")
                tasks = [obj]
            elif kind == "merit":
                obj = s.get(MeritORM, id)
                if not obj:
                    raise NotFound("Merit not found")
                if obj.source_kind not in ("chair_merit", "block_volunteer"):
                    raise InvalidInput("Only independent merits can move separately")
                merits = [obj]
            else:
                raise InvalidInput("Invalid correction object kind")
            for task in tasks:
                if not db.can_read_task(uid,task,s):raise Forbidden("Queue access is required for every moved task")
            # A correction moves a complete hierarchy. Parent links cannot silently cross seasons.
            relation_error = "task_season_relations" if carry_forward else "conflict"
            moving={task.task_id for task in tasks}
            for meta in s.query(TaskTrackerORM).filter(TaskTrackerORM.parent_task_id.isnot(None)):
                if meta.task_id not in moving and meta.parent_task_id not in moving:continue
                child=s.get(TaskORM,meta.task_id);parent=s.get(TaskORM,meta.parent_task_id)
                child_season=target_id if meta.task_id in moving else child.season_id if child else None
                parent_season=target_id if meta.parent_task_id in moving else parent.season_id if parent else None
                if child_season != parent_season:
                    raise Conflict("Season correction must preserve task hierarchy", relation_error)
            from database import TaskLinkORM
            for link in s.query(TaskLinkORM):
                if link.kind=="related" and (link.source_task_id in control_ids or link.target_task_id in control_ids):continue
                if link.source_task_id not in moving and link.target_task_id not in moving:continue
                left=s.get(TaskORM,link.source_task_id);right=s.get(TaskORM,link.target_task_id)
                left_season=target_id if link.source_task_id in moving else left.season_id if left else None
                right_season=target_id if link.target_task_id in moving else right.season_id if right else None
                if left_season != right_season:
                    raise Conflict("Season correction must preserve task relations", relation_error)
            if obj.revision != revision:
                raise revision_conflict()
            source_id = obj.season_id
            source = s.get(SeasonORM, source_id)
            if source_id == target_id:
                raise InvalidInput("Source and target must differ")
            if not source or source.state == "closed":
                raise season_closed("Conflict: source season is closed")
            if kind != "event" and target.state == "planned":
                raise InvalidInput("Only event hierarchy can move to a planned season")
            from merit_rules import validate_saved_dates
            for item in [*tasks, *merits]:
                if item.season_id != source_id:
                    raise Conflict("Conflict: inconsistent hierarchy season")
                if isinstance(item, MeritORM):
                    validate_saved_dates(item, target.starts_at, target.ends_at)
                elif item.deadline_at and dt(item.deadline_at) > season_limit(target.ends_at):
                    raise InvalidInput("Child deadline exceeds target season")
            if any(r.season_id != source_id for r in reports):
                raise Conflict("Conflict: inconsistent report season")
            if kind == "event":
                obj.season_id = target_id
                obj.revision += 1
            for item in [*tasks, *merits]:
                if isinstance(item,TaskORM):
                    from tracker import metadata, activity
                    from validation import validate_planned_start
                    meta = metadata(s, item)
                    validate_planned_start(meta.starts_at, None, target)
                    meta.assessment_revision = (meta.assessment_revision or 1) + 1
                    activity(s,item,"task_updated",uid,"Изменён сезон задачи",changes=[
                        dict(field="season_id",label="Сезон",before=source_id,after=target_id)])
                item.season_id = target_id
                item.revision += 1
            for report in reports:
                report.season_id = target_id
                report.revision += 1
            aids = s.query(AssignmentORM.assignment_id).filter(AssignmentORM.task_id.in_(moving))
            mids = [m.merit_id for m in merits]
            s.query(ContributionORM).filter(
                (ContributionORM.assignment_id.in_(aids))
                | (ContributionORM.merit_id.in_(mids))
            ).update({"season_id": target_id}, synchronize_session="fetch")
            # The chair's independent works are one source table per season.
            # Moving a work must also move its stable source identity.
            from season_summaries import chair_merit_table_id
            s.query(ContributionORM).filter(
                ContributionORM.merit_id.in_(mids),
                ContributionORM.source_kind == "chair_merit",
            ).update({"source_id": chair_merit_table_id(target_id)}, synchronize_session="fetch")
            reprice_moved_work(s, target, moving, mids)
            record_correction(s, kind, id, source_id, target_id, reason, uid)
            refresh(s, source_id, uid, reason)
            refresh(s, target_id, uid, reason)
            s.commit()
            return SeasonCorrectionResult(
                object_kind=kind,
                object_id=id,
                source_season_id=source_id,
                target_season_id=target_id,
                revision=obj.revision,
            )
