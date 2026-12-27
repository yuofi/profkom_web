# Profkom Web frontend

[Документация](../docs/README.md) · [Frontend reference](docs/README.md) · [Памятка](../docs/USER_GUIDE.md)

React 19, TypeScript and Vite; TanStack Query for server state, Formik and zod for forms, CSS Modules with the variables in `src/styles/vars.css`. API clients live in `src/utils/api/`; the texts of server errors are chosen by code in `src/utils/api/messages.ts`.

## Environment

The build embeds the browser environment marker and VK settings read in
`src/utils/env.ts`. The dev and preview proxy reads its backend target at launch.

| Variable | Meaning |
| --- | --- |
| `VITE_ENVIRONMENT` | UI environment marker. The browser uses the same-origin `/api` |
| `VITE_BACKEND_URL` | Backend target for the local Vite dev/preview proxy and the disposable HTTP integration suite |
| `VITE_DEMO_MODE` | `true` serves synthetic demo data in development only; `false` works with a real API. Production builds never contain the mocks |
| `VITE_APP_ID` | VK ID application number. Match the backend's `VK_CLIENT_ID` when enabling VK login |
| `VITE_REDIRECT_URL` | The exact redirect address registered in VK ID. For `profcom-cmc.ru` use `https://profcom-cmc.ru` |

Only public settings belong in `frontend/.env`. The standard Docker builder copies
that file and runs `npm run build`. The prebuilt image takes the resulting `dist`.
Keep secrets in the backend environment. Vite exposes variables by prefix, so keep
`envPrefix` narrow and access each browser variable by its literal name.
Never enumerate `import.meta.env` or read it by a dynamic key. `VITE_BACKEND_URL`
is read only by the local proxy and the isolated integration test runner.

## Commands

```sh
npm ci
npm run dev                 # development server
npm run lint
npm run format:check -- src/utils/routes.ts
npm run lint:readability -- src/utils/routes.ts
npm run build               # tsc -b and the production build into dist/
npm test -- --run           # unit tests
```

The [readability checks](../backend/TESTING.md#readability-checks) accept a list of files.
Prettier reports formatting differences. The ESLint review profile adds complexity
and nesting warnings to the usual checks.

Integration (`npm run test:integration`) and browser checks (`npm run test:e2e`) need a disposable API from `backend/tests/live_api.py`; see [backend/TESTING.md](../backend/TESTING.md). They never use a shared or production server.

## Production

`Dockerfile` builds the app and serves `dist/` with nginx. Browser requests use
same-origin `/api/` with the session cookie. nginx serves precompressed static
assets, applies the browser security headers and proxies requests to FastAPI.
The repository config gzips API JSON outside the auth and file routes. Protected
file reads use `/api/files/{id}/content`, where FastAPI checks access before handing
byte delivery to nginx via internal `/_storage`.

The tracked Compose file mounts certificates from `CERTS_DIR` (default `./certs`).
Production uses a server-specific configuration with a read-only Let's Encrypt
mount. Use [DEPLOY.md](../DEPLOY.md) to verify the actual configuration before a rollout.
