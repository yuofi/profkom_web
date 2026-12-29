"""One optimistic, atomic accounting command for shared criteria and all assignees."""
from dataclasses import asdict, dataclass
import json
import math
from typing import Literal
from sqlalchemy.orm import joinedload
from fastapi import Depends
from pydantic import BaseModel, Field, StrictFloat, StrictInt
from validation import Command, assessment, hours as validate_hours, planned_start, task_time
from errors import InvalidInput, Forbidden, NotFound, revision_conflict, Conflict
from auth import get_current_user
from models import User
from database import (
    AssignmentORM, ContributionORM, KKR_CRITERIA, SeasonORM, TaskORM,
    TaskTrackerORM, UserORM, _recalculate_assignment_contribution,
    _user_ref_with_avatar, calculate_kkr_score, criteria_flags, db, kkr_day, kkr_lateness,
)
from registration import audit, now
import access
from participation import dt
from task_completion import completion_at, kkr_issue_date
from tracker_status import BACKLOG

# The batch names exactly the criteria of database.KKR_CRITERIA_TABLE, no fewer and no more.


def _load(session, task_id, uid, write=False):
    task=session.get(TaskORM,task_id)
    if not task or not db.can_read_task(uid,task,session):raise NotFound('Task not found')
    meta=session.query(TaskTrackerORM).filter_by(task_id=task_id).first()
    if meta and meta.task_type == BACKLOG:
        raise InvalidInput("Backlogs have no accounting inputs", "backlog_not_accountable")
    from task_seasons import require_season
    require_season(task)
    season=session.get(SeasonORM,task.season_id)
    if not season or task.scope_kind=='queue':raise InvalidInput('Bind the queue to an accounting scope first','accounting_scope_required')
    from tracker import public_status
    if meta and public_status(meta.status)=="cancelled":raise Conflict('A cancelled task cannot be assessed','task_cancelled')
    if not meta or public_status(meta.status)!='closed':raise Conflict('Close the task before filling accounting','task_not_closed')
    db.require_task_right(
        uid,
        "task.inputs.edit" if write else "task.inputs.view",
        task,
        season.state,
        "Accounting access required",
        "Only the chair, deputies and HR master correct closed season accounting",
    )
    from domain_models import KkrControlEpicORM
    if session.query(KkrControlEpicORM).filter_by(task_id=task_id).first():raise InvalidInput('A control epic is not an accounting work task','control_epic_managed')
    return task,meta,season


def _can_correct(uid, task, meta, season):
    return bool(meta.closed_at and not meta.historical_entry and access.allowed(
        uid, 'task.completion.edit', task.scope_kind, task.scope_id, state=season.state))


def _late_zero_days(deadline_at, rules, row, completed, score):
    if score != 0 or row.evaluation not in (1, 1.5) or not row.hours or not deadline_at:
        return None
    try:
        deadline = kkr_day(deadline_at)
    except (ValueError, OverflowError):
        return None
    days, factor = kkr_lateness(deadline, completed, rules)
    return days if factor == 0 else None


def projection(task_id, uid):
    with db._session() as session:
        task,meta,season=_load(session,task_id,uid)
        editable=access.allowed(uid,'task.inputs.edit',task.scope_kind,task.scope_id,state=season.state)
        from tracker import participants
        from season_coefficients import weighted_score
        from season_formula import season_rules
        rules, _ = season_rules(session, season.season_id)
        default_completed = completion_at(session, task, meta)
        capabilities = ['edit_assessment_inputs'] if editable else []
        if access.allowed(uid, 'task.dates.edit', task.scope_kind, task.scope_id, state=season.state):
            capabilities.append('edit_assessment_dates')
        if editable and _can_correct(uid, task, meta, season):
            capabilities.append('edit_assessment_completion')
        current={row.assignment_id for row in participants(session,task_id)}
        from directory import avatar_urls

        pairs = (
            session.query(AssignmentORM, UserORM)
            .outerjoin(UserORM, UserORM.user_id == AssignmentORM.assignee_user_id)
            .options(joinedload(UserORM.contact))
            .filter(AssignmentORM.task_id == task_id)
            .order_by(AssignmentORM.created_at, AssignmentORM.assignment_id)
            .all()
        )
        avatars = avatar_urls(session, (
            user for _, user in pairs
            if user and user.account_state != "purged" and not user.is_service
        ))
        contributions = session.query(ContributionORM).filter(
            ContributionORM.assignment_id.in_([row.assignment_id for row, _ in pairs]),
            ContributionORM.season_id == season.season_id,
            ContributionORM.score.is_not(None),
        )
        scores = {entry.assignment_id: weighted_score(session, entry.season_id, entry.source_kind,
                                                      entry.source_id, entry.score) for entry in contributions}
        rows=[]
        for row, user in pairs:
            ref = _user_ref_with_avatar(user, avatars.get(row.assignee_user_id))
            score = scores.get(row.assignment_id) if row.status != 'cancelled' else None
            rows.append(dict(assignment_id=row.assignment_id,assignee=asdict(ref),hours=row.hours,evaluation=row.evaluation,
                excluded=row.status=='cancelled',effective_completed_at=row.effective_completed_at,revision=row.inputs_revision,
                completion_overridden=bool(row.completion_overridden),
                is_current=row.assignment_id in current, comment=row.accounting_comment,
                score=score, late_zero_days=_late_zero_days(task.deadline_at, rules, row, row.effective_completed_at or default_completed, score)))
        return dict(task_id=task_id,public_revision=task.revision,revision=meta.assessment_revision,
            criteria=criteria_flags(task.criteria_json),closed_at=meta.closed_at,season_closed=season.state=='closed',
            assigned_at=task.assigned_at,created_at=task.created_at,deadline_at=task.deadline_at,completion_at=default_completed,
            starts_at=meta.starts_at, starts_all_day=bool(meta.starts_all_day), deadline_all_day=bool(meta.deadline_all_day),
            completion_min=kkr_issue_date(task.created_at, meta.starts_at),
            assignments=rows,historical_entry=bool(meta.historical_entry),
            capabilities=capabilities)


class PreviewRow(BaseModel):
    # Preview checks dates and hours per row so one incomplete input does not hide other scores.
    model_config = Command.model_config

    assignment_id:str
    expected_revision:StrictInt=Field(ge=1)
    hours:StrictFloat|StrictInt|None=None
    evaluation:Literal[-1,0,1,1.5]|None=None
    excluded:bool=False
    effective_completed_at: str | None = None
    comment: str | None = Field(default=None, max_length=10000)


class BatchRow(PreviewRow, Command):
    """Saved values retain the shared command validators and date normalization."""


class DateChange(Command):
    starts_at: str | None = None
    starts_all_day: bool = False
    deadline_at: str | None = None
    deadline_all_day: bool = False


@dataclass(frozen=True)
class TaskDates:
    starts_at: str | None
    starts_all_day: bool
    deadline_at: str | None
    deadline_all_day: bool

    def corrected(self, change, created_at):
        if change is None:
            return self
        # The KKR editor checks the final pair, independently of creation, closure and season.
        fields = change.model_fields_set
        start, start_day = self.starts_at, self.starts_all_day
        deadline, deadline_day = self.deadline_at, self.deadline_all_day
        if 'starts_at' in fields:
            start_day = change.starts_all_day
            start = planned_start(change.starts_at, all_day=start_day, previous=start)
        elif 'starts_all_day' in fields:
            raise InvalidInput('A start is required for the all-day setting')
        if 'deadline_at' in fields:
            if change.deadline_at is None:
                raise InvalidInput('A deadline is required')
            deadline_day = change.deadline_all_day
            candidate = task_time(change.deadline_at, all_day=deadline_day, end=True)
            if not deadline or dt(candidate) != dt(deadline):
                deadline = candidate
        elif 'deadline_all_day' in fields:
            raise InvalidInput('A deadline is required for the all-day setting')
        if deadline and dt(deadline) < dt(kkr_issue_date(created_at, start)):
            raise InvalidInput('Task start must not be after the deadline', 'task_start_after_deadline')
        return TaskDates(start, start_day, deadline, deadline_day)


def _dates(task, meta):
    return TaskDates(meta.starts_at, bool(meta.starts_all_day), task.deadline_at, bool(meta.deadline_all_day))


class AccountingBatch(Command):
    dates: DateChange | None = None
    expected_public_revision:StrictInt=Field(ge=1)
    expected_revision:StrictInt=Field(ge=1)
    criteria:dict[str,bool]
    assignments:list[BatchRow]=Field(max_length=500)
    reason:str|None=None
    template_selection:dict|None=None


class PreviewDraft(AccountingBatch):
    assignments: list[PreviewRow] = Field(max_length=500)


class AssignmentScore(BaseModel):
    assignment_id: str
    score: float | None
    late_zero_days: int | None = None


class AccountingPreview(BaseModel):
    completion_at: str | None = None
    assignments: list[AssignmentScore]


def _draft_rows(session, task, meta, payload):
    if payload.expected_public_revision != task.revision or payload.expected_revision != meta.assessment_revision:
        raise revision_conflict()
    rows = {row.assignment_id: row for row in session.query(AssignmentORM).filter_by(task_id=task.task_id)}
    given = {value.assignment_id for value in payload.assignments}
    if len(given) != len(payload.assignments) or given != set(rows):
        raise revision_conflict('The task assignees changed; reload accounting')
    if set(payload.criteria) != set(KKR_CRITERIA):
        raise InvalidInput('Invalid criteria')
    if any(value.expected_revision != rows[value.assignment_id].inputs_revision for value in payload.assignments):
        raise revision_conflict()
    return rows, criteria_flags(payload.criteria)


def _check_corrections(payload, uid, task, meta, season, *, saving):
    if meta.historical_entry:
        return
    corrections = [value for value in payload.assignments if value.effective_completed_at is not None]
    if not corrections:
        return
    if not _can_correct(uid, task, meta, season):
        raise Forbidden('Cannot correct the completion date for this task')
    if saving:
        if any(value.excluded or value.evaluation not in (1, 1.5) for value in corrections):
            raise InvalidInput('Correct completion only for credited work', 'invalid_completion_date')
        if not (payload.reason or '').strip():
            raise InvalidInput('Completion correction requires a reason', 'completion_reason_required')


def _included_completion(value, row, task, meta, default_completed, issue_date):
    if value.hours is None or value.evaluation is None:
        raise InvalidInput('Hours and evaluation are required for every included assignee', 'missing_assessment')
    if meta.historical_entry:
        completed = value.effective_completed_at or row.effective_completed_at
        if value.evaluation in (1, 1.5):
            if not completed:
                raise InvalidInput('Record the actual completion date', 'historical_completion_required')
            if not dt(task.assigned_at) <= dt(completed) <= dt(meta.closed_at or now()):
                raise InvalidInput('The completion must follow assignment and precede recorded closure', 'invalid_historical_dates')
    elif value.effective_completed_at is not None:
        completed = dt(value.effective_completed_at).isoformat()
        if not kkr_day(issue_date) <= kkr_day(completed) <= kkr_day(meta.closed_at):
            raise InvalidInput('Completion must be between start and closure', 'invalid_completion_date')
    else:
        completed = row.effective_completed_at or default_completed
    assessment(value.evaluation, completed)
    return completed


def preview(task_id, payload, uid):
    from season_coefficients import weighted_score
    from season_formula import season_rules

    with db._session() as session:
        task, meta, season = _load(session, task_id, uid, write=True)
        rows, criteria = _draft_rows(session, task, meta, payload)
        _check_corrections(payload, uid, task, meta, season, saving=False)
        dates = _dates(task, meta).corrected(payload.dates, task.created_at)
        default_completed = completion_at(session, task, meta)
        issue_date = kkr_issue_date(task.created_at, dates.starts_at)
        rules, _ = season_rules(session, season.season_id)
        scores = []
        for value in payload.assignments:
            score = None
            completed = None
            if not value.excluded:
                try:
                    if value.hours is not None:
                        validate_hours(value.hours)
                    completed = _included_completion(value, rows[value.assignment_id], task, meta, default_completed, issue_date)
                    raw = calculate_kkr_score(issue_date, dates.deadline_at, criteria, value.hours,
                                              value.evaluation, completed, rules=rules)
                    if raw is not None:
                        score = weighted_score(session, season.season_id, task.scope_kind, task.scope_id, raw)
                except (ValueError, OverflowError):
                    # Incomplete and unsavable rows have no score while the draft is edited.
                    pass
            scores.append(AssignmentScore(assignment_id=value.assignment_id, score=score,
                late_zero_days=_late_zero_days(dates.deadline_at, rules, value, completed, score)))
        return AccountingPreview(assignments=scores, completion_at=default_completed)


def save(task_id, payload, uid):
    with db.atomic():
      with db._session() as session:
        task,meta,season=_load(session,task_id,uid,True)
        rows, criteria = _draft_rows(session, task, meta, payload)
        _check_corrections(payload, uid, task, meta, season, saving=True)
        reason=(payload.reason or '').strip()
        if season.state=='closed' and not reason:raise InvalidInput('A closed season correction requires a reason')
        previous = _dates(task, meta)
        dates = previous.corrected(payload.dates, task.created_at)
        if dates != previous and not reason:
            raise InvalidInput('Date correction requires a reason', 'kkr_date_reason_required')
        reason = reason or 'Заполнение ККР закрытой задачи'
        default_completed = completion_at(session, task, meta)
        issue_date = kkr_issue_date(task.created_at, dates.starts_at)
        completions = {}
        # Validate the complete snapshot before touching a single row. 0 is a value.
        for value in payload.assignments:
            if value.hours is not None:validate_hours(value.hours)
            if not value.excluded:
                completions[value.assignment_id] = _included_completion(value, rows[value.assignment_id], task, meta, default_completed, issue_date)
        if dates != previous:
            if season.state == 'closed':
                from season_summaries import store_snapshot
                store_snapshot(session, task.season_id, uid, reason)
            meta.starts_at, meta.starts_all_day = dates.starts_at, dates.starts_all_day
            task.deadline_at, meta.deadline_all_day = dates.deadline_at, dates.deadline_all_day
            task.revision += 1
            meta.assessment_revision += 1
            db.record_task_inputs_audit(session, task, uid, reason, asdict(previous), asdict(dates))
            if previous.starts_at != dates.starts_at:
                from tracker import activity
                activity(session, task, 'task_updated', uid, 'Изменена дата начала задачи', at=task.updated_at,
                         changes=[dict(field='starts_at', label='Дата начала', before=previous.starts_at, after=dates.starts_at)])
        old_criteria=json.loads(task.criteria_json)
        # A stored key the table does not name is ignored, so the same choice saved again is no change.
        if criteria_flags(old_criteria)!=criteria:
            task.criteria_json=json.dumps(criteria);meta.assessment_revision+=1
            audit(session,'task',task_id,uid,reason,{'criteria':old_criteria},{'criteria':criteria})
        stamp=now()
        for value in payload.assignments:
            row=rows[value.assignment_id]
            old=dict(hours=row.hours,evaluation=row.evaluation,effective_completed_at=row.effective_completed_at,
                     completion_overridden=bool(row.completion_overridden),
                     status=row.status,accounting_comment=row.accounting_comment)
            row.status='cancelled' if value.excluded else ('accepted' if value.evaluation in (1,1.5) else 'not_completed')
            row.hours=value.hours
            row.evaluation=None if value.excluded else value.evaluation
            if meta.historical_entry:
                if value.effective_completed_at is not None and not value.excluded and value.evaluation in (1, 1.5):
                    row.effective_completed_at = value.effective_completed_at
            elif not value.excluded:
                if value.effective_completed_at is not None:
                    row.completion_overridden = True
                elif not row.effective_completed_at:
                    row.completion_overridden = False
                row.effective_completed_at = completions[row.assignment_id]
            if 'comment' in value.model_fields_set:
                row.accounting_comment = (value.comment or '').strip() or None
            row.updated_at=stamp
            new=dict(hours=row.hours,evaluation=row.evaluation,effective_completed_at=row.effective_completed_at,
                     completion_overridden=bool(row.completion_overridden),
                     status=row.status,accounting_comment=row.accounting_comment)
            if old!=new:audit(session,'assignment',row.assignment_id,uid,reason,old,new)
            _recalculate_assignment_contribution(session, row, task, meta=meta)
            if payload.template_selection:
                from profile_features import capture_template_use
                capture_template_use(session,uid,payload.template_selection,'assessment',row.assignment_id,
                    dict(hours=row.hours,evaluation=row.evaluation,criteria=criteria))
        session.flush()
        if any(score is not None and not math.isfinite(score) for (score,) in session.query(ContributionORM.score).filter(ContributionORM.assignment_id.in_(rows))):
            raise InvalidInput("Accounting result must be finite")
        from season_summaries import refresh
        refresh(session,task.season_id,uid,reason)
        session.flush()
        return projection(task_id,uid)


def register_routes(router):
    @router.get('/tasks/{task_id}/accounting-batch')
    def get_batch(task_id:str,cur:User=Depends(get_current_user)):
        return projection(task_id,cur.user_id)
    @router.put('/tasks/{task_id}/accounting-batch')
    def put_batch(task_id:str,payload:AccountingBatch,cur:User=Depends(get_current_user)):
        return save(task_id,payload,cur.user_id)
    @router.post('/tasks/{task_id}/accounting-batch/preview', response_model=AccountingPreview)
    def preview_batch(task_id:str,payload:PreviewDraft,cur:User=Depends(get_current_user)):
        return preview(task_id,payload,cur.user_id)
