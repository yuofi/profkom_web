# Backend verification

## Local setup and test selection

Run Python commands from `backend/` with the Python 3.12 environment
[created at setup](../README.md#локальный-запуск) activated. Run npm commands
from `frontend/` with Node 24 and the lockfile dependencies. Use disposable
SQLite files, synthetic users and local service doubles. Do not copy real
provider credentials into the test environment.

From the project root use the [shared CLI](../tools/README.md) for isolated
checks. Its browser group builds and previews a fresh private bundle.
The manual workflows below remain available independently.

```sh
python -m pytest tests -q -rs
python -m pytest tests/test_api_contract.py tests/test_browser_sessions.py -q
```

[Default collection](pytest.ini) targets `tests/`. [Conftest](tests/conftest.py)
sets a new SQLite path before importing the app and checks that the database
uses it. The suite sets WAL explicitly. [Journal and backup tests](tests/test_sqlite_wal.py)
also exercise the default DELETE mode and execute the backup snippet extracted
from [DEPLOY.md](../DEPLOY.md#снимок-sqlite). Keep this command testable when
editing the runbook. Migration tests use separate synthetic old databases.
VK and S3 are mocked.

For `tests/test_nginx_delivery.py`, use an nginx binary supporting
`add_header_inherit` and set `NGINX_BIN` to its absolute path. CI installs
the glibc binary from the official `nginx:1.31.8` image in the runner's
temporary directory. Without a binary on PATH or in
`NGINX_BIN` the local delivery tests are skipped. The [nginx fixture](tests/test_nginx_delivery.py)
adapts the repository configuration for loopback and local storage. It does not
verify the live site's certificates or mounted includes. The [workflow](../.github/workflows/main-ckeck.yml)
targets pull requests to both `dev` and `main`. A separate job runs the docs
and tooling checks, HTTP integration tests and browser suite against disposable
local APIs. The browser job uses Chrome on the Ubuntu runner. Record actual runs
and report skips and missing dependencies.

| Change | Addressed by |
| --- | --- |
| Account archive, restore, former profiles and three-year cleanup | [Profile and attachments](tests/test_former_profiles.py), [legacy cards](tests/test_former_contact_migration.py), [retention](tests/test_retention_release_criteria.py), [PGAS documents](tests/test_pgas_pilot.py) |
| Routes, error envelopes and role permissions | [API inventory](tests/test_api_contract.py), [error contract](tests/test_error_contract.py), [access matrix](tests/test_access_matrix.py) |
| Browser login, origin, session context, revocation and VK identity | [Browser sessions](tests/test_browser_sessions.py), [VK authentication](tests/test_auth_vk.py), [service account](tests/test_service_account.py) |
| Queue and task access, public workflow, revisions and relations | [Queues and moves](tests/test_tracker_queues.py), [subtasks and links](tests/test_tracker_stage2.py), [task access and editing](tests/test_tracker_reader_policy.py), [scope and status transitions](tests/test_tracker_iteration.py) |
| Calendar-day KKR, date corrections and formula changes | [Completion and reclosure](tests/test_task_completion.py), [dates and formula](tests/test_task_dates_and_formula.py), [criteria](tests/test_kkr_criteria.py), [accounting and migration](tests/test_kkr_iteration.py) |
| HereBot transport and registration linking | [Service API](tests/test_bot_api.py), [bot link](tests/test_bot_link.py) |
| HereBot notifications, broadcasts and console | [Notifications](tests/test_bot_notify.py), [broadcasts](tests/test_bot_broadcasts.py), [console](tests/test_bot_console.py). These cover batching, SQL query budgets, retries, expiry and idempotency. See the [service contract](docs/BOT_API.md). |

Update the literal route inventory and its public, user/session or service
security classification when a route changes. Keep the OpenAPI and role
expectations aligned with the actual responses. Add regression coverage for
affected stale revisions, simultaneous writes and access revocation.

### Additional modes

Run from the repository root. Compare the tests that actually ran in each
configuration. A skip in one configuration may be covered by another run.

```sh
python3 tools/profkom.py check backend --only tests/test_achievement_pilot.py
python3 tools/profkom.py check backend --achievements --only tests/test_achievement_pilot.py
python3 tools/profkom.py check browser --winter --only e2e/winter-effects.spec.ts
```

The pilot's enabled tests and its disabled-state test are mutually exclusive.
Run both for collection changes. For winter changes also check the standard
build. The [CLI options](../tools/README.md#дополнительные-режимы) select these
features explicitly. The optional [HereBot worker checks](tests/test_task_chat_end_to_end.py)
need a trusted local checkout and interpreter. Missing prerequisites leave
that cross-service flow unverified even if the remaining backend suite passes.

### What API checks establish

[Route inventory](tests/test_api_contract.py) compares literal methods and
paths with OpenAPI and checks declared authentication and error shapes.
Some handlers expose a generic JSON schema. For changes to response fields,
exercise a real fixture through the handler and the [frontend client](../frontend/src/utils/api/).
A documented route alone cannot establish the payload, visibility or write rights.
[Wire checks](../frontend/src/test/wireContract.ts) also detect unexpected nested
response fields. Update the precise client type and its assertions together.

[Role matrix](tests/test_access_matrix.py) checks the selected `ops()` against
`EXPECTED` across 16 roles. Its completeness assertion compares those two
sets inside the matrix. It does not enumerate every route or object state.
Some writes deliberately send a stale revision to demonstrate that a caller
reached the conflict check without mutating a shared fixture. Also test a
successful write, refusal for another actor or object, and an actual revocation
where applicable. See [task visibility](tests/test_tracker_reader_policy.py),
[queue ownership](tests/test_queue_ownership.py), [moves](tests/test_task_move_accounting.py)
and [closed seasons](tests/test_closed_season_editors.py). An optional
`ACCESS_MATRIX_DUMP` path records the observed matrix locally.

`tests/test_repo_hygiene.py` fails when the repository tracks a CSV, an SQLite database or an SQL file outside the allowed list (`scripts/repo_hygiene.py`). The same rule runs before each commit once the hook is enabled in a clone: `git config core.hooksPath .githooks`.

The v13 files cover registration limits/history, exact 72-hour substitution, membership/participation boundaries, tracker privacy and dates, immutable summaries and atomic corrections, historical reports/files, workspace/notifications/XLSX, materials/draft-file ACL, directory/avatars, archive/cleanup/retry queues, old-schema migration and competing commands. Migrations are rehearsed on synthetic old tables and applied twice; original guide text, IDs, PGAS and user counts are checked.

`test_guide_embeds_materials.py` covers the opt-in rich guide format: additive old-schema
startup twice, draft/publication separation, compile outside the writer lock, post-compile
session/revision/ACL rechecks, read-only preview and GET, private image bytes and revocation.
`test_guide_embeds_compiler.py` checks the HTML5/Markdown corpus, finite tree/URL policy,
resource limits and the isolated compiler. [Journal compiler](tests/test_journal_compiler.py)
and [Journal materials](tests/test_journal_materials.py) cover structured documents,
worker reuse and restarts, validation and publication. See [Guide embeds](docs/GUIDE_EMBEDS.md).

## Readability checks

Review the files you are changing. The target line width is 100 characters.
Format checks report differences without rewriting files. A nonzero format
result on an untouched file can reflect existing formatting. Keep mechanical
changes separate from changes to behavior.

From `frontend/`, install dependencies with `npm ci` in a fresh checkout.
Pass one or more paths to the local tools.

```sh
npm run format:check -- src/pages/Workspace/TrackerList.tsx src/pages/Workspace/TrackerList.module.css
npm run lint:readability -- src/pages/Workspace/TrackerList.tsx
```

The review profile keeps the project ESLint rules and adds two warnings for
application TS and TSX. The regular `npm run lint` and CI stay unchanged.
For layout tests, use [readCss](../frontend/src/test/cssRules.ts) to inspect
selectors and declarations within their media or container query. Check
rendered dimensions and overlaps in a browser when changing styles.

From `backend/`, install Ruff in the development environment separately
from the application dependencies.

```sh
python -m pip install -r requirements-dev.txt
ruff format --check task_roster.py tracker.py
ruff check --exit-zero task_roster.py tracker.py
```

The last command is advisory. Omit `--exit-zero` to fail on findings.
Ruff enables preview for the explicitly selected lint rules only because
the nesting check (PLR1702) is experimental. The formatter uses stable rules.

Review complexity above 15 (C901 or `complexity`) and nesting deeper than
four control blocks (PLR1702 or `max-depth`). Check new and worsening cases
first. Consecutive guards can increase complexity while keeping nesting low.
ESLint also counts expressions such as optional chaining. Compare a function
with its prior version using the same tool. Preserve branch order, access
checks and error responses when simplifying it.

## Frontend unit tests and build

Run from `frontend/` with Node 24 and dependencies installed through `npm ci`.

```sh
npm run lint
npm run build
npm test -- --run
```

## HTTP integration

The integration suite changes fixture data, including closing seasons.
Start [the disposable API](tests/live_api.py) on a free loopback port from
`backend/`. It creates a new temporary database and prints its origin and nonce.
Use only these temporary values for this run.

```sh
python tests/live_api.py --integration-suite --port 18080
```

With `--integration-suite` cursor lists answer in pages of 3 (`api_contract.PAGE_SIZE`), so the suite walks them page by page.

Run the next command in a second terminal from `frontend/`. Replace the two
assignments with the line printed by the disposable API. The
[integration config](../frontend/vitest.integration.config.ts)
requires both values and a loopback host. The [setup](../frontend/src/test/integrationGlobalSetup.ts)
checks the API's matching nonce before the first test. Setting only
`VITE_BACKEND_URL` is insufficient.

```sh
PROFKOM_TEST_API_ORIGIN=http://127.0.0.1:18080 PROFKOM_TEST_API_NONCE="<temporary nonce>" npm run test:integration
```

Stop the disposable server after the suite. Run browser checks against a
separate fresh API.

## Browser verification

Playwright serves the production build through `vite preview`. Start a separate
disposable API with the same frontend origin that Playwright will use.

```sh
# backend/
BROWSER_AUTH_ORIGIN=http://127.0.0.1:49180 python tests/live_api.py --port 18080 --frontend-origin http://127.0.0.1:49180
```

```sh
# frontend/
VITE_ENVIRONMENT=production VITE_APP_ID=0 VITE_REDIRECT_URL=http://127.0.0.1:49180 VITE_DEMO_MODE=false npm run build
VITE_BACKEND_URL=http://127.0.0.1:18080 PROFKOM_BROWSER="/path/to/chromium" PROFKOM_E2E_PORT=49180 npm run test:e2e
```

Use an installed Chromium-based browser and its actual executable path.
Rebuild `dist` from the revision under test before launching [Playwright](../frontend/playwright.config.ts).
The Vite preview reads its backend target at launch. Reserve free ports,
avoiding 18000 for the test API and 15173 for the browser preview.
Stop the disposable API after the checks.

The [fixture](../frontend/e2e/fixtures.ts) blocks and records external
origins for tests using the `external` fixture. Projects cover desktop
1280×900 and mobile 390×844. Some browser tests intercept API calls
locally, for example [chat layout](../frontend/e2e/task-chat.spec.ts).
Use the HTTP suite for end-to-end checks of API client behavior and the
server. A browser layout pass does not verify provider delivery.

## Smoke checks

`check_live.py` targets a running site. The unauthenticated `--read-only`
mode sends GET and OPTIONS. With `--email` it also signs in and out using
browser sessions on HTTPS or the local legacy flow on loopback HTTP.
Without `--read-only` it can register a user or edit and restore a profile.
[test_check_live.py](tests/test_check_live.py) verifies the request log.
Use [DEPLOY.md](../DEPLOY.md#4-переключить-и-проверить) for smoke checks on a
deployed site and the conditions for live VK/S3 checks.

## Domain regressions

`tests/test_tracker_queues.py` covers queue key uniqueness/immutability and per-queue
numbering, default compatibility, migration twice, current scope plus private grant
ACL, minimal locked catalogue, owner-only durable request approval/revocation and
stale/replayed decisions, cache revisions, collaborative description/comment edits
with actual actors, cross-queue parents/cycles/revoked-parent masking, rename
preservation, private credit/XLSX/version redaction with unchanged ledger snapshots,
and atomic season-correction hierarchy guards. All data/providers are synthetic.

`tests/test_tracker_reader_policy.py`, `test_tracker_iteration.py` and
`test_tracker_control_guards.py` verify public task editing for every ordinary
task grant outside closed seasons. Working status, checkmarks and shared comments
remain available in closed seasons. Closure, cancellation and reopening use author
and fallback checks. Team closure has its own tests in `test_team_closing.py`.
Task-specific grants do not grant queue, team or private KKR access. Historical control
epics stay hidden and cannot be manually altered or shared. The actual
HR deputy has global KKR authority, without unrelated report or directory privileges.
Roster removal/rejoin preserves credit, contextual files remain protected and safe
history UserRefs anonymize on read. Old public status aliases do not rewrite private
outcomes or invent completion dates.

`tests/test_season_analytics.py` covers global summary/accounting ACL, HR deputy access,
public/private status separation, distinct joint tasks versus summed assignment hours,
Moscow week boundaries, negative/merit/bonus credits, source-block/participant filters,
unknown hours/dates, current and legacy approved snapshots, new snapshot facts without
old-version backfill, repeated GET without SQL writes, and public season-move revisions,
safe history and atomic parent-link rollback. See `docs/SEASON_ANALYTICS.md` for the
durable metric definitions and closed-season completeness rules.

`test_kkr_criteria.py` pins the five criteria of the owner's table (order, wording,
multipliers) against every criteria shape and the frontend labels, compares the score
with an independently written formula, shows that the automatic deadline premium is the
only urgency, and that a record or template stored with a key the table does not name
reads, scores and re-saves (same revision) as if the key were absent, while input with
such a key is refused.
`test_kkr_iteration.py` covers atomic multi-assignee accounting, season coefficients,
team control projections and immutable approved snapshots, and the KKR summon circle
(HR master and HR deputy, open/summarizing seasons only) for every role.
`test_closed_season_editors.py` checks, role by role, who changes a closed season (the
chair, deputies and HR master, owner decision 2026-10-31) across marks, corrections,
coefficients, task fields, assessment inputs/dates, review, merit edits and new merits of
every kind (a closed event's too), with matching
capabilities, and that new assignment rows there (join, take, assign, reassignment) follow
the same circle: one new row for the HR master, refusals for the HR deputy, block master
and members (TR-05).
`test_archive_restore_release.py` also checks, role by role, that only the chair archives
or restores a chair deputy (the deputy themselves included), that the refusal precedes
restore conflict prompts and that archive items carry `restore_account` (PE-01). `test_portal_core_iteration.py`
checks the deadline-free formula and new event/chair work sources. Synthetic legacy
schema imports are repeated through each supported import order in
`test_portal_migration_iteration.py`; queue rebinding uses explicit source IDs and
rejects changes to closed historical work.

`tests/test_block_lifecycle.py` covers strict block creation/rename permissions, two
distinct human approvals (service refusal), block CAS/request identity, the durable
72-hour clock with 24/48-hour notices to every current leader, cancellation and
role loss, concurrent approvals/workers, bounded catch-up, failure isolation,
read-only GET/idle polls, archival guards, historical ACL/current-role separation,
startup twice and integrity. `test_block_lifecycle_acceptance.py` combines public
HTTP, actual avatar bytes, queue/chat lock, seasonless historical-task closure and
unchanged pre-existing KKR/guide identities. See `docs/BLOCK_LIFECYCLE.md`.

### Чаты задач (`chat_announcements_v1`)

[Тесты сайта](tests/test_task_chat.py) проверяют привязку, права, ограничения
частоты, атомарное создание задачи и объявления, выбор адресатов, срок жизни,
повтор и отмену. В том числе проверяются права на исключения блока,
устаревший состав и отказ в выдаче расширенных заданий старому клиенту.
Миграция проходит дважды на синтетической копии SQLite.
[Тесты HTTP](tests/test_task_chat_end_to_end.py) отдельно проверяют повтор
после частичной доставки и отключение беседы.

**Совместная проверка** через CLI требует параметра `--herebot-source`
и при необходимости `--herebot-python` для группы `backend`.
При прямом запуске pytest она включается, когда указан `PROFKOM_TASK_CHAT_BOT_SOURCE`
с путём к локальной копии HereBot, где есть `core/site_chat.py`.
Дополнительно нужен `PROFKOM_TASK_CHAT_BOT_PYTHON` с путём к Python
его виртуального окружения без раскрытия символьной ссылки. Без исходников
оба варианта совместного теста пропускаются.

```sh
python -m pytest tests/test_task_chat.py tests/test_task_chat_end_to_end.py -q -rs
```

Проверяйте оба значения параметра `custom_audience`.

- `False` проверяет базовую отправку 101 участнику в трёх частях и
  восстановление после перезапуска без повторной отправки первой части.
- `True` дополнительно требует от клиента **обеих возможностей**
  `chat_announcements_v1` и `chat_audiences_v1` и передачи актуального
  **`roster`** через `chat_observations`. Проверяется точный состав после
  исключений и разового изменения списка. Если состав отсутствует,
  успешной базовой отправки недостаточно для подтверждения совместимости.

Тест поднимает временный uvicorn на loopback и запускает процессы бота
с общей для них одноразовой SQLite и подменённым VK. Рабочие данные, реальные
сообщения и PostgreSQL не используются. Дополнительный локальный замер
сохраняется только при указании `PROFKOM_TASK_CHAT_PERF_REPORT`. Это отдельная
проверка создания задач с синтетическим ботом, который временно не в сети.
[Протокол объявления](docs/TASK_CHAT_ANNOUNCEMENTS.md) · [API HereBot](docs/BOT_API.md).
