# Public tracker and private accounting

See the [product rules](../../docs/product/tracker.md) and
[architecture overview](../../docs/architecture/tracker.md). See also
[planning](TRACKER_STAGE2.md) and [comment attachments](COMMENT_ATTACHMENTS.md).

## Public workflow and permissions

`TaskTracker.status` uses `open`, `in_progress`, `completed`, `closed` and `cancelled`.
`tracker_status.py` normalizes old aliases without rewriting private Assignment
outcomes or historical activity. Everyone with access may move between the first
three states. The current readable author closes, cancels and reopens tasks. If the author is
missing, inactive or no longer has access, the queue owner is the audited fallback.
The original author is still displayed after account restoration. For ordinary
tasks from an earlier participation period, `tracker.current_author` no longer
grants close, start-date correction or access-management privileges. A fresh
invitation gives the usual editor rights. Personal support requests keep their
independent relationship with the submitter.
The service account can also close, cancel and reopen ordinary tasks.
For an ordinary block or subevent queue, `task.close_team` lets the current master,
responsible lead or their deputy move a working status to `closed` if they can
read the queue. A ticket grant alone is insufficient. Support, control work and
closed seasons are excluded. This does not confer cancellation or reopening.
Cancelling or returning from cancellation is blocked in closed seasons. Managed KKR control
tasks cannot be manually changed.
Before season closure, cancellation removes contributions and excludes the
task from readiness checks. Private evaluations survive. Reopening does not
restore the contribution by itself. Closing again recalculates the result.
Public status changes after season approval leave approved scores intact.

Public editors can move ordinary tasks to another readable queue in a non-closed
season. Leaving a private queue also requires access to the source queue.
This check applies to `move_task`, the target list and the write. A grant for
one task still permits editing it. The confirmation explains that the destination
audience will see the existing comments. `GET /api/tasks/{id}/move-targets` lists compatible destinations.
`POST /api/tasks/{id}/move` checks the revision, gives the task a key in the new
queue and keeps its previous key as an alias. Access follows the destination.
The guard in [task_moves.py](../task_moves.py) checks the source season state.
It allows an already closed task in a non-closed season. A transfer within
the current queue leaves the task intact. The destination
determines the [resulting season](../../docs/product/tracker.md#перенос-в-другую-очередь).
Each target has a required boolean `requires_reason`. First placement of
seasonless work needs no reason. Changing an assigned season requires
`season.correct` or the same limited carry-forward permission as a block task
correction. The target must accept new work and allow an individual season
correction. The server checks permissions, dates and links both when listing
targets and on write. Missing or blank `reason` on a season change yields
422 `task_move_reason_required`. The command records the correction with its
actor and reason. A plain season correction without a queue change keeps KKR.

Every actual queue change resets KKR, including transfers between queues of
the same team. The transaction clears the criteria, per-assignment assessments,
private assessment comments and completion overrides, removes their contributions and updates the
affected season summaries. Previously excluded former assignees stay excluded.
The public status and closure date stay intact. The task, assessment and row
versions advance so stale drafts cannot restore old data. Private values stay
in the restricted audit. See [transfer tests](../tests/test_task_move_accounting.py).

`POST /api/tasks/{id}/status` uses the public `expected_revision`.
`POST /api/tasks/{id}/submit-result` requires actual text/link/file content and
records the real submitting actor/time; legacy `submitted` maps to `completed`.
Public status commands reject private assessment/evaluation fields. Changing a
working status never acknowledges or overwrites private accounting.

Block tasks may start without a season (owner, 2026-11-10). Closing a block task
or epic requires either an existing season or a first `season_id` in the same
command. If both are missing, the server returns 409 `task_season_required`
without changing status, dates, revisions, notifications or KKR. First placement
and closure commit together at one public revision. Backlogs and support tickets
can close without a season.

If the task creation form allows choosing a season, it prefers the eligible
current season, then an eligible open season. With neither, a block task can
start without a season. The user can change that selection before saving.
Event and subevent queues use their event's season.

The task capability `assign_season` belongs to current public editors or the person
currently entitled to close the seasonless block task. `PATCH /tasks/{id}` accepts
the first `season_id` with `expected_revision`, advances the public and private-input
revisions and records a public season change. Planned, open and summarizing seasons
can be selected; closed seasons cannot. The task's dates, parent, children and both
directions of task links must remain compatible. Incompatible links must be removed
explicitly; a mixed parent removal/first placement is atomic. There is no automatic
transfer of linked tasks or KKR. Preparing hours and criteria does not create KKR.
Assessment outcomes and contributions require a season.

For a task with a season, the block master and deputies get the task capability
`carry_task_forward` for their own readable, non-terminal work without settled KKR.
Both seasons must be open or summarizing. The target must point to the source
through `previous_season_id`. The client sends `POST /season-corrections` with
`object_kind=block_task`, a reason and the public revision. The write rechecks
access, dates, relations and existing credits. The move preserves status and dates
and records the reason. Links of type `related` to archived control epics do
not block the transfer.
Archived KKR control epics stay hidden even with a legacy grant. The global
`correct_season` permission stays with the chair and chair deputies.

`POST /api/tasks/{id}/take` atomically self-assigns the current reader, removes their
watcher role and sets `in_progress`. A direct status choice never self-assigns.
Repeated satisfied commands are idempotent; stale revisions roll back.

The site calls neither `take` nor `submit-result` (owner 2026-11-08, В6): there are no
«Взять в работу» and «Сдать результат» buttons, support tickets included. A result is
written in a comment; the task's «Результаты работы» section shows only results already
submitted. Both endpoints and the `take_task`/`submit_task_result` capabilities remain
for earlier clients and tests.

Every user with access to ordinary work outside a closed season is a public
editor, including an invited watcher, an assignee or someone approved through
a comment. Queue access and personal access share the same public field checks
in `tracker.can_edit_public`. This includes description, attachments, type,
priority, planning, checklist text and relations to other visible tasks.
`read_task` expresses visibility, with a separate read-only level reserved for
future use. Support and managed tasks keep separate rules. Sharing a task with
outsiders, closing it, changing an assigned season and editing private KKR still
require their own checks. The task capability `edit_assessment_dates` exposes
the server's date correction right for the deadline control, including scoped HR.

The `unfinished` filter includes `open`, `in_progress` and `completed`.
The `overdue` filter, personal home and deadline highlighting count only
`open` and `in_progress` tasks with a deadline in the past.

A closed season is changed only by the chair, the deputies and the HR master
(`CLOSED_SEASON` in `access.POLICY`): public task fields, review, assessment inputs and
dates, merits and summary corrections. The HR deputy and area leads make none of these
changes there, the HR block included. A new assignment row in a closed season (join,
take, assign, reassignment; rule `task.add_assignment`) is added by the same circle;
others get 409 `season_closed` on join/take and 403 on assign/reassign, while a former
assignee who still owns a row may rejoin. Reader controls are not narrowed: in a closed
season working-status changes, result submission, checklist
marks and comments remain subject to their ordinary guards. Closing and
reopening retain the separate author and fallback checks. These actions do
not revise approved scores. Closed independent tasks also
keep the creator/queue-owner exception for public fields.

Markdown checkmarks use the conservative `/description-checklist` command: only
recognized checked flags may change, not arbitrary text or code examples. Structured
checkmarks have a separate strict item toggle. Neither expands description-edit rights.

## Private accounting and revisions

Public task status, roster and public revision remain separate from Assignment
outcome, hours, evaluation, dates, TaskInputs and private revisions. Private edits do
not leak their notes/criteria/values into public history or silently move public status.
Current scope/season roles govern accounting; actual HR deputies share global
KKR/summary/analytics authority, without unrelated report/event-management privileges
and without closed-season changes.

For the current dialog use [the accounting batch contract](KKR_ACCOUNTING.md).
It specifies the task, common input and assignment revision checks, preview,
date overrides, the accounting status of retired roster rows and corrections
after approval. [Source statistics and weekly dynamics](SEASON_ANALYTICS.md)
count different records after cancellation.

### Compatible assignment commands

These routes remain available to earlier clients. [legacy_command](../tracker.py)
separates public workflow from private review. Use the revision appropriate to
the command even when multiple counters initially equal 1.

| Command under `/api` | Revision source |
| --- | --- |
| `POST /tasks/{id}/status`, roster actions, moves and public PATCH | Public task revision |
| `POST /assignments/{id}/start`, `request-help`, `resume`, `submit` | Current assignee's public revision in `TaskTrackerORM.public_revisions_json`. Only the active assignee can use these routes before season closure |
| `POST /assignments/{id}/accept`, `request-revision`, `not-complete`, `cancel` | Private `inputs_revision` from `GET /assignments/{id}/assessment-inputs` as `revision` |
| `PATCH /assignments/{id}/assessment-inputs` and each item in `POST /assessment-inputs/bulk-hours` | Individual input revision, distinct from `workflow_revision` |
| `PATCH /tasks/{id}/assessment-inputs` | Common `assessment_revision` from its GET as `revision`. Supplying `starts_at` additionally requires `expected_public_revision` |

Private review requires `task.review`, read access to the actual task and
`expected_revision`. The [request models](../main.py) reject unrelated fields.

- `accept` takes `evaluation` 1 or 1.5 and optional `review_note`. Hours must
  already be known. A cancelled or unsuccessful private result cannot be
  accepted directly. A missing completion uses the last recorded completion
  by closure or closure itself, with observed submissions as the legacy
  fallback. No time is invented.
- `not-complete` takes `evaluation` 0 or −1 and a reason. `cancel` takes a
  reason and clears the evaluation. Both require an unfinished assignment
  (`assigned`, `in_progress`, `help_required`, `submitted` or `needs_revision`).
  An evaluation PATCH on a cancelled assignment returns 409.
- `request-revision` requires `review_note`. A status other than `submitted`
  or `accepted` also requires a recorded shared or individual submission.

After access checks, `accept`, `not-complete` and the assignment input PATCH
return 409 `task_not_closed` for publicly unclosed work, including reopened
tasks. Corrections in closed seasons are exempt from the closure check on
these compatible routes. `request-revision`, `cancel` and bulk hours have
their own guards. See [closure and permission tests](../tests/test_legacy_review_task_closure.py)
and [shared/public workflow tests](../tests/test_tracker_shared.py).

## Queues, sources and access

Queue removal is logical and revision-protected: the catalogue and new-task choices
omit it, while existing tasks, accounting, direct queue links and owner-managed grant
revocation remain available. Chair/deputies, HR master, scoped masters/responsibles,
the explicit owner and service account may remove a readable ordinary queue; KKR and
support queues are protected. See [QUEUE_DELETION.md](QUEUE_DELETION.md) for migration,
default-queue recreation, retained ACL, pending requests and rollback semantics.

New queues always bind to an accounting source. Block masters and deputies may create
in their block, main-event heads and deputies in their event or its children,
and subevent leads and deputies in their subevent. The chair and deputies
may choose any eligible source or stable chair work `chair`. Ordinary readers cannot create queues. Old
unscoped queues are compatibility data, not a supported new source choice; explicit
rebinding preserves history and never guesses source identity from personal names.

A queue has a unique key `^[A-Z][A-Z0-9]{0,31}$`: an uppercase ASCII letter,
then uppercase ASCII letters or digits (owner 2026-11-08, В9; the create form turns lower
case into capitals, the server does not). `KKR`, `WEBSUPPORT` and `ACHIEVEMENTS` are reserved (409
`control_queue_conflict` / `queue_key_conflict`). Task numbers advance monotonically
within a queue. The browser uses `/tasks/<queue key>`; legacy `/tasks/queues/<id>`
URLs redirect after a successful read. Queue detail and task list/facets accept a
key, a retired key or a stable ID for reads. Writes still use the stable ID.
If an operator changes a queue key, save the old key in `task_queue_key_aliases`
in the same transaction. Retired keys stay reserved and resolve task numbers
in the original queue, including moved tasks. Existing UUID URLs stay valid.
Scope ACL and private-queue
owner/grant checks govern reading. An approved explicit queue grant works without
ordinary team membership, and never grants private accounting/report authority.
Chair/deputies and actual HR master/deputy read ordinary queues globally. The
WEBSUPPORT and ACHIEVEMENTS queues check support staff access separately.

A queue has no season of its own (owner 2026-11-08, В8). A granted queue DTO (item and
catalogue) carries its place: `scope_title` (the team), `season` `{season_id,title,state}`
for event/subevent queues (the event's season) and a `task_creation` hint
`{available,reason}` that repeats the `POST /tasks` rule. An event or subevent queue
accepts new tasks while the main event is open and its season is planned or open.
Season restrictions include `season_summarizing` and `season_closed`.
Chair queues require an open season (`no_open_season`). Legacy unscoped queues
require a planned or open one (`no_season`). A vanished scope gives `team_missing`.
Support queues get `null` and omit `create_task`. Direct `POST /tasks` creation
in either queue is forbidden even to support staff. The feedback handlers
create the tickets. For ordinary queues the UI
uses the hint and `POST /tasks` enforces the rule. The catalogue loads all
places of a page in a fixed number of queries.

[Explicit event closure](../../docs/product/events.md#закрытие-мероприятия-и-сезона)
removes both levels from `create_scopes` and their queues from `/move-targets`
for personal accounts. Their queue DTOs omit `create_task` and return
`task_creation: null`. Creating a queue or task, rebinding a legacy queue,
moving work in either direction and linking a parent in the frozen event
are forbidden (403). Replaying a successful task creation with the same
idempotency key and payload still returns the existing readable task.
The HR master can close unfinished tasks and edit their KKR inputs and dates.
The service account retains its permissions. A closed season also prevents
queue creation in old archives that lack
the explicit event flag. See [tracker regression tests](../tests/test_closed_event_tracker.py).

For a block queue, `POST /tasks` accepts an omitted or null `season_id`. An explicit
season may be planned, open or summarizing. An archived block gives the creation
hint `block_archived` and rejects new tasks and queues, while its existing queues
and tasks retain history and access. A pending/scheduled block removal does not
close its queues early. Event/subevent, chair and historical unscoped queues retain
their earlier season requirements.

The UI (variant В, owner 2026-11-08, item 19) shows the place as the team's chip and a
season pill coloured by `state` (open mint, planned lilac, summarizing peach, closed grey,
linking to the season) beside the queue's title and in the catalogue's «Команда и
сезон» column. When `task_creation.available` is false, a reader with `create_task`
keeps «Создать задачу» in the toolbar as an `aria-disabled` button whose click only
focuses it: a few words beside it (`queueCreationShort`; up to 1320 px wide and on a phone
they take their own line under the toolbar, so the search keeps its width), the full reason
(`queueCreationNotice`) as its description and in a hint on hover, keyboard focus or a tap.

A locked catalogue entry exposes only safe ID/name/key and the viewer's own request
state, not scope/team/season/owner/people/tasks/counts. Requests can be cancelled; the owner
approves/rejects or revokes. Replaying an old approval cannot restore a revoked grant.
Archiving a requester cancels pending requests in the archive transaction.
Startup also cancels old pending requests from archived or purged accounts.
Restoring an account never reopens a cancelled request.
Session `access_revision` includes current role, ownership, privacy and grants.
Ownership recovery is described in [QUEUE_OWNERSHIP](QUEUE_OWNERSHIP.md); GET never
repairs ownership or makes a queue readable as a side effect.

Every ordinary queue reader can create a task, including an unassigned one. Initial
selection of other people and private inputs requires the corresponding capability;
ordinary creation cannot forge hours/criteria or manufacture membership.

## Roster, mentions and comments

`TaskRoster` stores assignee/watcher/left roles independently of private outcomes.
Every reader of an ordinary task in a non-closed season may manage the roles
of other current readers. This includes single-task guests, regardless of the
grant source. The actor need not join the task first. Granting access to a new
person is a separate permission. Closed seasons retain the existing editor
rules. Support tickets require queue access for roster management.

On an existing ordinary task, the task author and queue owner may directly
assign an active outsider. A block master, subevent lead or their deputy may
also do this in their own team's queue while the season is not closed, including
seasonless block tasks. The lead must independently read the queue. Both
`mention-candidates` and the assignment command check this rule. The command
records an approved assignment grant for this task alone. It does not grant queue
membership or let the lead approve mention requests. The exception excludes
support tickets and control epics. Creation uses separate selection rules.

The add command takes `expected_revision`. The watcher picker requests
`mention-candidates?readers_only=true`. In a private queue, including either support queue, a queue
reader can invite an active user to one task. The explicit watcher grant opens the
task and its shared discussion. It leaves the queue, other tasks, accounting and
internal support data protected. Removing an invited watcher or stopping watching
revokes this grant. A watcher relying solely on this invitation cannot invite others.
Outside this exception, the added watcher must already be a task reader. Current
assignees and watchers keep their roles.
During creation a user with `assign_task_others` can select an active
external assignee. Creation grants that person access to the new task alone
when needed. For another watcher, the candidate must have `can_watch`, with
team membership or leadership and queue access. The creator may select
themselves without permission to assign others. The form removes selected
assignees from watcher choices. See [creation checks](../database.py) and
[participant commands](../task_roster.py).

For optional announcements at creation see [task chat](TASK_CHAT_ANNOUNCEMENTS.md).
Delivery has its own revision and is independent of deadline reminders.

The server schedules ordinary open and in-progress tasks with a deadline at
12:00 Europe/Moscow two calendar days before that date. Manual commands and
configurable schedules have been retired. On startup and deadline or status
changes the worker reconciles the indexed schedules without backfilling past
times. It checks the current readable assignees again at dispatch and uses
one event key per task and deadline date. The notification and tracker outbox
commit together with the schedule update.

Removing an assignee converts them to a watcher and preserves accounting. Current
assignees can do this for themselves (`remove_self_task_assignee`). A watcher
may unwatch themselves. Rejoin reuses the person's accounting row rather than adding
duplicate credit. Mutations use task revisions and publish only safe roster diffs.

Any commentator may explicitly summon an active approved user. Existing readers are
notified directly. An outsider requires author OR queue-owner approval before the
notification and a revocable single-task grant. Both support queues restrict
mentions to existing ticket readers. A support ticket is shared only by
support staff: its author, unless staff, gets no `manage_task_access`, and approve,
reject and revoke answer 403, while the author keeps the reader's join/take/submit
actions. The grant opens public task content,
comments, files and ordinary actions, not the queue, hidden relations, KKR or reports.
All singular, batch and file reads recheck revocation.

Comment responses include safe `mentioned_users` for canonical relative profile
links. Archived/unavailable people render inert placeholders. Writing a link itself
never notifies anyone. The editor tracks intent only for targets explicitly inserted
in the current draft; deleting/untagging their token removes that pending intent.
Old links in an edited comment never become implicit notification recipients.

One pending request per task and target records the comments that explicitly
summoned the person through `mentioned_user_ids`. Editing the surrounding text
preserves an existing call without notifying twice. Removing its profile token
or deleting its comment withdraws that source. An ordinary profile link in a
different comment cannot take its place. If identical links become ambiguous,
select the person again to keep a call. Older requests retain only their known
`comment_id`. Earlier duplicate calls cannot be inferred safely from Markdown.
When the primary source disappears, the request points to the next surviving
explicit call or becomes `cancelled`. Both changes advance the request revision.
Approved access survives edits and deletions until explicitly revoked.

The composer has one Markdown frame with source/preview and a footer people picker
and paperclip. Comments have their own attachment bindings and `purpose=comment`
upload context. See [COMMENT_ATTACHMENTS](COMMENT_ATTACHMENTS.md) for preserve/remove
semantics, foreign-file refusal, private drafts and history metadata. Files do not
become instruction attachments. Failed saves retain the draft; upload blocks submit.
Current comments and the task attachment tab share the same comments query.

`PATCH /comments/{id}` requires the comment's own `expected_revision`.
A conflict returns 409 `revision_conflict` before binding files, writing history
or processing mentions. The editor keeps the draft and files during a refresh.
The reader can compare both versions, retain the draft against the fresh
revision or replace the draft with the saved comment. Each accepted edit and
each effective checklist mark increments `Comment.revision`, independently of
the task's public revision. Replaying a satisfied mark does not increment it.

Whoever may comment (every current reader, including in closed seasons)
may also tick a comment's checklist and delete a comment
(owner 2026-11-08, V4/V5; `task_comments.py`). `POST /comments/{id}/checklist` takes
`expected_body`, a UTF-16 `offset` and a strict `checked`: another current body is 409
`comment_changed` unless it is exactly this mark (a lost-answer repeat), a non-marker is
403 `checklist_only`. The comment is not marked edited and gets no version snapshot; the
activity `comment_checklist_toggled` («Отмечен пункт «…» в комментарии», the item as
plain text: link text without its target, no emphasis or code marks, up to 80
characters) carries the `comment` before/after. `DELETE /comments/{id}` (204,
repeatable) soft-deletes with `deleted_at`/`deleted_by_user_id`: no placeholder, the
comment leaves the list and the attachment tab, its files leave the task unless a live
comment still binds them, and its pending calls are withdrawn as described above.
Earlier entries keep their visibility and `comment_deleted` («Комментарий удалён»)
names who deleted it, with
the last text as `before`. Editing, marking or re-creating (GL-07 key) a deleted comment
is 404 `comment_deleted`. Notifications already sent still open the task. The UI puts
«Редактировать» (a pencil) and «Удалить» (a trash can, in the danger colour) in the comment's
«⋯» menu. Deletion asks once more in the comment's own header (owner 2026-11-08, В5):
«Удалить комментарий? Удалить / Отмена» stands in place of «⋯» and the comment fades until
answered; Escape or «Отмена» return to «⋯», and after the deletion the focus moves to the
neighbouring comment.

## Files, hierarchy and history

Instruction attachment drafts use task-owned contexts and public-editor rights.
Creation binds completed uploader-owned drafts atomically; foreign, wrong-purpose,
already-bound and incomplete files fail with full rollback. Shared result files use
current task-read rights. Every complete/read/download rechecks the appropriate ACL.
Completed files use verified sealed bytes; storage URLs are not returned to users.

Only `owner_kind=task` accepts `.html` for attachments (including drafts),
comments and shared results. The 20 MiB limit and full UTF-8 text validation apply.
The upload intent accepts `text/html`, `text/plain`, an empty MIME or
`application/octet-stream` and signs the PUT as `text/plain`. The original bytes
and filename are preserved. The content endpoint serves even older task HTML
files as `text/plain` with `Content-Disposition: attachment`, `nosniff` and
`Content-Security-Policy: sandbox`. The feedback form still accepts screenshots only.

Parents may come from any readable queue in the same season. Self-links/cycles and
season corrections that split a linked hierarchy are rejected. An unreadable parent
is masked in both current DTOs and diffs; an unrelated edit preserves its stored link.
The page shows queue NAME > parent > current key, or queue NAME > current key.

Activity exposes observed public before/after values and the actual actor. New
comment changes include attachment diffs with safe names; old events without
snapshots do not invent values. Private notes/inputs/KKR and raw audit stay excluded.
Safe current UserRefs preserve anonymization. Hiding historical text retains a
tombstone and never restores removed attachment bytes or rewrites numeric accounting.

## Persistence and verification

The [completion migration](KKR_ACCOUNTING.md#даты-и-причины) adds a nullable
`assignments.completion_overridden` marker. The [planning migration](TRACKER_STAGE2.md#persistence-and-verification)
and [ownership recovery](QUEUE_OWNERSHIP.md) have separate startup paths.
Repeat imports preserve stable task IDs and recorded activity. Task GETs do
not seed accounting controls or repair ownership.

Focused tests include `test_tracker_reader_policy.py`, `test_tracker_iteration.py`,
`test_tracker_control_guards.py`, `test_comment_mentions.py`,
`test_comment_attachments.py`, `test_comment_commands.py`, `test_tracker_queues.py`, `test_kkr_iteration.py`,
file/history/migration regressions. Fixtures
and services are synthetic; current test names and precise commands are listed in
[TESTING](../TESTING.md).
