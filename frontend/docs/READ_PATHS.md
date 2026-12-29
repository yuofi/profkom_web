# Workspace read paths

[HTTP contract](../../docs/architecture/http.md) · [Server projections](../../backend/docs/READ_PROJECTIONS.md) ·
[Demo and training](MOCKS.md)

## Session boundary

Page modules retain the existing React.lazy/Suspense boundaries with dedicated
entry points for reader and editor routes. Loading one route must not import
every route or its editors. Editor-only result submission,
Markdown and attachment controls stay behind their explicit user actions and local
Suspense boundaries. Keep public/auth-only modules out of the protected entry
graph when a protected page does not use them.

[Startup](../src/main.tsx) can preload route **code** alongside `GET /session`.
[Menu code preloading](../src/components/Workspace/WorkspaceLayout.tsx)
starts after 2.5 seconds in a visible tab. Hiding the tab cancels the pending
timer and idle callback. Returning starts the delay again if the imports
have not started. Explicit navigation continues to preload the selected route.
Workspace **data** waits for [isWorkingSession](../src/utils/session.ts).
This requires an active account, approved registration, no forced password
change and no blocking bot link step. The own profile and independent page
reads can then run in parallel. Profile forms wait for their own record.

[The API client](../src/utils/api/index.ts) uses the same-origin `/api`
and the browser's session cookie. It sends `X-Session-Context` when known and
`X-Profkom-Request: browser` on writes, including POST searches. Signed uploads
use a separate client without session headers. Keep route guards and the API's
per-object `capabilities` together when adding a button or a query.

## Query keys and pages

[Route prefetch](../src/utils/routePrefetch.ts) reuses the query the destination
will mount. It treats fresh prefetch results as current for ten seconds.
Selected reference keys have a two-minute stale time by default. The other
keys default to zero unless the page overrides it. An explicit invalidation
can still refresh them.

A display key such as `IT-2` resolves under `["task-address", address]` to the
stable ID. [Task detail](../src/pages/Workspace/TrackerTaskDetail.tsx) reads
`["tasks", taskId]`. An older response to a display-key lookup must not
replace a newer task revision. A move can change the key while an old link
continues to resolve to that ID.

[page](../src/utils/api/request.ts) validates `{items, next_cursor}`.
Use `allPages` only when the view needs the entire result. It rejects a
repeated cursor or more than 100 distinct continuation tokens. A page
with its own “show more” action can keep the next cursor instead.

Fetch filter-option catalogues when the options are opened or their selected
values are needed. Use the shared task-queue catalogue key, distinct from a queue
detail. Calendar/Gantt reads every required planning page. Avoid fetching an
unused ordinary task page alongside it. A small facet query may run when its filter panel
needs those facets.

Form pickers whose options the server filters read them in one request under one
query key instead of rebuilding them from per-object lists. The merit scopes come from
`GET /merits/contexts` (`["merits", "contexts", seasonId ?? null]`) and the report series a
new event or subevent may continue from `GET /report-series/continuable`
(`["reports", "series", "continuable", parentEventId ?? null]`, reread with `["reports"]`
after every workspace command).

The merit records of a season («Записи» on the merits page) come whole from one
`GET /merits?season_id=…`. The route returns everything the reader may see with
`next_cursor: null`, so the search and the five filters run on the client over every
record, and only the drawing is limited to 20 rows at a time («Показать ещё»). Each
recipient's KKR comes from `GET /assessments` once per merit kind (`source_kind`
`chair_merit`, `head_merit`, `block_volunteer`, `subevent_volunteer`, every page of each)
under `["assessments", "merits", seasonId]`, so the season's task contributions are not
read for it. Only a session with `view_kkr` asks. The server refuses other sessions,
and their list has no KKR column.

A closed task whose reader may see accounting inputs reads its KKR batch
(`GET /tasks/{id}/accounting-batch`, `["accounting-batch", taskId]`) for the line under
«Учёт работы и ККР». The KKR window reads and saves under the same key. It opens with
the values already read (rereading them in the background) and a save updates the line at once.

Directory-card avatars use native lazy loading so off-screen protected images do
not all start together. The shared Avatar leaves its loading behavior unchanged
unless explicitly selected. Primary profile images and editing previews retain
their ordinary behavior. Check both the initial request count and a complete
scroll. Delaying an image must not prevent its eventual display.

## Filters and cancellation

Search backed by the URL updates the input and URL immediately while
coalescing backend reads. Keep sensitive directory queries in the POST body
of [`/contacts/filter`](../src/utils/api/directory.api.ts).
Use `UrlSearchInput` for searches backed by the URL. It preserves the browser's
caret and undo history during edits and follows navigation and filter resets. Forward
TanStack Query's AbortSignal through the API helpers and every pagination request,
so obsolete reads can be cancelled. Do not let a late response replace the current
filter result or turn cancellation into access to stale private data.

Pickers over a large readable set search on the server instead of listing it. The
closed-summary corrections page finds its task (or the task of an assignment) with
one `GET /tasks` page with `season_id`, the settled typed `q`, `limit=20`,
`include_facets=false` and `exclude_kkr_control=true`. It never follows cursors and
says when only part of the matches is shown. For assignments it also matches the
typed words against the person and task title of the season's assessments it already
reads for the labels (rows without `assignment_inputs` or an evaluation are never
offered), after the server's matches and once per assignment. EntityPicker's
`onSearch` mode does not filter those matches again, keeps the chosen option's label
when a later search no longer returns it, and Enter does not choose while the search
is still loading. A page may pass the chosen values' current options
(`selectedOptions`), which win over that kept label. The corrections page rebuilds the
chosen assignment's label from the assessments it reads, so after a correction its chip
names the saved hours and evaluation.

## Forms and layout

The season participant summary mounts at most one decision editor. Closed row
disclosures contain no ActionForm or Formik subscriptions. Switching participant,
closing the editor or changing a participant filter uses the participant panel's
unsaved-change scope to save, explicitly discard, or stay. Sorting preserves the
active participant identity. Successful saves retain the existing summary-version
checks. Opening or filtering the table never writes a decision. Exercise repeated
row visits as well as the initial form count when checking responsiveness.

Do not read layout while a fresh page commits. The season tabs take their first
sizes from ResizeObserver and bring the current tab out of the fade in the next
animation frame, so mounting a season page does not lay it out before its summary
request starts.

## Access changes and refusals

[UserProvider](../src/utils/ctx.tsx) rereads the session on focus and at
60-second intervals. A protected request can also trigger a session check.
No refresh-token exchange or automatic command replay is involved.

| Event | Client response |
| --- | --- |
| New `session_context`, browser session change, protected 401 or 409 `session_changed` | Start a new authentication generation, cancel previous work and clear private state. Confirm the new context before working again |
| Same context, new user or account/registration state | Cancel and remove non-session queries. Remount the workspace under the new identity |
| Same identity, changed `access_revision`, capabilities or role fingerprint | Evict inactive non-session queries and reread active ones. Keep local form input during the reread |
| Protected 403 or 404 | Drop refused query data and reread the session |
| 401 or 403 from `GET /session` | Handle a revoked session and clear private state |
| Network error (status zero) or 5xx | Cached data may survive a transient failure. The default query policy permits one retry |

Two regression cases matter. If a response for the previous sign-in arrives
after an account switch, the interceptor rejects it as cancelled, even when it
is an error that would normally reset the current session. If a closed queue
filter still has a disabled observer, `!query.isActive()` includes it in eviction.
Opening it again cannot show its old options.

After a local command, update or invalidate the [affected keys](../src/utils/api/queryKeys.ts).
[invalidateWorkspace](../src/utils/api/invalidation.ts) covers dependent summaries,
calendars and lists. It can skip an idle query just filled from the command
response. Chair transfer and deputy changes use `clearPrivateCache` to cancel
requests, remove private queries and reread the session. For an ordinary
`revision_conflict`, show the conflict and preserve input for comparison.

Check [session changes](../src/utils/session-provider.test.tsx),
[disabled queries and refusals](../src/utils/scope-access.test.tsx),
[prefetch](../src/utils/route-prefetch.test.tsx) and
[transport contracts](../src/utils/api/tests/client.test.ts).

## Measuring changes

Compare one frozen synthetic database and source manifest, with the same roles,
viewport, navigation mode and readiness condition before and after. Record first
observed requests separately from repeated samples. A loading marker disappearing
and route-specific data appearing are more useful than an arbitrary network-idle
delay. Include the next paint and disclose any server-side instrumentation.

Hard document loads and in-app navigation are different scenarios. Playwright
request routing disables normal HTTP cache, even when requests continue. Repeated
hard loads under that guard are not evidence of warm browser-cache performance.
Label simulated latency, local HTTP, test-server loopback and owner-network
measurements separately. Browser viewport emulation does not measure phone CPU.
