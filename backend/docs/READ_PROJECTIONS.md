# Read projections and request-scoped memoization

[Workspace](../../docs/product/workspace.md) · [Accounts](../../docs/product/accounts.md) ·
[Browser queries](../../frontend/docs/READ_PATHS.md)

## Compact API responses

Paths below are relative to `/api`. Apply object visibility before counting,
choosing a page or building a link. A shortcut or a candidate ID never
authorizes a later read or write.

| Request | Selection and response |
| --- | --- |
| `GET /assignments/unresolved` | Requires `queue.view`. Optional `season_id`, `scope_kind`, `scope_id`, `orphaned_only`, `cursor`, `limit` (1–100). The page key is `(deadline_at or "", assignment_id)`. Only page rows become DTOs with task status and scope labels. `include_total=true` adds the authorized count before the cursor |
| `GET /blocks/catalog` | Active blocks in catalogue order with `block_id`, `name`, `is_hr`, `avatar_url`, `master` (user wrapper or null) inside `items`. No roster, guides or seasons. `next_cursor=null` |
| `GET /block-requests` | Optional `block_id`, repeated `state` and `mine=true`. With `limit` (1–100) or `cursor`, use keyset pages by `(created_at, request_id)`, `order=desc` for newest first. Without either pagination parameter, return the whole filtered list in its original order. Home counts actionable requests including the 72-hour substitution rule |
| `GET /tasks?include_facets=false` | Omit `scopes` and `assignees`. `GET /tasks/facets` accepts the same selection by `queue_id`, `season_id`, `scope_kind`, `scope_id` and returns these two arrays |
| `GET /tasks?exclude_kkr_control=true` | Exclude managed KKR control tasks. Keep the same value between cursor pages. The closed-summary correction picker combines it with `season_id`, `q`, `limit=20`, `include_facets=false` |
| `GET /task-queues/create-access` | `can_create_task` checks for a readable, undeleted queue outside KKR and the support channels. Creation still validates the selected team, season and event state |
| `GET /merits/contexts` | Optional `season_id`. `blocks` have ID, name and avatar. `events` have ID, season and title. `subevents` have ID, parent event ID and title. Each lists only merit capabilities for that scope |
| `GET /assessments` and `GET /seasons/{id}/readiness` | `include_task_ids=true` adds `task_id` to assignment inputs and assignment blockers. An inaccessible task yields `null`. Masked queue blockers stay masked |
| `GET /events`, `/events/{id}`, `/events/{id}/subevents`, `/subevents/{id}`, `/blocks/{id}` | `include_deputies=true` expands each leader’s `deputies` in `deputy_user_ids` order, following the same anonymization as other user references. A block without a master is unchanged |

[Report series](../report_access.py) use
`GET /report-series/continuable[?parent_event_id=…]`. The result has
`items` and `next_cursor=null`. Without a parent, select readable event series.
With a parent, select the available child series of its series. An unknown
parent returns 404. Each row has `latest` with title, season ID and season
title, or `null`. The first readable instance of the highest season sequence
wins a tie. Children hidden by `subevent.view` do not name a latest instance
or mark a series as taken in this response. The [event write](EVENTS.md)
separately enforces uniqueness inside the event.

### Contacts and personal participation

[Directory selection](../directory.py) excludes service, banned and inactive
accounts and requires Profkom membership. Use the [minimal candidate list](PROFILE_FEATURES.md#directory-and-export) for administrative selection.
`GET /contacts` returns `ContactSummary` rows with `user_id`,
`surname`, `name`, `patronymic`, `group_number`, `blocks`, `in_profcom`
and `photo_url`. It omits contact channels, residence, study details,
participation periods, gender and the KKR name. Requesting
`GET /contacts?user_id=…&in_profcom=true` returns a single full
`ContactInfoOut` in an array or `[]` when unavailable. The gender field is
absent from other people’s profiles. A compact list does not prevent a
directory reader from opening individual profiles.

- Prefer `POST /contacts/filter` for searches. The body accepts optional
  `q` (up to 320 characters), `group_number`, `blocks`, `in_profcom`,
  `budget` and `gender` (`female`, `male`, `unspecified`). It returns the
  same summaries. Search matches names, group, email, phone, Telegram and VK,
  including words in any order, case folding, е/ё and formatted phone numbers.
  Filters can reveal matching accounts even when the response omits the
  field. Validation errors omit the submitted input. The older GET still
  accepts `q`. Do not put new search strings in URLs, cache keys or storage.
- [`POST /contacts/export`](../contact_export.py) accepts 1–5000 unique
  `user_ids`, unique `fields` drawn from `name`, `group_number`, `blocks`,
  `email`, `tg`, `vk`, and `format`. Order follows the input. `copy`
  requires one field and returns `values` without empty strings. `xlsx`
  returns a workbook. Handles use `@`, numeric VK IDs become `@id…`.
  Each row must still be visible and in Profkom. Otherwise the entire
  request fails with 409 `contact_selection_changed`.
- Only personal [`GET /participation`](../workspace.py) can include
  `shortcuts`. Each entry has `kind`, `team_id` (block or event), and
  for a subevent also `subevent_id` and `title`. The `queues` list
  contains accessible ordinary queues. `kkr` and `tasks` indicate the
  scope KKR and event task links. Events in closed seasons are excluded.
- [`GET /profile/me/features-flags`](../profile_features.py) returns
  `has_award_scopes` and `can_create_personal_template`. Use
  `GET /profile/me/features-context` for the actual available scopes.

## Task lists, calendars and notifications

Lists and dashboards select lightweight public task facts before building detailed
task DTOs. `task_reads.TaskIndex` batches tracker metadata, current roster/assignment
identities, favorites and scope data. It does not hydrate submissions, checklists,
link trees or assessment inputs to decide which tasks belong on a page.

Visibility remains in `task_queues.readable_tasks`: feedback ownership is the same
reporter exception as `task_read`; existing queues use the central `can_read` policy,
including the support-staff gate for **both** website feedback and achievement
ideas before global queue access. The scope fallback is
only for legacy tasks without a queue. Bulk materialization changes neither policy
nor grants. Missing legacy metadata may be repaired only after the original task
ACL admits the reader; a hidden orphan must never be rebound to a public queue.

`tracker.task_page` computes the same authorized facets, filters, total and keyset
cursor over the lightweight selection. Only returned rows use the original detailed
converter, with a fresh current task-read check. The index is not a response cache.
Before conversion, `TaskIndex.prepare` batches the selected page's descriptions,
assignments, roster, submissions, file identities and planning relations. It does
not prepare those details for off-page tasks. The original converters still own
every field, ordering rule, redaction and capability.
Facet semantics intentionally require reading the lightweight candidate set; SQL
pagination is not claimed. Date filtering preserves timestamp parsing and the
existing planning overlap rules instead of comparing mixed-offset strings in SQL.

`workspace.calendar` projects deadline entries directly. `workspace.home` selects
personal work once, reuses it for today's calendar and converts at most five
upcoming and five overdue cards. Both panels consider only `open` and
`in_progress` before applying the card limit. A past deadline is overdue.
A completed task stays in the calendar and unfinished list until closure,
and immediately leaves both deadline panels. Management rights never expand the actor's
personal assignee/watcher selection. Counts include the full authorized personal
selection, even when only five cards are shown. Merit links require their original
central actions and no longer need complete member/leader DTOs.

Personal participation uses the ORM event hierarchy and the actor's central
relations directly, without constructing complete leadership cards. An explicit
HR assignment adds `block_hr` to the same personal block row even without membership.
Public profiles omit this role and skip blocks with no remaining public roles.

Notifications batch only the task targets actually selected by their dispatch precedence;
report/meeting/PGAS branches never fall through to task access. Unread flags,
ordering, unavailable-target redaction and the support reporter exception remain
unchanged. For example, a member first reads a task notification with a target.
When the queue becomes private and that person loses access within the same
read scope, another read returns no target. A fresh request reports
`access_revoked`. [The regression test](../tests/test_workspace_read_batches.py)
checks both steps.

Queue catalogue items omit editor-only `assignable_users`; the detailed queue GET
retains the exact authorized candidate list. Editors request that queue explicitly
and must not interpret an empty or denied candidate response as permission to use
the whole contact directory.

## Read scope

`read_context` exists only inside an outer `Database.atomic(write=False)` or
`async_atomic(write=False)`. Session.info holds the scope and a ContextVar lets
existing pure policy/database helpers reuse detached values. Mutable DTOs and
collections are copied; immutable sets/scalars can be reused. Already-loaded ORM
instances are held only until this unit of work exits.

Relation reuse stores immutable `(model, primary-key)` tuples in that same scope,
returns fresh containers and resolves rows through the owning Session. It never
stores shared mutable response DTOs. Task/queue ACL booleans include the input
scope and queue policy fields in their keys, preserving in-memory legacy fallbacks.
Scalar scoped-role/block-identity facts and absent PK reads are reused only within
this clean read unit. Compatibility repairs still disable all of these hints.
Batch preparation must retain the original ordering, including SQLite's legacy
query behavior for multi-row rosters and joint submissions; those cases can keep
their original task-local queries instead of imposing a new ordering rule.

There is no process-wide permissions cache or TTL in `read_context`. Ordinary direct database calls and write
units are uncached. Dirty/new/deleted ORM state, flush, any unclassified/Core/raw
SQL command, transaction boundary or nested write permanently disables the scope.
Lazy compatibility repairs therefore disable caching too. Core/driver commands
expire unchanged loaded ORM attributes after execution; primary keys, pending edits
and the ORM's own flush state are preserved. Rollback never resurrects memoized
permissions. A copied async context cannot use a scope after its owner has closed.

### Request-scoped facts

`read_context.snapshot` returns one immutable whole-table fact map for a clean read
unit and `None` everywhere else; callers then run their original per-object query.
`access` evaluates the same rules over role assignments, legacy blocks, block
metadata (name↔id), subevents/organizers, subevent HR owners and leadership, so
`relations`/`scope_relations`, `block_name`, `membership.legacy_name`/`block_id_for`
and `profile_features` need a constant number of statements per request. A
missing block metadata row still takes the original read-repair path, which
disables the scope. `database._role_rows` keeps SQLite's rowid order for leaders and
deputies. Scalar facts are read by `database.scalar_rows` as one JSON aggregate row:
the SQLite driver hands the GIL over on every fetched row, so whole-table row
fetches made parallel requests (for example the merits page's per-event subevent
reads) several times slower even when one request alone was not. After twelve
distinct people in one request, `_prime_people` loads users with contacts and
profile metadata in one row per person, plus avatar file rows (absent rows
included), for the unchanged `_user_to_ref_dc`/`avatar_url`/`contact_data`
converters; smaller detail requests keep their individual reads. Measure parallel
bursts as well as single requests when changing these thresholds. Task ACL batches
reuse the TaskIndex rows, prefill refused control grants and the reader's queue
memberships; `readable_tasks_many` records decisions for several readers (assignee
and actor) of one selection. `report_access.historical_reader` compares series
first, checks leadership against the actor's role snapshot (no statement per
series instance) and memoizes per request. Every value lives only in its unit of
work: a dirty object, flush, command or transaction boundary discards it.

Never cache a live ORM object with detached-value helpers. Never bypass support,
private queue, current membership/leadership, KKR or access_revision checks to
reduce query counts. Refusal and immediate permission revocation remain part of
the contract.

## Write units

Write units stay uncached: permissions and relations are evaluated as before. The
unit only holds strong references to the rows it loaded or flushed until it ends
(`read_context.hold_identities`), so repeated `session.get` calls of one command
use the identity map instead of reloading weakly referenced rows.

Before a unit of work opens, [the authentication precheck](../auth.py)
rejects missing credentials on protected routes, malformed credentials
and cross-origin writes. An opaque browser cookie still requires server-side
session validation. A successfully parsed cookie alone cannot prove a
session is active. The working-access guard resolves the account on a worker
thread and sets `actor_id` in the request context. Legacy Bearer validation
belongs to the explicitly enabled local compatibility mode.
Register, change-password and temporary-password (`auth.OWN_TRANSACTION`) hash
the password outside the shared write lock and repeat their checks in a short
`db.atomic()` afterwards. A write unit that waited for or held the write lock for
more than `database.WRITE_LOCK_LOG_MS` (200 ms) logs both durations on the
`profkom.write_lock` logger. An idle support-worker or material-retention tick
reads in a read unit and opens no write transaction.

`read_context.Calculation` keeps values for one calculation while its session is
clean and its generation is unchanged; any change, flush or Core/driver command
drops them. `pending_ok=True` (comment fan-out) also tolerates pending new rows
while their count is unchanged, never modified or deleted rows. On top of it:

- `tracker.TaskFacts` materializes one task's rights for one command response, so a
  PATCH or assignment command builds its DTO once.
- `task_queues.ReaderFacts` computes a reader's account state, [support queue IDs](../support.py),
  staff gate, global-reader flag and global relations once per `readable_tasks`
  call. The facts reach `can_read` through a context variable; module-level
  `can_read(session, queue, uid)` stays the decision seam. `readers_of` decides
  every candidate reader of one task (comment fan-out) with one shared
  calculation and falls back to `task_read` at any change.

Notification fan-out scans `access.holders(actions, kind, scope_id)`: a superset of
the users any rule of those actions can relate (leadership, HR masters, block
masters and role holders, event/subevent parent and child roles, organizers, HR
owners, report series and parent series instances, frozen report editors). The
existing ACL still decides each candidate, in users-table order; a relation the
superset cannot enumerate (block members, "leads some queue") returns `None` and
the original full scan runs.

[KKR controls](KKR_ACCOUNTING.md#контроль-заполнения) and reminders share a
read projection of tasks and epics with work of their own. Reminders intersect
the sender's readable work with each recipient's access. Archived control epics
stay hidden. `kkr_control_hooks` only invalidates season caches.

## Season summaries

A calculation-local materialization batches participant/contact/avatar/archive,
membership/leadership, contribution and evaluation facts for a season. A fresh
materialization is built for each calculation, including commands; it is not a
write-unit permission cache and is never shared across requests or subsequent
mutations. The avatar batch uses the same public avatar policy as individual
directory reads.

The coefficient catalog decides its reader's edit capability once per listing.
A closed summary's correction reads the season's contributions once (grouped per
participant in the per-participant order) and the evaluated-task counts in one
grouped query; rows, ranks and the version step are unchanged. Season-close
blockers read assignees, the actor's task readability (`readable_tasks`) and final
reports in batches with unchanged blockers and private-queue masking.

Summary source masking passes the complete lightweight task selection to the
central batch task ACL once. Support, private queues, managed controls, individual
grants and current permission loss retain their ordinary policy. Wire conversion
resolves current stable block metadata in a batch without read-repair. Approved
snapshot amounts and ranks remain frozen; refreshing live avatar presentation
does not recalculate historical numbers.

## Verification

[Unresolved assignments](../tests/test_unresolved_pages.py),
[blocks and applications](../tests/test_block_projections.py),
[task lists](../tests/test_task_list_projections.py),
[merit contexts](../tests/test_merit_contexts.py),
[report series](../tests/test_report_series_continuable.py),
[contact filters](../tests/test_contacts.py),
[selection export](../tests/test_contact_export.py),
[profile projection](../tests/test_profile_projections.py) and
[participant and notification batches](../tests/test_workspace_read_batches.py)
exercise the compact paths with synthetic accounts.

`tests/test_task_read_projections.py` checks detail parity, full authorized facets,
keyset pages, deadline windows, no off-page hydration, the ten-card home bound,
purged participant masking, unchanged private accounting and hidden legacy repair.
`tests/test_request_read_context.py` checks request isolation, mutable-result safety,
same-request revoke/dirty state/Core and driver writes, rollback, copied contexts,
lazy repair and SQL count reduction. Queue batch ACL parity includes private grants,
support ownership/staff restrictions, unavailable users and pending metadata.
Write-path parity: `tests/test_write_identities.py`, `test_command_responses.py`,
`test_reader_facts.py` (batch vs per-task policy, comment fan-out),
`test_notification_holders.py` (holders contain every full-scan reader over several
unclosed seasons), `test_reconcile_scope.py` (scoped vs full queue and KKR
reconciliation), `test_readiness_batch.py` and `test_summary_recompute_batch.py`.

Performance comparisons must reuse one synthetic database snapshot, actor, request
and source manifests. Measure uninstrumented wall time separately from SQL/profile
passes; request-local instrumentation must exclude lifespan/background cleanup.
Local TestClient improvements are not deployed/WAN/browser measurements.
