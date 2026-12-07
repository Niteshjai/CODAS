# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

AssetMap is an Aadhaar-linked asset discovery platform for India: users verify via Aadhaar OKYC, grant Account Aggregator (Setu) consent, and get a unified view of financial and land assets plus engagement features (alerts, nominee checks/updates, dormant accounts, net worth, recovery, wills, loans, family vault). See `AGENTS.md` for style/commit conventions and `ARCHITECTURE.md` for the system diagram.

## Repository layout

Four independent npm packages, no workspace tooling — run `npm install` and commands inside each:

- `assetmap/backend/` — Fastify API (CommonJS, `tsx` for dev)
- `assetmap/frontend/` — React 19 + Vite SPA (Tailwind v4, Zustand, Radix/shadcn primitives in `src/components/ui/`)
- `assetmap/agent-worker/` — headless BullMQ worker running the Claude asset-orchestration agent (ESM; `tsx` in dev, esbuild bundle `dist/index.js` in prod); shares the backend's Postgres/Redis, has its own `CLAUDE.md`. The backend enqueues runs (`asset-orchestration` queue, job data `{ runId, userId, triggerType }` only) after it stores new AA/land/unclaimed data or the user presses Rescan (`POST /api/agent/runs`); the worker also runs a daily 03:30 IST catch-up. It reads backend-stored data (`asset_snapshots_aa`, `land_records`, `unclaimed_assets_found`, decrypting with the shared `ENCRYPTION_KEY`) and writes `canonical_assets` / `asset_anomalies` — it does not call Setu, land or IEPF APIs. Without `ANTHROPIC_API_KEY` it runs deterministically (no AI enrichment). Schema: backend migrations `032_agent_orchestration.sql` and `034_agent_integration.sql`
- `b2b_gateway/` — separate partner-facing Fastify service (ESM / `NodeNext`, so relative imports need `.js` extensions)

There is **no `python-service/`** directory despite references in README, ARCHITECTURE, and `assetmap/.github/copilot-instructions.md`; it is commented out in `docker-compose.yml`.

## Commands

```bash
# Infra (Postgres 15 + Redis 7 + backend + frontend + agent-worker)
cd assetmap && docker-compose up -d
docker compose up -d postgres redis          # only infra, when running backend/worker on the host
docker compose up -d --build agent-worker    # after worker changes (image is bundled, no source mount)
# The compose agent-worker does not load backend/.env: put ENCRYPTION_KEY (same value as backend/.env)
# and optionally ANTHROPIC_API_KEY in assetmap/.env (gitignored). Don't run it alongside a host
# `npm run dev` worker: both would consume the same queue.

# Backend (port 3000)
cd assetmap/backend
npm run dev          # tsx watch --env-file=.env src/index.ts  (all-in-one, SERVICE=all)
npm run dev:split    # the split topology: edge :3000 + 6 API services + 7 job groups as child processes
npm run verify:split # starts the split topology, kills a service/job group, checks the rest keep working
npm run typecheck
npm run build        # tsc -> dist/
npm test             # tsx tests/runAllTests.ts (needs DB + Redis reachable via .env)
npm run seed:dev     # seed_dev_env.ts
npm run tunnel       # smee proxy for Setu consent webhook -> /api/consent/callback

# Frontend (port 5173)
cd assetmap/frontend
npm run dev
npm run lint         # oxlint
npm run build        # tsc -b && vite build

# Agent worker (no port; needs DATABASE_URL, REDIS_URL (same Redis as the backend), the backend's
# ENCRYPTION_KEY; ANTHROPIC_API_KEY optional). Healthy while AGENT_HEARTBEAT_FILE mtime < 2 min
cd assetmap/agent-worker
npm run dev          # tsx watch, loads .env if present
npm run typecheck
npm run build        # esbuild -> dist/index.js
npm start            # node dist/index.js

# B2B gateway (port GATEWAY_PORT, default 3001; requires JWT_SECRET). See b2b_gateway/.env.example
cd b2b_gateway
npm run dev
npm run lint         # oxlint
npm run typecheck    # includes tests (tsconfig.typecheck.json); build excludes them
npm test             # node:test over src/**/*.test.ts against a REAL local Postgres + Redis
npm run health-check # critical + advisory checks; exit 1 if a critical one fails
npm run dx:generate  # regenerate docs/site, postman/, sdk/ from GET /v1/openapi.json; `npm run dx:check` fails if they drifted (ADR 0012)
npm run loadtest     # autocannon load test against a running gateway (local DB only); results in docs/load-test-results.md, targets in docs/slo.md
npm run start:api / start:console / start:worker  # gateway process roles (--role=); `npm start`/`dev` stay all-in-one (ADR 0013)
npm run org -- <create|show|approve|suspend|reinstate|enable-production|verify-audit|create-key|list-keys|revoke-key|rotate-key|set-limits|seed-sandbox> ...  # AssetMap operator CLI
```

Gateway tests import `src/testing/harness.ts`, which refuses to run unless `DATABASE_URL` is local (or `CI=true` / `ALLOW_REMOTE_TEST_DB=true`); `testApp()` builds the real app via `buildApp()` (`src/app.ts`) without listening. The institution-platform plan and its decisions are in `b2b_gateway/docs/adr/0001-institution-platform-foundations.md`; new phases register health checks in `src/health/` (they also feed the public `GET /status` components in `src/health/status.ts`) and use the `ApiError` envelope in `src/http/errors.ts`.

Institution data lives in the `b2b` Postgres schema (migrations 041+, rollbacks in `migrations/rollback/`). Tenancy rules are in `b2b_gateway/docs/adr/0002-tenancy-and-audit.md`: serve institutions only via `withTenant(ctx, fn)` (b2b_app pool, `SET LOCAL app.org_id/app.environment`, RLS fail-closed) and `tenantRows()`; platform-only changes via `withPlatformTenant`; caches via `tenantCache`; queue jobs via `tenantJob`/`tenantProcessor`; audit events via `appendAuditEvent` in the same transaction (the PII guard rejects identifiers). New `b2b` tables need RLS enabled and forced plus a policy, or the critical `rls_coverage` check fails. `/v1` routes go inside `v1Routes` (`src/v1/index.ts`) so they run the auth pipeline in `src/v1/pipeline.ts` (API key, IP allowlist, org status, optional HMAC signing, `config.scopes`, rate limit/quota, Idempotency-Key); handlers read the tenant from `request.tenant`, which comes from the key (see ADR 0003). Every `/v1` route needs `schema.operationId`/`summary`/`tags` and a `response` schema (it is both the serializer, so undeclared fields are dropped, and the source of `GET /v1/openapi.json`); shared schemas live in `src/v1/schemas.ts`, lists use `src/http/pagination.ts` keyset cursors, and `src/v1/contract.test.ts` must exercise every documented operation (it fails otherwise). API changes are additive within `/v1` and go in `b2b_gateway/CHANGELOG.md` (ADR 0006). Customer data endpoints call `requireConsent()` (`src/consent/enforcement.ts`) with a purpose and their data scopes, return only `grant.allowedScopes`, and write `auditDataAccess()`; consents, data push (`assetmap.ingest.v1`, `docs/ingest-schema.md`) and revocation-driven deletion are in ADR 0004. Never store account numbers or narrations (`src/ingest/normalise.ts` hashes or drops them). Use-case packs (`src/packs/`) are pure versioned functions; async ones run on the fair Postgres job queue (`src/packs/jobs.ts`, `b2b.claim_next_job`), not BullMQ. LLM text goes only through `generateNarrative()` (`src/ai/llm.ts`): pseudonymised facts, decision-language and PII output checks, circuit breaker, per-org token metering, deterministic fallback; it never decides a result (ADR 0007). Billable usage is metered with `meter()` (`src/billing/meter.ts`) in the transaction where it happens (API calls are the exception: `meterApiCall()` buffers in memory and flushes once a second, so tests call `flushApiCallMeter()` before reading usage); plans (placeholder prices) set rate limits, allowances and overage rules, and statements/invoice drafts are in ADR 0010. Modules imported by pure code must not import `tenantCache`/`db/redis` at top level (it opens a connection and hangs unit tests): import it lazily. A new field-encrypted column must be added to `src/crypto/encryptedColumns.ts` (a test enforces it) so key rotation (`npm run org -- reencrypt`) covers it; retention, erasure and the auditor export are in ADR 0009, and `SECURITY.md` / `docs/compliance/` hold the security docs. Enable the secret-scan hook per clone with `git config core.hooksPath .githooks` (`scripts/secret-scan.mjs`; allowlist with reasons in `.secretscan-allow`). Any outbound vendor call (AA, KYC, land records, LLM) must first call `beginVendorCall()` (`src/sandbox/vendorGuard.ts`); a new vendor is registered in `b2b.vendors` by migration, and the database refuses real vendors in sandbox and mocks in production (ADR 0005). New orgs get a seeded synthetic sandbox (`src/sandbox/seed.ts`, `npm run org -- seed-sandbox <orgId>`); test orgs are created unseeded. Rollback scripts for forced-RLS tables must export and drop in one transaction after `NO FORCE ROW LEVEL SECURITY`, or a non-superuser owner exports nothing. Gateway test files that make many `/v1` calls must raise their test orgs' limits with `setRateLimitPolicy` (sandbox allows 60 requests/min per key). Gateway tests must call `testApp()` at module level, never inside `before()` (its `after()` cleanup would attach to the hook). Gateway tests need `B2B_APP_DATABASE_URL` (b2b_app role) and the `B2B_DATA_KEYS`/`B2B_DATA_ACTIVE_KEY`/`B2B_HASH_KEY` settings from `.env.example`. The admin console API is `/console/*` (`src/console/`, ADR 0011): member sessions (cookie + `X-CSRF-Token` + `X-Console-Request`), not API keys; each route declares `config.console` (`permission`, `env`, `stepUp`, `public`) and calls the same domain functions as `/v1` with a member actor (`ApiActor.memberId`). Console routes are not in the OpenAPI document or the contract test. The first owner enrols via `npm run org -- console-invite <orgId> --operator <you>`.

### Backend tests

The backend uses a custom, dependency-free harness (`tests/testFramework.ts`), not Jest/Vitest. Each `*.test.ts` exports a `registerXxxTests()` function that must be imported and called in `tests/runAllTests.ts` — a new test file is not picked up automatically. There is no CLI filter; to run a single suite, temporarily comment out the other `register*` calls in `runAllTests.ts`. The runner imports the real `pool`/`kvStore` from `src/db/connection`, so Postgres and Redis must be up.

Frontend has no unit test runner. `npm run test:e2e` (Playwright, `e2e/`) runs the institution console smoke test against the local gateway, Postgres and Redis; it starts the gateway (3001) and Vite (5173) if they are not running and creates/deletes its own org via `b2b_gateway/src/testing/e2eOrg.ts`.

## Backend architecture

- **Process roles** (`assetmap/docs/service-architecture.md`): `src/index.ts` is a thin dispatcher on `SERVICE` (or `--service=`). `all` (default; what CI deploys) runs every route plus, when `RUN_BACKGROUND_JOBS=true`, every background job in one process. `api:<name>` runs one of six API services, `jobs:<group>` one of seven job groups (plus a health server), `edge` the public router (`src/edge/edgeServer.ts`, `@fastify/reply-from`) that sends `/api/*` to the owning service with per-service timeouts and circuit breakers, so a down service only fails its own routes (503 envelope). The topology (services, URL prefixes, ports, pool sizes, job groups) lives in `src/runtime/serviceMap.ts`; route modules and job starters are lazy-loaded per role from `src/runtime/catalog.ts`, so a new route module or job must be added there (a test checks every module and job is owned exactly once). Shared plugins, error handler and health routes are in `src/runtime/httpApp.ts`: plugins are registered before routes (or per-route `config.rateLimit` is lost). BullMQ producers live in `src/workers/queues.ts` (never only inside a worker's start function), cron handlers are wrapped in `cronExclusive()` and cross-process serialisation uses `runSerialised()` (`src/runtime/jobLock.ts`, Redis). `docker-compose.split.yml` layers the split topology onto `docker-compose.yml`. Route modules register with an explicit `/api/*` prefix, except `plansRoutes`, `ancestralRoutes` and `twoFactorRoutes`, which declare theirs internally. The Claude orchestration agent (`assetmap/agent-worker/`) is a separate package and process.
- **Microservices (in progress, `assetmap/docs/microservices-plan.md`)**: every table and source file has one owning service (`src/platform/ownership.ts`). `tests/runtime/dataOwnership.test.ts` fails on any new cross-service table access or import beyond `src/platform/ownershipBaseline.json`, and on baseline entries that no longer occur (`npm run ownership:baseline` regenerates it; the list may only shrink, `npm run ownership:report` summarises it). Instead of another service's tables, call its `/internal/<service>/*` routes with `serviceClient.call()` (`src/platform/serviceClient.ts`, signed tokens from `INTERNAL_SERVICE_SECRET`, in-process dispatch under `SERVICE=all`; routes via `registerInternalRoutes`), or publish/consume events (`publishEvent` in the same transaction as the change, `subscribe` with inbox dedupe; `src/platform/events.ts`; payloads carry ids only, a PII guard rejects identifiers). User data comes from identity only: `src/platform/identityClient.ts` (`getUserContact(s)` with the caller's `as: '<service>'`, `getUserIdentifiers` for allowlisted callers, `mergeUserContacts` as the replacement for a `JOIN users`); PII travels encrypted, callers decrypt with `ENCRYPTION_KEY`. Plan, notification-preference and step-up 2FA lookups likewise go through `commerceClient`, `accountsClient` and `src/platform/stepUp.ts`; outside commerce, plan gates and usage quotas use `src/platform/entitlements.ts` (`requireFeature(f, { as })`, `consumeQuota`, ...; never import `plans/planEnforcer`), which fails closed with 503, not 402, when commerce is unreachable; read-only session validation is `src/platform/sessions.ts`. Other services' data likewise: assets, AA transactions and agent runs via `accountsClient`, alerts via `accountsAlertsClient` (accounts creates and delivers them), nominee tasks and wills via `legacyClient`, net flow via `spendClient`, notification-feed cards via `feedClient` (each owning service serves `/internal/<svc>/users/:id/feed`). The agent worker calls the backend's internal routes with its own signed token (`agent-worker/src/internal/`), so it needs the backend's `INTERNAL_SERVICE_SECRET` and `BACKEND_INTERNAL_URL`; that makes the secret necessary in production even for `SERVICE=all`. Internal routes live in `src/<service>/internalRoutes.ts` and are registered through `INTERNAL_ROUTE_MODULES` in `runtime/catalog.ts`; tests host identity, accounts and commerce in-process (`tests/runAllTests.ts`) so these calls work without sockets. Migration 055 created the per-service schemas and `svc_*` roles; 056 moved every table into its owner's schema (connections set `search_path` to the service schemas first), so a new migration must create tables schema-qualified (a test checks it), and changing a column's type or dropping a column of a moved table first needs `DROP VIEW public.<table>` (056 left temporary compatibility views there until M7). Account deletion is a saga (`src/platform/erasure.ts`, `identity/userErasure.ts`, one `<service>/userErasure.ts` per service, migration 057): each service erases only its own rows on `identity.user_erasure_requested` in FK-derived stages and identity deletes the user last; a new user-scoped table must be added to its service's eraser (a test checks it), and `npm run erasure:status` shows stuck erasures.
- **Env** is validated with Zod in `src/config/env.ts`; missing/invalid critical config calls `process.exit(1)`. New config must be added to the schema and `.env.example` together.
- **Response envelope**: every response is `{ success, data?, error?: { code, message } }` — use `successResponse` / `errorResponse` and `ERROR_CODES` from `src/utils/constants.ts`.
- **Auth**: RS256 JWT in an httpOnly `access_token` cookie, validated against Redis-backed sessions (`src/services/sessionStore.ts`, `src/middleware/auth.ts` exports `verifyAccessToken` / `requireRole`). 2FA (TOTP, OTP, backup codes, trusted devices) lives in `src/auth/`. Plan-gated features are enforced by `src/plans/planEnforcer.ts` (returns 402).
- **MOCK_MODE=true** bypasses JWT verification in the auth middleware, injects a fixed mock user, and alters startup (`index.ts`) and several models. Preserve this path when touching auth or models. Separately, `NODE_ENV=development` makes external integrations (UIDAI OKYC, Setu AA, Surepass) return mock data; any 6-digit OTP is accepted.
- **Data access**: raw SQL via the `pg` pool in `src/db/connection.ts` (no ORM). PII must go through `encryptPII` / `decryptPII` (AES-256-GCM) in `src/utils/encryption.ts`; Aadhaar/mobile/email are stored only as salted hashes (`hashAadhaar`, `hashMobile`, `hashEmail`). Never store raw Aadhaar. Sensitive actions must write to the append-only audit log (`src/services/auditLogger.ts`) using a valid `audit_action` enum value — adding an action may require a migration that extends the enum.
- **Domain modules** sit beside `services/` as feature directories (`nominee/`, `recovery/`, `ancestral/`, `classifier/`, `scoring/`, `family/`, `manual/`, `billing/`). `src/nominee/nomineeOrchestrator.ts` drives nominee updates tracked in `nominee_update_batches` / `nominee_update_tasks`; UI status should reflect in-progress tasks from that table, not just the static `nominee_status`. `canonical_assets` is the central per-user asset table.

### Migrations

There is no migration runner. `src/db/schema.sql` plus each file in `src/db/migrations/` is mounted explicitly into Postgres's `docker-entrypoint-initdb.d` by `assetmap/docker-compose.yml`, so it only runs on a **fresh** volume. When adding a migration:
1. Create a new numerically prefixed `.sql` file (don't edit applied ones).
2. Add a matching volume line to `docker-compose.yml` in order.
3. Apply it manually to existing databases (e.g. `psql`). Ad-hoc scripts like `backend/run_migration.js` contain hardcoded local credentials and are not a general tool.

The root of `assetmap/backend/` contains many one-off debug/seed scripts (`check.js`, `debug_land.js`, `fix_fi_types.js`, `test_*.ts`, etc.); they are not part of the app or test suite.

## Frontend architecture

- `src/App.tsx` bootstraps the session once via `getSession()` and gates protected routes on `authChecked`.
- All backend calls go through `src/services/api.ts`: it sends `credentials: 'include'`, on 401 refreshes via `/auth/refresh` once while queueing concurrent requests (`failedQueue`), and dispatches an `upgrade-required` window event on 402. Base URL is `VITE_API_URL`.
- Global state is in Zustand stores under `src/store/`; `assetStore` persists to `sessionStorage` (including `authUser`). Prefer these stores over duplicating state locally.
- `src/console/` is the separate institution admin console (`/console/*`, lazy bundle, outside `SessionBootstrap`): it talks only to the B2B gateway's `/console` API through `src/console/api.ts` (`VITE_GATEWAY_URL`, default `/gateway`, proxied by Vite to port 3001) and keeps its own store; pages use the helpers in `src/console/ui.tsx`. The theme redefines `--spacing-sm/md/lg/xl`, so Tailwind `max-w-sm`… resolve to tiny widths: use explicit values like `max-w-[24rem]`.

## B2B gateway

Standalone service (`src/server.ts`) for partners: API-key auth (`src/b2b/auth/apiKeyManager.ts`), sliding-window rate limiting in Redis, per-partner response transforms (`src/b2b/transforms/` — NBFC, insurance, law firm, HR/payroll, wealth manager). These legacy `/b2b/v1` routes no longer send webhooks: institution webhooks are `/v1/webhooks` (`src/webhooks/`, ADR 0008); emit events with `emitEvent()` inside the transaction of the change, and the 009 webhook tables now live in schema `b2b_legacy` as a backup. It shares the backend's Postgres via `DATABASE_URL`; its tables come from the backend migration `009_b2b_api.sql`. Its JWT plugin uses a shared-secret `JWT_SECRET` (HS256), unlike the backend's RS256 keys.

## Deployment

`.github/workflows/azure-deploy.yml` runs on every push to `main`. A `checks` job (backend typecheck + build, frontend lint + build, agent-worker typecheck + build) gates every deploy; the backend test suite runs alongside but is non-blocking. Then `deploy-backend` applies pending migrations (if the `AZURE_DATABASE_URL` secret is set) and ships the backend image (GHCR → Azure Web App, optionally via the `AZURE_STAGING_SLOT` slot swap), and the frontend goes to Azure Static Web Apps. `build-agent-worker` (after `checks`, in parallel with `deploy-backend`) always builds and pushes `ghcr.io/<repo>/agent-worker:<sha12>`; `deploy-agent-worker` (after both) runs `az containerapp update` and fails unless the new revision reaches `Running` within ~3 min (it prints the revision's logs on failure). It is skipped unless repo variable `AGENT_CONTAINERAPP_NAME` is set and fails if `AZURE_RESOURCE_GROUP` is missing. The Container App must already exist (no ingress, min replicas 1, secrets `DATABASE_URL`/`REDIS_URL`/`ENCRYPTION_KEY`/`ANTHROPIC_API_KEY`, ghcr registry credentials) — see the comment above the job. Without a deployed agent worker, agent runs the production backend enqueues stay `queued` (and every later Rescan returns that same run); without the `AZURE_DATABASE_URL` secret no migrations run in CI, so apply them (including 032/034) manually — both cases emit a `::warning::`. The gateway is not deployed by CI.
