---
name: profkom-web
description: "Work safely and consistently in the profkom_web repository: React/Vite frontend, FastAPI/SQLite backend, authentication, roles, guides, blocks, contacts, PGAS, events, uploads, tests, and deployment. Use whenever inspecting, changing, reviewing, testing, or deploying this project; do not apply it to the sibling profkom_web-service copy or archive unless explicitly requested."
---

# Profkom Web

Read [AGENTS.md](../../../AGENTS.md) for the project's working rules. Use the current source and tests to verify product behavior, and update this skill when a durable architectural fact changes.

## Establish scope first

- Local work and SSH, commands and project Git operations on the current site and bot hosting are covered by standing permission. Other hosts, external runners, CI/CD and environments require prior approval for the specific environment and action, including project data transfers there.
- Live VK/S3 operations are allowed when their lack of impact on production, the bot and user data can be verified in advance. Confirm uncertain actions with the user. Production deployments, production service restarts and changes to production data require explicit approval for the action. See [deployment and rollback](../../../DEPLOY.md).
- Work in the Git repository that contains this skill (`profkom_web/`). The parent directory also contains `profkom_web-service/` and `profkom_web-service.zip`; they are stale/export copies, not the default edit target.
- Start with `git status --short --branch`. Preserve existing edits and untracked files. Follow [AGENTS.md](../../../AGENTS.md#с-чего-начать) for the development branch.
- Never inspect or print secret values from `.env`. The tracked `.env.example` files document only part of the required configuration.
- Do not edit generated or local state: `frontend/node_modules/`, `frontend/dist/`, `backend/.venv/`, SQLite databases, coverage output, or `stats.html`.
- Read `GEMINI.md`. If `graphify-out/graph.json` exists, use the documented `graphify query/path/explain` flow before broad source searches. The graph is gitignored and may be absent.

## Load only the relevant memory

- For any code or architecture task, read [references/architecture.md](references/architecture.md).
- Before running tests, changing behavior, fixing a bug, or claiming completion, read [references/verification.md](references/verification.md).
- Start with the [architecture index](../../../docs/architecture/README.md) and its relevant section. Use `docs/README.md` to find the corresponding contract, then check the source and tests.
- For frontend work, follow the design tokens and component patterns in `frontend/src/styles/vars.css`, nearby CSS modules, and shared components. See `frontend/GEMINI.md`.

## High-value rules

### Backend

- Run backend commands from `backend/`. Modules use flat imports such as `from database import db`, and `.env` resolution is working-directory-sensitive.
- All application endpoints use the `APIRouter(prefix="/api")` created in `backend/main.py`; domain modules may register routes on it. The one exception is the HereBot service router `/api/bot/v1` in `backend/bot_api.py`: a service token (SHA-256 in `BOT_API_TOKEN_SHA256`) instead of a user session, see `backend/docs/BOT_API.md`. The OpenAPI document itself remains at `/openapi.json`.
- Keep persistence and HTTP contracts aligned: core ORM/migrations in `database.py`, extension ORM in `domain_models.py`, legacy dataclasses in `models.py`, and Pydantic schemas/mappings in `main.py`, `domain_contract.py` or the owning domain module. Then update frontend API types if the field crosses the boundary.
- SQLite schema upgrades currently run during `database.py` import via `_ensure_sqlite_*` helpers. Preserve existing data and make additions idempotent; there is no Alembic.
- Never update block membership or derived admin rights with ad-hoc writes. Use and, when necessary, repair the synchronization helpers in `Database`.
- Backend authorization is authoritative. UI route guards and hidden buttons are convenience only.
- Use disposable databases and VK/S3 test doubles in local tests. Follow the access rules above for live checks.

### Frontend

- Use TypeScript, named exports, CSS Modules, the variables in `src/styles/vars.css`, shared UI components, TanStack Query, and the API modules under `src/utils/api/`.
- Keep route builders in `src/utils/routes.ts`, API DTOs in `src/utils/api/types.ts`, and server calls in focused `*.api.ts` modules.
- The Axios client handles same-origin `/api`, cookie credentials, browser mutation headers and refresh. Use the shared client and preserve its session-context and cache-isolation guards.
- Use stable query keys and invalidate every affected key after mutations. Existing important keys include `currentUser`, `contacts`, `blocks`, `guides`, `guide`, and `pgas`.
- Browser API calls use same-origin `/api` in production and local development. Vite proxies to `VITE_BACKEND_URL` in dev and preview. The build provides the browser settings read by `src/utils/env.ts`.
- Local Vite development defaults to a frontend-only demo profile when `VITE_DEMO_MODE` is not `false`; keep this guard development-only so production continues to require real authentication.
- Preserve responsive behavior around the established 768px breakpoint and reuse the dark Material-like palette and local GoogleSans font.

## Change workflow

1. Identify the current contract in code and tests, including strict `xfail` cases in the affected domain.
2. Trace a cross-stack change end to end: persistence -> dataclass -> Pydantic schema/route -> TypeScript type/API -> query cache -> UI.
3. Add or adjust the smallest relevant tests. A fixed strict-`xfail` bug must have its marker removed or rewritten so an XPASS does not fail the suite.
4. Run the focused checks first, then the proportional backend/frontend checks from the verification reference.
5. Report pre-existing failures separately from regressions introduced by the change.

## Keep this memory healthy

- Record only durable, verified project facts here or in its references.
- Prefer links to authoritative code/tests over copying large catalogs that will drift.
- When architecture, commands, roles, or invariants change, update this skill in the same task.
- Do not record transient branch names, secrets, personal paths, one-off debugging state, or an exhaustive endpoint dump.
