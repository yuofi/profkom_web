"""Role bonuses are raw task averages. Season coefficients apply at projection time."""
from collections import defaultdict
from datetime import datetime, timezone
import json
from math import fsum
from uuid import uuid4

from database import ContributionORM, EventORM, MasterBonusORM, RoleAssignmentORM, SubeventORM
from domain_models import SummaryVersionORM

SUBEVENT_BONUSES = {"subevent_leader_bonus", "subevent_deputy_bonus"}
EXTRA_BONUSES = SUBEVENT_BONUSES | {"block_deputy_bonus"}
BONUSES = EXTRA_BONUSES | {"master_bonus"}


def role_holders(session, scope, scopes, roles):
    result = defaultdict(set)
    if scopes:
        for sid, role, uid in session.query(
            RoleAssignmentORM.scope_id, RoleAssignmentORM.role, RoleAssignmentORM.user_id
        ).filter(RoleAssignmentORM.scope_kind == scope, RoleAssignmentORM.scope_id.in_(scopes),
                 RoleAssignmentORM.role.in_(roles)):
            result[sid, role].add(uid)
    return result


def _credit(season_id, kind, scope, uid, amount, title):
    # Active roles and rosters only contain live accounts. On closure the accounting
    # identity is frozen alongside the other contributions, including zero bonuses.
    return ContributionORM(season_id=season_id, participant_id=f"participant-{uid}", user_id=uid,
                           source_kind=kind, source_id=scope, source_title=title, score=amount,
                           calculation_version="leadership_bonus_v1")


def block_deputy_bonuses(session, masters):
    holders = role_holders(session, "block", [m.block_id for m in masters], ["deputy_master"])
    for master in masters:
        if not master.recipient_participant_id:
            continue
        for uid in sorted(holders[master.block_id, "deputy_master"]):
            if f"participant-{uid}" != master.recipient_participant_id:
                yield _credit(master.season_id, "block_deputy_bonus", master.block_id, uid,
                              master.amount / 2, "Заместитель мастера: " + master.block_id)


def _averages(rosters, contributions):
    scores = defaultdict(list)
    for row in contributions:
        if row.source_kind == "subevent_task" and row.score is not None:
            scores[row.source_id, row.participant_id].append(row.score)
    averages = {}
    for sid, organizers in rosters.items():
        totals = (fsum(scores.get((sid, pid), ())) for pid in organizers)
        positive = [total for total in totals if total > 0]
        averages[sid] = fsum(positive) / len(positive) if positive else 0.0
    return averages


def subevent_bonuses(session, season_id, children, contributions):
    """Deduplicate by person within a subevent, even for deputies of several leads."""
    holders = role_holders(session, "subevent", [c.subevent_id for c in children],
                           ["subevent_leader", "deputy_subevent_leader"])
    rosters = {}
    for child in children:
        sid = child.subevent_id
        organizers = set(json.loads(child.organizer_user_ids_json or "[]"))
        rosters[sid] = sorted(f"participant-{uid}" for uid in organizers - holders[sid, "subevent_leader"])
    averages = _averages(rosters, contributions)
    rows = []
    for child in children:
        sid = child.subevent_id
        leads = holders[sid, "subevent_leader"]
        deputies = holders[sid, "deputy_subevent_leader"] - leads
        for uid in sorted(leads):
            rows.append(_credit(season_id, "subevent_leader_bonus", sid, uid, averages[sid],
                                "Ответственный: " + child.title))
        for uid in sorted(deputies):
            rows.append(_credit(season_id, "subevent_deputy_bonus", sid, uid, averages[sid] / 2,
                                "Заместитель ответственного: " + child.title))
    return rows, rosters


def season_bonuses(session, season_id, masters, contributions):
    children = session.query(SubeventORM).join(EventORM, EventORM.event_id == SubeventORM.event_id).filter(
        EventORM.season_id == season_id).all()
    rows, rosters = subevent_bonuses(session, season_id, children, contributions)
    rows.extend(block_deputy_bonuses(session, masters))
    return rows, rosters


def freeze(session, season_id, masters):
    tasks = session.query(ContributionORM).filter_by(season_id=season_id, source_kind="subevent_task")
    rows, rosters = season_bonuses(session, season_id, masters, tasks)
    for row in rows:
        row.bonus_id = "leadership-" + uuid4().hex
        row.contribution_id = "contrib-" + row.bonus_id
        row.created_at = datetime.now(timezone.utc).isoformat()
        session.add(row)
    return rosters


def recalculate_frozen(session, season_id, contributions):
    """Only update existing recipients, using the original eligible roster even after role changes."""
    rows = [c for c in contributions if c.source_kind in EXTRA_BONUSES]
    if not rows:
        return
    from season_analytics import FACTS_KEY
    first = session.query(SummaryVersionORM).filter_by(season_id=season_id).order_by(SummaryVersionORM.version).first()
    rosters = json.loads(first.summary_json)[FACTS_KEY]["bonus_organizers"]
    averages = _averages(rosters, contributions)
    masters = {m.block_id: m.amount for m in session.query(MasterBonusORM).filter_by(season_id=season_id)}
    for row in rows:
        if row.source_kind == "block_deputy_bonus":
            row.score = masters[row.source_id] / 2
        else:
            row.score = averages[row.source_id] * (1 if row.source_kind == "subevent_leader_bonus" else 0.5)
