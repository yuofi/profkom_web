"""Classify block task work without changing the source of the KKR credit."""

from collections import defaultdict

from domain_models import MembershipORM, ScopeTenureORM
from participation import dt


def _instant(value):
    if not value:
        return None
    try:
        return dt(value)
    except (ValueError, AttributeError):
        # A legacy timestamp without a time zone cannot establish an instant.
        return None


class BlockWorkRoster:
    """Load historical intervals once for a block view or a whole season snapshot."""

    def __init__(self, session, block_ids):
        self._intervals = defaultdict(list)
        if not block_ids:
            return
        members = session.query(
            MembershipORM.block_id,
            MembershipORM.participant_id,
            MembershipORM.joined_at,
            MembershipORM.observed_since,
            MembershipORM.left_at,
        ).filter(
            MembershipORM.block_id.in_(block_ids),
            MembershipORM.category.in_(("member", "junior")),
        )
        for row in members:
            start = _instant(row.joined_at or row.observed_since)
            self._intervals[row.block_id, row.participant_id].append((start, _instant(row.left_at)))

        # A leader need not have an ordinary membership. Never match a reused block name.
        leaders = session.query(
            ScopeTenureORM.scope_block_id,
            ScopeTenureORM.user_id,
            ScopeTenureORM.started_at,
            ScopeTenureORM.ended_at,
        ).filter(
            ScopeTenureORM.scope_kind == "block",
            ScopeTenureORM.scope_block_id.in_(block_ids),
            ScopeTenureORM.role.in_(("master", "deputy_master")),
            ScopeTenureORM.user_id.is_not(None),
        )
        for row in leaders:
            key = row.scope_block_id, f"participant-{row.user_id}"
            self._intervals[key].append((_instant(row.started_at), _instant(row.ended_at)))

    def is_external(self, block_id, participant_id, completed_at, closed_at):
        # An early closure can leave the accounting date at a future deadline.
        dates = (_instant(completed_at), _instant(closed_at))
        at = min((date for date in dates if date is not None), default=None)
        if at is None:
            return False  # Preserve the task column of undated legacy credits.
        return not any(
            (start is None or start <= at) and (end is None or at < end)
            for start, end in self._intervals.get((block_id, participant_id), ())
        )
