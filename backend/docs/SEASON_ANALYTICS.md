# Read-only season accounting analytics

Two endpoints serve the [season UI](../../docs/product/kkr.md#как-читать-аналитику).
Both check `summary.view` and `kkr.view`. Neither grants access to manage a season.
See [role boundaries](../../docs/product/access.md#кто-видит-ккр) and
[accounting writes](KKR_ACCOUNTING.md).

| Endpoint | Unit of aggregation | Before approval |
| --- | --- | --- |
| [GET /api/seasons/{id}/statistics](../season_coefficients.py) | Source, task or working epic, distinct assignee and participant subtotal | Task counts from tracker rows, scores from the summary including provisional bonuses |
| [GET /api/seasons/{id}/analytics](../season_analytics.py) | Accepted assignment, distinct task, contribution and Moscow week | Current private outcomes and the same provisional leadership bonuses as the summary |

## Mark meanings and presentation

The [participant table](../../frontend/src/pages/Workspace/SummaryTable.tsx)
displays saved decisions. The stored keys `kick` and `nice` mean involuntary
exclusion for insufficient work and voluntary departure for personal reasons,
respectively. These marks never enter the score formula. For decision updates
see [summary versions](KKR_ACCOUNTING.md#версии-сводной).

## Metric definitions

The following definitions apply to `/analytics`. Optional filters select
`participant_id` (stable accounting identity, including anonymized participants)
and `block_id` (accounting source). A block selects its tasks, volunteering and
bonuses for masters and deputies. Current membership does not redirect an event,
subevent or chair contribution to that block. Unknown identities return 404
after authorization.

- `completed_tasks` counts distinct Task IDs with at least one selected
  `accepted` assignment whose evaluation is present. Eligible scopes are
  `block`, `subevent`, `event` and `chair`. Service control epics are excluded.
  A regular epic can qualify. Joint tasks count once across selected people.
- `credited_hours` sums those accepted assignment hours. A missing value makes
  the total null. Coverage reports how many values are missing. Merit hours
  and `not_completed` assignments do not contribute.
- `kkr` sums selected weighted current or approved contributions, including
  negative scores, zeroes, merits and leadership bonuses. Unknown
  scores remain unknown. `source_breakdown` groups them by source kind.

A cancelled ticket contributes no completed work or hours, even when an
assignment still carries an accepted evaluation. A former assignee keeps
credited work unless that assignment is explicitly excluded from accounting.
These rules apply to live calculations and newly approved versions.

Before approval the summary and analytics share
[`_SeasonBonusInputs.current_contributions`](../database.py). The projection
replaces any recorded leadership bonuses in memory with the current amounts
for block masters, subevent leads and their deputies. Both views apply the
source coefficient once. Analytics filters the result by recipient and source
after computing each bonus from the whole team. For example, an organizer
earning 4 raw points in a block with coefficient 2 and no other positive
contributors receives 8 points. The master also receives 8, even when the
filter selects only that master. The master bonus detail reports the raw
amount of 4. A bonus adds no assignment, task or hours.

## Time and completeness

`as_of` is UTC. Weekly buckets start on Monday in Moscow. Hours and task
contributions use `effective_completed_at` on each assignment. Merit contributions
use the recipient's `completed_at`. Bonuses and records without a proven timestamp
remain `unallocated`. Naive and invalid timestamps are unknown. Creation,
update and approval times never substitute for completion. A known date outside
the season keeps its actual week.

For a joint task, the last selected accepted completion determines the task's
week. If any selected accepted date is missing, the task count goes to
`unallocated`. Individual hours and contributions with known dates keep their
own weeks. Weekly values plus unallocated values reconcile to known totals.
The graph allocates the selected ledger retrospectively. It cannot reconstruct
the balance that a user saw at a past date.

`coverage` reports accepted assignments, missing hours and undated records.
Counts unavailable in a summary-only snapshot are null. A legacy total without
source attribution remains available while its allocation by block is unknown.
Cross-season comparison applies the same filters and basis selection per season.

## Approved snapshots

Planned, open and summarizing seasons use `basis.kind=current_ledger`.
For a closed season `/analytics` selects the latest approved `SummaryVersionORM`,
falling back to the saved approved `SeasonSummaryORM` if no version exists.
The basis gives the version and approval time. Without either, metrics are null.
GET computes provisional bonuses only for non-closed seasons in the comparison.
It never generates summary rows, seeds metadata, updates ledger entries or
recalculates approved bonuses.

When [store_snapshot](../season_summaries.py) captures new facts it stores
`analytics_facts` and `accounting_statistics_v1` inside `summary_json`.
The version-detail route strips both keys. The first includes accepted facts,
contribution dates, task terms and block work classification where known.
At closure it also records the subevent organizer IDs in `bonus_organizers`.
Corrections use the original rosters and recipients.

Old approved JSON remains unchanged on read. Without analytical facts, KKR
remains available, tasks and hours are unknown, and credits lack a dated
allocation. Preserving an older approval before a correction cannot prove
its original dates or hours. Only a new approval can record newly observed
facts. Check [snapshot and no-write tests](../tests/test_season_analytics.py).

## Source statistics and coefficients (2026-10-30)

`/statistics` returns the catalog in `items`, with `preliminary` true until closure.
In [statistics_facts](../season_coefficients.py) each group uses the source's
coefficient key. It includes readable tasks and working epics with stored status
`closed`, `accepted` or `not_completed`. An epic qualifies only when at least
one of its own assignments has a status other than `cancelled`. Its children
count independently. Cancelled tickets, service controls, grouping epics and
backlogs do not contribute to ticket counts.

| Field | Current calculation |
| --- | --- |
| `task_count` | Distinct eligible task IDs, including tickets with no current assignees |
| `people_count` | Distinct `assignee_user_id` across stored assignments of these tasks, including retired rows and excluding those with status `cancelled` |
| `tasks_per_person` | `task_count / people_count` |
| `mean_kkr` | Average of nonzero summary subtotals by participant for this source key, including negatives. The denominator is independent of `people_count` |
| `mean_person_hours` | Known hours on accepted assignments divided by distinct tasks with at least one `accepted` or `not_completed` assignment with both hours and evaluation |

An empty denominator yields null. A task whose only completed assessment is
`not_completed` with known hours and evaluation counts in the denominator
and adds no accepted hours. A source containing only merits can have a mean
score with no tasks or assignees.

[Regression tests](../tests/test_season_analytics.py) distinguish cancelling
a whole ticket from excluding an individual assignment. If the sole assignment
of a closed task is excluded, the task still counts once with no contributor
or credited hours. Removing an assignee alone preserves their earned credit.

Closed seasons read `accounting_statistics_v1` from the latest stored version.
Without that key the endpoint returns catalog rows with null metrics. For a
saved table only edit capabilities and coefficient revisions are refreshed.
A later roster change never fills in an older version's missing facts.

`GET /api/seasons/{id}/coefficients` reads season-local source factors.
`PUT` takes `source_kind`, `source_id`, a finite nonnegative `value` and
`expected_revision` (default row revision 1). The initial factor is 1.
Zero is valid. The UI confirms values above 10. The server rejects nonfinite
values and aggregate overflow. Closed corrections require `summary.correct`,
a reason and the exact `expected_summary_version`. The [source mapping](../../docs/product/kkr.md#формула-и-коэффициенты)
applies a factor once to each raw contribution, including bonuses.
See [coefficient and overflow tests](../tests/test_kkr_iteration.py).

## History

`GET /api/kkr/history` reads the most recent non-planned seasons, newest first,
with a default `count` of 4 clamped to 1–24. Search uses current name and group
when available. Course matches the group prefix. The block filter checks a
current role or membership. Each season contributes its own rank, total and
decisions. An absent person has null rank and score for that season.
