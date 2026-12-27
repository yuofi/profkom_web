# Verification workflow

## Consolidated local workspace

The primary checkout is the project root. When `.local/bin/profkom` is present,
use it for the owner's relocated environment: `frontend` runs TypeScript, ESLint
and unit tests; `build` creates a synthetic production build; `backend` runs the
isolated pytest suite; `integration` runs the complete HTTP suite against its own
disposable loopback API; `check` runs all of these. Commands derive paths from the
checkout, install no dependencies and do not contact real providers or deployment
environments. Runtime packages live in `.local/env`, unique logs in `.local/logs`,
and verification builds in `.local/build/frontend`. See `.local/README.md`.

`.local` is ignored local state, not part of a fresh clone. Historical scripts,
logs and transfer artifacts there preserve their original evidence and paths;
use the current launcher for ordinary checks rather than replaying an old command.
The standard commands below remain the contract for other configured checkouts.

For refactors, run the [readability checks](../../../../backend/TESTING.md#readability-checks)
on the relevant files. Prettier and Ruff check formatting. The ESLint review
profile and Ruff flag complex or deeply nested functions. Keep the regular
lint, type and behavior checks in place.

Run backend commands from backend/ with an isolated Python environment. Read backend/TESTING.md for the current suite and safety boundaries.

```sh
python -m pytest tests -q
python -m pytest tests/test_v13_*.py -q
python -m pytest tests/test_api_contract.py -q
```

backend/pytest.ini limits collection to tests/ (the old scratch script is scripts/manual_db_probe.py). Conftest sets DATABASE_PATH before imports, asserts the synthetic DB URL, clears every domain table and deletes the temporary DB. Migration subprocesses use independent temporary legacy databases. S3/VK calls are mocked. Never run isolated tests against a real/shared database.

The API inventory is a literal snapshot, paired with anonymous/banned/malformed-token and OpenAPI checks for every route. Keep error-envelope checks on real responses. Workflow helpers may obtain a fresh revision, but dedicated missing/stale/concurrent-command tests must verify refusal and rollback.

Legacy tests describe API 1.3 behavior: approved content, explicit roles, owner-only current contacts, archive instead of physical deletion, versioned guide save and contextual private uploads. Do not restore older insecure expectations to make tests pass. Former skip-on-fixed-security probes now assert denial. If any new strict xfail appears, inspect its exact rule and remove/rewrite the marker when fixed rather than weakening the test.

Before ORM/synchronization changes, test a fresh import and old-schema migration twice. Preserve IDs, source text/PGAS references, role safety and accounting snapshots. Check the migration observation boundary separately from unknown historical tenure. For bulk changes, verify complete rollback on a bad later element. For files, test actual bytes plus permission loss and unpublished attachments. test_local_file_integrity checks create-only sealed snapshots, old completed IDs, races and retries. test_file_seal_cutover verifies read-only dry-run and repeatable/resumable batch sealing on synthetic storage. The S3 test doubles must implement conditional server PutObject as well as signed staging PUT/GET. test_local_scope_access and frontend scope-access.test cover membership/organizer revocation, including open query observers, polling/focus and independent roles.

Frontend, HTTP integration and Playwright commands are documented in
[backend/TESTING.md](../../../../backend/TESTING.md). Run browser checks against
a disposable API configured for the exact Playwright origin. Keep real
providers outside the test flow.

tests/live_api.py starts only a new temporary localhost database; its test-only live_storage boundary provides signed local PUT/GET and stored bytes for the real file verifier. It is never installed by the production app. The local storage honors signed Content-Disposition for browser downloads; a separately vacant block keeps nullable master-bonus recipients covered. legacy-guide.integration.test.tsx verifies the old URL redirect through real HTTP, private draft, separate publication and reopen. Include test_integration_http_transactions.py when changing request transaction handling.

Default Vitest excludes live integration. The separate integration configuration permits localhost only and requires a disposable synthetic API. Unit mocks/build alone do not prove integration. Browser verification should use VITE_DEMO_MODE=false, current API DTOs and desktop/mobile layouts when affected. Keep all external services mocked or out of the tested flow.

Use the [smoke-check instructions](../../../../backend/TESTING.md#smoke-checks)
for `check_live.py`. Report deployed smoke checks, live VK/S3 checks and image
builds separately from local test results. Standing access to the current
hosting covers non-mutating diagnostics. Run live VK/S3 checks when you can
verify in advance that they cannot affect production, the bot or user data.
Get explicit approval for other environments, production deployments,
production service restarts, changes to production data or uncertain provider
side effects as described in [AGENTS.md](../../../../AGENTS.md#где-можно-работать).

Run focused checks first, then the full proportional regression. Report commands, evidence, warnings and environment limits accurately; do not bake transient pass counts or branch names into these instructions. Update this reference when durable architecture or verification changes.


For the unified extensions, include website-support, unified-history, profile-features, material-retention, archive/retention qualification and event-workspace acceptance. Rebuild nullable task planning fields on synthetic old schemas twice, preserving rows, indexes, triggers and foreign keys. Test pending feedback amendment/withdrawal, retry fairness, complete PNG validation, private staff revocation and the single-ticket reporter boundary. Frontend wireContract rejects undeclared nested fields as well as missing/wrong values; add exact DTO fields rather than a permissive index signature.
