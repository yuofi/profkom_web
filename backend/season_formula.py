"""Versioned seasonal parameters for scoring tasks and merits."""
from collections import defaultdict
import json
import math

from fastapi import Depends
from pydantic import Field, StrictFloat

import access
from auth import get_current_user
from database import AssignmentORM, ContributionORM, KKR_FACTORS, MeritORM, SeasonORM, TaskORM, TaskTrackerORM, calculate_kkr_score, criteria_flags, db
from domain_models import SeasonFormulaORM
from errors import Forbidden, InvalidInput, NotFound, revision_conflict, season_closed
from models import User
from registration import audit, now
from season_summaries import current, refresh
from task_completion import kkr_issue_date
from validation import Command


DEFAULT_RULES = dict(criteria_factors=KKR_FACTORS, urgency_bonus=1.0, late_days=3.0, high_evaluation_factor=1.5)


class FormulaRules(Command):
    criteria_factors: dict[str, StrictFloat] = Field(min_length=len(KKR_FACTORS), max_length=len(KKR_FACTORS))
    urgency_bonus: StrictFloat = Field(ge=0, le=5)
    late_days: StrictFloat = Field(ge=0.01, le=365)
    high_evaluation_factor: StrictFloat = Field(ge=1, le=5)


class FormulaPreview(Command):
    rules: FormulaRules
    expected_revision: int


class FormulaChange(FormulaPreview):
    expected_summary_version: int = Field(ge=0)
    reason: str = Field(min_length=1, max_length=500)


def season_rules(session, season_id):
    cache = session.info.setdefault("season_formula_rules", {})
    if season_id not in cache:
        row = session.get(SeasonFormulaORM, season_id) if season_id else None
        cache[season_id] = (json.loads(row.rules_json), f"kkr_v1_season_{row.revision}") if row else (None, "kkr_v1")
    return cache[season_id]


def _season(session, season_id):
    season = session.get(SeasonORM, season_id)
    if not season:
        raise NotFound("Season not found")
    return season


def _view(session, season, uid):
    row = session.get(SeasonFormulaORM, season.season_id)
    return dict(rules=json.loads(row.rules_json) if row else DEFAULT_RULES, revision=row.revision if row else 1,
                can_edit=season.state != "closed" and access.allowed(uid, "kkr.formula.edit"))


def _changes(session, season, rules, *, task_ids=None, merit_ids=None):
    """Score existing ledger entries without creating or deleting work records."""
    sid = season.season_id
    changes = []
    tasks = session.query(ContributionORM, TaskORM.created_at, TaskTrackerORM.starts_at, TaskORM.deadline_at, TaskORM.criteria_json,
                          AssignmentORM.hours, AssignmentORM.evaluation, AssignmentORM.effective_completed_at).select_from(ContributionORM).join(
        AssignmentORM, AssignmentORM.assignment_id == ContributionORM.assignment_id).join(
        TaskORM, TaskORM.task_id == AssignmentORM.task_id).outerjoin(
        TaskTrackerORM, TaskTrackerORM.task_id == TaskORM.task_id).filter(ContributionORM.season_id == sid)
    if task_ids is not None:
        tasks = tasks.filter(TaskORM.task_id.in_(task_ids))
    for entry, created_at, planned_start, deadline_at, criteria, hours, evaluation, completed_at in tasks:
        score = calculate_kkr_score(
            kkr_issue_date(created_at, planned_start), deadline_at,
            criteria_flags(criteria), hours, evaluation, completed_at, rules=rules,
        )
        if score is not None:
            changes.append((entry, score))

    merits = session.query(ContributionORM, MeritORM.merit_id, MeritORM.assigned_at, MeritORM.deadline_at,
                           MeritORM.criteria_json, MeritORM.recipients_json).select_from(ContributionORM).join(
        MeritORM, MeritORM.merit_id == ContributionORM.merit_id).filter(ContributionORM.season_id == sid)
    if merit_ids is not None:
        merits = merits.filter(MeritORM.merit_id.in_(merit_ids))
    inputs = {}
    for entry, merit_id, assigned_at, deadline_at, raw_criteria, raw_recipients in merits:
        if merit_id not in inputs:
            inputs[merit_id] = (criteria_flags(raw_criteria),
                {recipient.get("user_id"): recipient for recipient in json.loads(raw_recipients or "[]")})
        criteria, recipients = inputs[merit_id]
        recipient = recipients.get(entry.user_id)
        if recipient:
            score = calculate_kkr_score(assigned_at, deadline_at, criteria,
                                        recipient.get("hours", 0), recipient.get("evaluation"),
                                        recipient.get("completed_at"), rules=rules)
            changes.append((entry, score if score is not None else 0.0))
    return changes


def _impact(session, season, changes, rules):
    from season_coefficients import weighted_score

    values = {entry.contribution_id: score for entry, score in changes}
    by_person = defaultdict(list)
    for entry in session.query(ContributionORM).filter_by(season_id=season.season_id):
        score = values.get(entry.contribution_id, entry.score)
        by_person[entry.participant_id].append(weighted_score(session, season.season_id, entry.source_kind, entry.source_id, score))
    try:
        for scores in by_person.values():
            math.fsum(scores)
        before = math.fsum(entry.score or 0 for entry, _ in changes)
        after = math.fsum(score for _, score in changes)
    except (OverflowError, ValueError) as error:
        raise InvalidInput("Formula produces an invalid score", "formula_overflow") from error
    summary = current(session, season.season_id)
    example = calculate_kkr_score("2026-01-01T12:00:00+00:00", "2026-01-04T12:00:00+00:00",
                                  {"creative": True}, 4, 1.5, "2026-01-05T12:00:00+00:00", rules=rules)
    return dict(evaluated=len(changes), changed=sum(score != entry.score for entry, score in changes),
                before=before, after=after, example=example, summary_version=summary.version if summary else 0)


def _apply_scores(changes, version):
    stamp = now()
    for entry, score in changes:
        entry.score = score
        entry.calculation_version = version
        entry.updated_at = stamp


def reprice_moved_work(session, season, task_ids, merit_ids):
    """Keep ledger identities and original inputs, including manual completion dates."""
    rules, version = season_rules(session, season.season_id)
    changes = _changes(session, season, rules, task_ids=task_ids, merit_ids=merit_ids)
    if changes:
        # Reject overflow under the destination's coefficients before either summary advances.
        _impact(session, season, changes, rules)
        _apply_scores(changes, version)


def _prepare(session, season_id, uid, payload):
    if not access.allowed(uid, "kkr.formula.edit"):
        raise Forbidden("Season formula editor required")
    season = _season(session, season_id)
    if season.state == "closed":
        raise season_closed("Formula is frozen with the season")
    view = _view(session, season, uid)
    if view["revision"] != payload.expected_revision:
        raise revision_conflict()
    rules = payload.rules.model_dump()
    factors = rules["criteria_factors"]
    if set(factors) != set(KKR_FACTORS) or any(not math.isfinite(value) or not 0 <= value <= 5 for value in factors.values()):
        raise InvalidInput("Expected a valid factor for each criterion", "invalid_formula_factors")
    return season, view, rules, _changes(session, season, rules)


def register_routes(router):
    @router.get("/seasons/{season_id}/kkr-formula")
    def get_formula(season_id: str, cur: User = Depends(get_current_user)):
        # Parameters describe the calculation; they contain no individual grades or results.
        with db._session() as session:
            return _view(session, _season(session, season_id), cur.user_id)

    @router.post("/seasons/{season_id}/kkr-formula/preview")
    def preview_formula(season_id: str, payload: FormulaPreview, cur: User = Depends(get_current_user)):
        with db._session() as session:
            season, _, rules, changes = _prepare(session, season_id, cur.user_id, payload)
            return _impact(session, season, changes, rules)

    @router.put("/seasons/{season_id}/kkr-formula")
    def change_formula(season_id: str, payload: FormulaChange, cur: User = Depends(get_current_user)):
        with db.atomic(), db._session() as session:
            season, view, rules, changes = _prepare(session, season_id, cur.user_id, payload)
            impact = _impact(session, season, changes, rules)
            if impact["summary_version"] != payload.expected_summary_version:
                raise revision_conflict("Season accounting changed since preview")
            if view["rules"] == rules:
                return view
            revision = payload.expected_revision + 1
            session.merge(SeasonFormulaORM(season_id=season_id, revision=revision, rules_json=json.dumps(rules, sort_keys=True)))
            session.info.get("season_formula_rules", {}).pop(season_id, None)
            _apply_scores(changes, f"kkr_v1_season_{revision}")
            audit(session, "season_formula", season_id, cur.user_id, payload.reason.strip(),
                  dict(revision=view["revision"], rules=view["rules"]), dict(revision=revision, rules=rules))
            refresh(session, season_id, cur.user_id, payload.reason.strip())
            return dict(rules=rules, revision=revision, can_edit=True)
