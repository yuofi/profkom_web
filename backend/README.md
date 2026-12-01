# Profkom Web backend — API 1.3

[Документация](../docs/README.md) · [Тематические контракты](docs/README.md) · [Архитектура приложения](../docs/architecture/system.md)

FastAPI/Pydantic 2, SQLAlchemy 2 and SQLite. Run commands from `backend/`: modules use flat imports. All application routes are under `/api`; current schemas and security requirements are served at `/openapi.json` and `/docs`.

Use Python 3.12, install `requirements.txt` in a virtual environment, configure environment variables from `.env.example`, then run `uvicorn main:app --host 127.0.0.1 --port 8000`. Set an explicit `DATABASE_PATH`; use a disposable path for development/tests. Production requires `APP_ENV=production` and a unique `JWT_SECRET_KEY` of at least 32 characters. Set `FRONTEND_URL` to the actual frontend origin. The Docker image sets production mode; Compose injects `backend/.env` at runtime. Secret files are excluded from the image.

Working content requires an active approved account. Pending and rejected accounts can read, edit and resubmit their own registration. Browser login uses `/api/auth/browser/*` and a revocable server session carried by the `Secure`, `HttpOnly` cookie `__Host-profkom_session`. Browser mutations verify the configured origin and bind to the active session context. Archive, password changes and logout-all revoke sessions. Legacy JWT and refresh routes are available only in local modes with compatibility enabled.

VK identities use the verified provider subject. A VK login whose ID an unlinked current account names in its saved link answers 409 `vk_link_required`. After a successful VK login, accounts without a chosen avatar may import the verified photo in the background. See [browser session rollout](../docs/operations/BROWSER_SESSION_RELEASE.md) and [VK avatar import](docs/VK_AVATAR.md).

Roles are explicit assignments: chair/deputies, block master/deputies, event and subevent leaders/deputies, organizers, per-material editors and the site-wide grants of the HereBot bot (`scope_kind = "site"`: bot maintainers, broadcast senders). Legacy admin/super_user/events_roles values are retained as data and do not grant domain rights. PGAS permission remains separate. Backend object checks are authoritative; capabilities project the same permissions for the frontend.

The domain includes versioned seasons and parallel open/planned work; scoped tasks/submissions/help/reviews and historical input corrections; source-specific KKR and frozen summary versions; immutable master-bonus bases; report drafts/publication/versions and saved closed-season editors; meetings, notifications, dashboard/calendar; two-stage block requests; participation intervals/categories; material publication and legacy guide mapping; contacts, local avatars and account retention.

Related domain writes commit atomically. SQLite write serialization, revisions and unique indexes protect competing transitions. Commands that compile guide content or call a provider can manage their own transaction boundaries. Schema additions run during startup and are idempotent. Migration refuses conflicting existing rows. The default SQLite journal is DELETE. `SQLITE_JOURNAL_MODE=WAL` opts into WAL with synchronous=FULL. Use SQLite Backup API for a consistent snapshot and follow the [deployment procedure](../DEPLOY.md).

`BOT_API_TOKEN_SHA256` enables the HereBot service router `/api/bot/v1` with a separate service token. With that integration enabled, VK bot linking is part of registration. `BOT_VK_URL` is the bot's dialog URL. The optional `BOT_LINK_DEADLINE` is an ISO 8601 timestamp with an offset and gates access for active accounts without a working link. See [BOT_API](docs/BOT_API.md).

Files use contextual private upload intents, signed PUT and actual-object size/MIME/signature checks on complete. A file is read through `GET /api/files/{id}/content`: access is checked on every request, then nginx fetches the bytes by `X-Accel-Redirect` to its internal `/_storage` (without nginx the backend streams them), so no storage link reaches the browser. Draft material/report attachments stay private. The unscoped `/upload/presigned-url` writer is deprecated and returns 409. Existing guide/PGAS IDs are preserved; `scripts/adopt_legacy_files.py` turns old uploads of the public bucket into file records with their own key and rewrites texts to `file:<id>`. The bucket becomes private at the cutover ([DEPLOY.md](../docs/archive/operations/DEPLOY_20261025.md)).

- [Deployment and rollback](../DEPLOY.md)
- [Migration rehearsal and explicit ID mapping](docs/MIGRATION_V13.md)
- [Account archive and scheduled retention](docs/ACCOUNT_RETENTION.md)
- [Additional API contracts and legacy adapters](docs/API_V13_ADDITIONS.md)
- [Testing](TESTING.md)
- [Historical implementation audit](../docs/archive/backend/CONTINUATION_AUDIT_2026-10-18.md)

A fresh empty installation may bootstrap its initial chair from explicitly configured ADMIN_NAME/ADMIN_PASSWORD. Existing installations require an operator mapping by user ID. Startup never resets an existing password or infers privileges from a name. No deployment, real VK/S3 calls, or production-data migration is performed by unit tests.
