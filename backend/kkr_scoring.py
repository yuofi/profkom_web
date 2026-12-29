"""Pure calculations shared by previews, persisted contributions and history."""
import json
import math
from datetime import datetime, timedelta, timezone
from typing import Optional


# The five KKR criteria documented in docs/architecture/kkr.md:
# key, label and multiplier, in the table's order and wording. The formula, the stored defaults, the
# readers, the export and history read this table; the frontend names them the same
# (frontend/src/utils/kkrCriteria.ts). A key the table does not name is ignored, so a stored record
# with one scores as if it were absent.
KKR_CRITERIA_TABLE = (
    ("unique", "Задача уникальная", 1.2),
    ("in_person", "Требует очного присутствия", 1.2),
    ("creative", "Задача требует творческого подхода", 1.3),
    ("external_communication", "Требует общения с администрацией или людьми вне вуза", 1.1),
    ("fixed_time", "Выполняется в определённое время", 1.1),
)
KKR_CRITERIA = {key: label for key, label, _ in KKR_CRITERIA_TABLE}
KKR_FACTORS = {key: factor for key, _, factor in KKR_CRITERIA_TABLE}
NO_CRITERIA_JSON = json.dumps(dict.fromkeys(KKR_CRITERIA, False), separators=(",", ":"))


def criteria_flags(stored) -> dict:
    """Every criterion as a boolean, in table order, from stored criteria JSON or a dict.
    A key the record lacks is False; an unknown key or unreadable JSON is ignored."""
    if stored is None or isinstance(stored, str):
        try:
            stored = json.loads(stored or "{}")
        except ValueError:
            stored = {}
    if not isinstance(stored, dict):
        stored = {}
    return {key: bool(stored.get(key, False)) for key in KKR_CRITERIA}


def kkr_day(value: str):
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone(timedelta(hours=3))).date()


def kkr_lateness(deadline_day, completed, rules):
    """Calendar days overdue and the same factor used by the accounting editor."""
    days = 0
    if deadline_day and completed:
        try:
            days = max(0, (kkr_day(completed) - deadline_day).days)
        except (ValueError, OverflowError, AttributeError):
            pass  # Preserve the legacy fallback for unreadable completion dates.
    return days, max(0.0, 1.0 - days / (rules or {}).get("late_days", 3.0))


def calculate_kkr_score(
    assigned_at_str: str,
    deadline_at_str: str,
    criteria_dict: dict,
    hours: Optional[float],
    evaluation: Optional[float],
    effective_completed_at_str: Optional[str] = None,
    *,
    rules: Optional[dict] = None,
) -> Optional[float]:
    if evaluation is None or hours is None:
        return None
    if evaluation == 0:
        return 0.0

    rules = rules or {}
    deadline_at = None
    if deadline_at_str:
        try:
            assigned_at = kkr_day(assigned_at_str)
            deadline_at = kkr_day(deadline_at_str)
        except Exception:
            return 0.0
        available_days = max(1, (deadline_at - assigned_at).days + 1)
        # The automatic urgency premium of a short deadline. It is the only urgency in the score
        # (owner, 2026-11-08): no criterion adds to it.
        weight = float(hours) * (1.0 + rules.get("urgency_bonus", 1.0) / math.sqrt(available_days))
    else:
        # An absent deadline has neither urgency premium nor lateness penalty.
        weight = float(hours)

    # Only the criteria of KKR_CRITERIA_TABLE multiply; a key the record lacks or the table does not
    # name multiplies by nothing.
    criteria_factor = 1.0
    factors = rules.get("criteria_factors", KKR_FACTORS)
    for k in KKR_FACTORS:
        if criteria_dict.get(k):
            criteria_factor *= factors[k]

    if evaluation == -1:
        return -criteria_factor * weight

    # Positive evaluation (1 or 1.5)
    _, deadline_factor = kkr_lateness(deadline_at, effective_completed_at_str, rules)
    multiplier = rules.get("high_evaluation_factor", 1.5) if evaluation == 1.5 else float(evaluation)
    score = deadline_factor * criteria_factor * multiplier * weight
    return score
