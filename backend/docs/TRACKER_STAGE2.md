# Tracker planning and grouping

This contract covers public planning metadata, explicit checklist items, task relations
and personal favorites. Current public permissions are described in
[TRACKER_WORKFLOW.md](TRACKER_WORKFLOW.md). For user-facing rules see
[planning](../../docs/product/tracker.md#сроки-и-напоминания) and
[task relations](../../docs/product/tracker.md#подзадачи-связи-и-эпики).
Changing the planned start can affect [accounting](TRACKER_WORKFLOW.md#private-accounting-and-revisions).

## Planning

`TaskTracker` has additive fields `task_type` (`task`, `backlog`, `epic`), `priority`
(`low`, `normal`, `high`, `urgent`) and nullable `starts_at`. Existing rows receive
`task` / `normal` / null without invented history, dates or changed task IDs/revisions.
There is no `goals` field or separate goal directory.

Planning uses the shared start date or the Moscow issue day if no start was set,
and the deadline. A backlog holds future checklist items without assignees, planned
dates or KKR. Its type is set at creation. An epic may have its own deadline. Member
status, dates and scores do not automatically change the epic or its accounting.

Whole-day starts and deadlines use 00:00:00 and 23:59:59 Moscow time.
The API retains both the timestamp and its `starts_all_day` or
`deadline_all_day` flag. Supplying `starts_all_day` requires `starts_at`.
For a dated task the planned start cannot follow the deadline. Without a
deadline the public planner checks a changed start against the season end.

Set `TASK_BACKDATING_UNTIL` to an ISO 8601 timestamp with an offset to allow
users with accounting edit rights to enter a past deadline until that time.
The issue day follows the planned start or defaults to the creation day.
For `historical_entry=true`, both `starts_at` and `deadline_at` are required.
[Creation](../database.py) enforces `starts_at <= deadline_at < now` and
rejects a missing start with 422 `invalid_historical_dates`. When a season
is selected, both dates must fall within it. The submitted start becomes
`assigned_at` for [the accounting batch](KKR_ACCOUNTING.md#даты-и-причины).
The creation timestamp stays unchanged. See [date tests](../tests/test_task_dates_and_formula.py).

Creation accepts the planning fields and checklist. The normal versioned task PATCH
accepts planning and checklist fields alongside title/description/parent/attachments.
A mixed update commits atomically with one public revision. Public editors retain
full-checklist editing under the existing seasonal rules. Reader checkmark controls are
described below; the other closed scoped-task freezes remain.
Changes appear in public history. A changed `starts_at` advances the assessment
revision and refreshes the applicable accounting in the same transaction.
Fields such as title, priority and type do not change private input revisions.

`PATCH /api/tasks/{id}/start-date` is a separate author correction. It takes
`expected_revision`, `starts_at`, `starts_all_day` and a reason. The active
author must still read the task. Service controls and backlogs are excluded.
Support tickets require staff access as well. A real correction advances
public and assessment revisions. Changing the start after season closure
leaves approved contributions unchanged.

## Structured checklist

`TaskChecklist` stores stable `item_id`, task ID, text, checked state and position.
PATCH replaces the ordered list. Existing IDs must belong to that task and occur once;
new entries omit `item_id`. Deletion omits an old entry. Limits: 200 items, 1000
characters of trimmed nonempty text per item. Create cannot bind existing IDs.
The diff stores the ordered visible `- [ ]` / `- [x]` text, without internal item IDs.
Existing interactive Markdown checklists stay independent and are not silently imported.

## Relations and membership

POST `/api/tasks/{id}/links` accepts `expected_revision`, `target_task_id` and `kind`:

- `related`: symmetric relation, stored as one canonical pair.
- `blocks` / `blocked_by`: one directed dependency, projected inversely at the other end.
- `epic` / `epic_member`: an ordinary task belongs to an epic; the inverse adds a member
  from the epic page. At most one epic per ordinary task, enforced atomically and by a
  partial unique index.

Existing milestone records become ordinary tasks. Their links become symmetric
`related` links, with one relation per task pair.

The «Добавить связь» dialog (TrackerTaskRelations) shows every kind the task may add as
a radio card with a one-line explanation (owner 2026-11-08, В1): the parent with
`edit_task`, the kinds above with `add_task_links`; `epic` for an ordinary task
and `epic_member` on an epic. While the task already
has an epic, «Входит в эпик» stays dimmed and the dialog says why; the server still
answers 409 `task_epic_conflict`.

Membership is separate from the existing traditional parent link. Existing parent
relations are not rewritten when a task type changes. Source members of epic
relations must have type `task`, targets are epics. A type edit that would
invalidate a stored membership is rejected until that relation is removed. This
check includes hidden relations without exposing their IDs or titles.

Outside closed seasons, anyone with access to both ordinary tasks may add,
change or remove a relation, including epic membership. Links may cross readable queues within
the same season. A support staff member assigned to a `WEBSUPPORT` or
`ACHIEVEMENTS` ticket can add links from it. A plain `related` link can
connect a support ticket to a readable task from
any season, provided the actor is support staff and may edit the target if its season
is closed. The link leaves the tasks' seasons and the readers of both tasks intact.
Managed control and closed-season restrictions remain in force.
The «Создать подзадачу» action uses `create_subtask` when the parent is readable and
its queue accepts new tasks in the parent's season. The form starts with that same
season and parent. [Event closure](TRACKER_WORKFLOW.md#queues-sources-and-access)
removes this capability on both the task page and the list, including child queues.

DELETE `/api/tasks/{id}/links/{link_id}` with a task
revision may be performed by a public editor from either endpoint, provided both are
still readable. Adding/removing a relation advances both public task revisions/history
in one transaction; the supplied expected revision checks the endpoint receiving the
command. Duplicate canonical edges are idempotent. Self-links and dependency cycles
are rejected. Dependencies form a separate graph from parent hierarchy and never
add status permissions or create accounting completion. The workflow contract
defines the five public statuses and the [rights to close and reopen](TRACKER_WORKFLOW.md#public-workflow-and-permissions).

Task DTOs include readable `links` and reverse traditional `children`. References carry
ID/key/title/type/status/planned dates. Unreadable targets are omitted. History stores
relation IDs only internally and resolves keys at read time; revoked/deleted targets
are replaced with a generic unavailable-task label. No private queue IDs, titles or
cached personal values leak through history, relations, children or favorites.
Season corrections check both the parent hierarchy and task links.
The legacy `related` links to archived control epics do not prevent carry-forward.

### Changing a relation

`PATCH /api/tasks/{id}/relations` takes `expected_revision`, `target_task_id`,
`relation` (`link`, `parent` or `child`) and `kind` (new link kind, `parent` or
null for removal). Supply `link_id` exactly for `relation=link`. The server
verifies the existing relation, checks both endpoints and applies removal
and replacement atomically. Removing a parent/child relation requires edit
rights on at least one endpoint. A replacement failure rolls back the
removal, both revisions and activity. A successful replacement can advance
the revisions more than once. Refresh both cards.

For atomic creation with a link, `POST /api/tasks` accepts `initial_link`
with `source_task_id`, the source's `expected_revision` and `kind`.
An invalid link rolls back the new task. See the [planning and relation tests](../tests/test_tracker_stage2.py).

## Favorites and views

POST `/api/tasks/{id}/favorite` accepts `{favorite: boolean}`. This is an idempotent,
personal set operation requiring current read access, without public task revision,
history/update timestamp or private assessment changes. Another person's favorite is
never projected. A stored favorite does not grant access after queue revocation.

GET `/api/tasks` retains existing filters/cursor semantics and adds `task_type`,
`priority`, `favorite`, `date_from`, `date_to`, and sorting by `priority` or `starts`.
Each date bound applies independently. `date_from` requires a deadline at or after
the lower bound. `date_to` requires a planning start strictly before the upper bound.
The upper-bound filter and `sort=starts` both use `starts_at`, falling back to
`created_at`. An earlier deadline takes precedence, including for past work recorded
after its deadline. If both start timestamps are missing, the deadline alone supplies
the planning start. Backlogs have no planning start. Bounds are ISO timestamps with
a time zone. Invalid or non-increasing windows are rejected. Cursor context includes
all filters, sort and user.
Calendar/Gantt consumers exhaust cursor pages for the selected range instead of treating
the first list page as the complete result. Membership access is checked before filtering.

## Persistence and verification

New tables: `task_checklist`, `task_links`, `task_favorites`; nullable/defaulted
planning fields on `task_tracker`, plus whole-day flags. Adding defaults preserves
pre-existing revisions. A separate [milestone conversion](../tracker_stage2.py)
increments the revisions of affected tasks and deduplicates related edges.
The planning upgrade does not fabricate earlier activity. Tests rehearse
two imports of an old-schema database copy, check that original column values
and private rows survive and cover permissions,
version/rollback behavior, inverse links, DAG and grouping constraints, favorites,
revocation masking, date/filter cursors and concurrent epic assignment.

## Versioned classification and reader checkmarks

Every person with access to an ordinary task outside a closed season can
edit type, priority, description, planning and checklist text. Public editing
is checked on the actual task, including personal grants. The separate strict
checkmark actions below remain available after season closure. Mixed PATCHes
validate every field atomically and do not grant private accounting rights.
Changing or removing a parent requires visibility of the old parent as well.

The backlog type is fixed at creation. Existing epic grouping constraints and
`task_type_conflict` remain.
Archived KKR control epics and their links stay hidden.
[KKR controls](KKR_ACCOUNTING.md#контроль-заполнения) read ordinary tasks
and working epics directly, independently of their links.

`toggle_task_checklist` is available to every current reader. The dedicated POST
`/api/tasks/{task_id}/checklist/{item_id}/toggle` accepts only `expected_revision` and a
strict boolean `checked`. It updates one already-existing item, retaining its ID, text
and position. Same-value commands are idempotent without a new history/revision; stale
revisions are rejected even for same-value commands. A missing/foreign item or lost task
access is 404. Full checklist CRUD/text/reordering retain `edit_task_checklist` and the
original description-editor/closed-season rules. Toggling a checkmark leaves
private accounting and private input revisions unchanged.
