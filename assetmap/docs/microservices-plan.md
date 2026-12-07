# Microservices: schema per service

Status: in progress (M1-M6 done, M7 part A done, M8 gateway part done: the ownership baseline is empty). Decided 2026-12-07: schema per service in one Postgres server, each
service its own bundle, image and deploy (decided: one package, see M7 part A). Follows the process split in `service-architecture.md`.

## Goal

Each consumer-backend service owns its data and its code:

- its tables live in its own Postgres schema, and its database login can reach only that schema
  (plus `platform`, below), so another service cannot read or change them;
- other services get that data only through the owner's internal API (`/internal/*`) or from
  events the owner publishes;
- its code ships as its own bundle and image (built from the one package) with its own deploy, and
  contains no other service's code, only the shared kit.

Postgres stays one server (one bill, one backup), so moving a schema to its own server later is a
connection-string change. Redis stays shared infrastructure (queues, locks, the event stream).

## Services and table ownership

Source of truth: `src/platform/ownership.ts` (each table has exactly one owner; a test fails on a
table without one).

| Service | Owns |
|---|---|
| `identity` | users, sessions, refresh tokens, two-factor tables, trusted devices |
| `accounts` | consents, AA snapshots, financial accounts, holdings, transactions, canonical assets and the agent tables, land, insurance, manual assets, net worth, dormant accounts, nominee status, reports, user alerts and notification state |
| `spend` | classified transactions, budgets, merchant maps, spend summaries, insights, needs profiles, spend alert log |
| `legacy` | estate, wills, nominee updates, recovery, unclaimed assets, document vault |
| `family` | family vaults, goals, activity, family snapshots, ancestral search |
| `commerce` | plans, features, usage, subscriptions, payments, promo codes, loans and scoring, support tickets |
| `platform` | `audit_logs` (every service may only INSERT), each service's outbox and inbox live in its own schema |

The B2B gateway already owns schema `b2b` (and the legacy 009 tables); the agent worker is part of
`accounts` and uses its login.

## How services talk

- **Synchronous reads:** `serviceClient.call('accounts', 'GET', '/internal/users/:id/assets')`.
  Requests are signed with a short-lived service token (HS256, `INTERNAL_SERVICE_SECRET`, audience
  = target service, 60 s). `/internal/*` routes accept only service tokens; the edge refuses to
  forward `/internal/*` from the internet. The client has timeouts, retries for idempotent calls
  and a circuit breaker. When the target service runs in the same process (`SERVICE=all`), the
  call is dispatched in-process (`app.inject`), so local dev needs no extra setup.
- **Events:** a service writes an event to its own `outbox_events` table in the same transaction
  as the change; a relay publishes it to a Redis stream; consumers read with a consumer group and
  record handled ids in their own `inbox_events` table (exactly-once effect, at-least-once
  delivery). Examples: `user.registered`, `user.deleted`, `accounts.assets_changed`,
  `accounts.transactions_ingested`.
- **Cross-cutting calls:**
  - Entitlements (plan checks and quota use) are an API on `commerce`. Plan lookups are cached
    briefly. Quota consumption fails closed.
  - Audit is an append-only `platform.audit_logs` that every service may INSERT into, in its own
    transaction.

## Schemas and compatibility views (M2)

Migration 056 is generated from `ownership.ts` by `scripts/genSchemaMove.ts` (rerun it, do not edit
the SQL). After it, a table lives in the schema of its owner (`identity.users`,
`accounts.canonical_assets`, `platform.audit_logs`, ...). `_migrations_tracker`, the gateway's tables
and the three tables no code uses (`backup_codes`, `health_check_results`, `unclaimed_assets`) stay
in `public`.

- **Search path.** Every connection uses `identity, accounts, spend, legacy, family, commerce,
  platform, public` (`SEARCH_PATH` in `ownership.ts`), so unqualified SQL in the services keeps
  working and resolves to the real tables. The backend pool sends it as a startup option
  (`PG_SEARCH_PATH_MODE=query` sets it with a query instead, for a pooler that rejects startup
  options; `off` relies on the database default that 056 also sets). The agent worker sends the same
  option. A role-level `search_path` setting would override the database default but not the option.
- **Compatibility views (temporary, dropped in M7).** `public.<table>` is a `security_invoker`
  view `SELECT * FROM <schema>.<table>` carrying the table's old SELECT/INSERT/UPDATE/DELETE
  grants, so connections opened before the migration (`search_path = public`, the old revision
  during a zero-downtime deploy) still work. Checked through the views: `INSERT ... RETURNING`,
  `ON CONFLICT (...) DO UPDATE / DO NOTHING`, `SELECT ... FOR UPDATE SKIP LOCKED`,
  `UPDATE/DELETE ... RETURNING`, `UPDATE ... FROM`, CTEs, serial defaults, row triggers and RLS.
  Not supported through a view: `ON CONFLICT ON CONSTRAINT <name>` and `TRUNCATE` (the code uses
  neither). The views are a frozen column list: a later migration that changes the type of, or
  drops, a column of a moved table must `DROP VIEW public.<table>` first, and may recreate it.
- **New tables are schema-qualified.** An unqualified `CREATE TABLE` would land in `identity` (the
  first schema of the path), and `CREATE TABLE IF NOT EXISTS x` would not even see an existing
  `public.x`. A test fails on an unqualified `CREATE TABLE` in any migration numbered 056 or later,
  and on a table that is not in its owner's schema in the connected database. Runtime SQL that names
  a bookkeeping table qualifies it too (`public._migrations_tracker` in `migrate_azure.js`).
- **Grants (059, M7 part B).** A login that is a member of `svc_<service>` reaches only: USAGE and
  ALL on its own schema's tables, views and sequences (and on future ones the migration owner
  creates); USAGE on schema `public`, on its enum/domain types and EXECUTE on the public trigger
  functions its tables use; `INSERT` plus `SELECT (id)` on `platform.audit_logs` (the models
  `INSERT ... RETURNING id`), and whole-table `SELECT` there for `identity` (log viewer, activity
  feed) and `accounts` (`/api/reports/audit-log`); no UPDATE/DELETE on it. Everything on the other
  services' schemas, `b2b`, `b2b_legacy` and the public tables is revoked. The exception for
  `svc_identity` DELETE on `public.b2b_user_consents` (the erasure saga) was removed by migration 060 (M8). The isolation RLS
  policies key on `app.current_user_id`, which no service sets (the app has always bypassed them as
  table owner), so 059 adds a permissive `svc_<service>_access` policy (USING true) per RLS table
  for the service role; a migration that enables RLS on a service table must add the same (a test
  checks it). The agent worker is part of `accounts`: all its tables are covered by `svc_accounts`.
- **Logins (operator step).** `npm run db:service-logins -- --print|--apply` creates
  `svc_<service>_login` (LOGIN, IN ROLE svc_<service>, no superuser/createrole/createdb/bypassrls)
  with the password from `SVC_<SERVICE>_DB_PASSWORD`, sent as a SCRAM verifier and never echoed.
  The all-in-one process keeps the owner login. `SPLIT_SERVICE_DB_LOGINS=1` makes the local
  supervisor give each API service and job group its own login (the edge gets no database URL).
- **Dropping the compatibility views (operator step, not a migration).** A numbered migration that
  dropped them would break 056's zero-downtime promise whenever 056 and the drop shipped in one
  deploy. So: after the first deploy of the release containing 056 has fully rolled out (no old
  revision serving), run `npm run db:drop-compat-views -- --dry-run`, then `-- --apply`. It drops
  the 85 `public.<table>` views and `public.user_current_plan` only where the real table exists
  in its owner's schema and 056-058 are recorded in `public._migrations_tracker`; it is
  idempotent. `-- --restore` recreates them exactly as 056 did, so the step is reversible.

## Ratchet

`tests/runtime/dataOwnership.test.ts` scans `src/` for SQL table references and imports. It fails
on:

- any **new** cross-service access, meaning a file of service A that touches a table of service B
  or imports service B's code;
- shared-kit code that touches a domain table.

Existing violations are listed in `src/platform/ownershipBaseline.json`. The test also fails when a
listed violation no longer exists, so the list can only shrink. Each phase below removes
violations, and a service is finished when it has none. At that point its login is switched to its
own schema, which enforces the boundary in the database.

## Phases

| Phase | Scope |
|---|---|
| M1 | Foundation, no behaviour change: ownership map and ratchet test; internal service tokens, `/internal` route guard, service client with in-process dispatch; outbox/relay/inbox event bus; migration 055 creating the service schemas, the outbox/inbox tables and the group roles (rollback script) |
| M2 (done) | Migration 056 moves each table into its owner's schema (`ALTER TABLE ... SET SCHEMA`, metadata only, rollback moves them back; 85 tables: identity 8, accounts 27, spend 8, legacy 18, family 9, commerce 14, platform 1) and leaves a temporary compatibility view `public.<table>` for each, so the previous revision keeps working during a deploy. Every connection sets `search_path` to all service schemas, then `public` (backend pool startup option, agent worker pool, database default). Gateway legacy routes and checks use schema-qualified names. See "Schemas and compatibility views" |
| M3 (done) | `identity`: internal API for user contacts (encrypted as stored), identifiers (allowlisted callers), two-factor status, step-up verification; other services stop reading `users`, sessions and two-factor tables. Account deletion is a saga (migration 057): `identity.user_erasure_requested` in FK-derived stages, each service erases its own rows and acknowledges, identity deletes the user last |
| M4 (done) | `commerce`: entitlements API (plan, feature, atomic quota) in `src/platform/entitlements.ts` replaces every non-commerce `planEnforcer` import (commerce unreachable = 503, never 402); migration 058 gives commerce its own `commerce.user_current_plan`; loan scoring reads its inputs through accounts (golden-tested, scores unchanged) |
| M5 (done) | `accounts`: assets, AA transactions, alerts (create + deliver per preferences) and agent-run APIs; the notification feed gets each card from the owning service (`/internal/<svc>/users/:id/feed`), every source degrading on its own |
| M6 (done) | `spend`, `legacy` and `family` decoupled (nominee tasks, wills, net flow, unclaimed findings via internal APIs; the agent worker signs its own service token). Moving each job into a job group of the service that owns its data was folded into M7 part A (done) |
| M7 (part A done: bundles and images; part B done: migration 059 grants, service-logins script, compatibility-view drop script) | One bundle and one image per service (part A, below; decided: one package, not workspaces), compose and edge updated, each service's login restricted to its schema, and the public compatibility views from M2 dropped (migration with rollback) |
| M8 (gateway part and Google Cloud deployment part done) | The gateway reads no backend table and owns its erasure: see "M8 gateway part" below. Deployment part (done, written without access to a cloud project, so not yet run): `TOPOLOGY=all|split` in `deploy/gcp/` (setup.sh, names.sh, push-secrets.sh) and `DEPLOY_TOPOLOGY` in `gcp-deploy.yml`: six internal Cloud Run services, six job-group worker pools, `assetmap-api` as the edge, per-service database logins, per-service images, `/internal/*` blocked at the load balancer in both modes, the agent worker reaching the internal API, and a `drop_compat_views` dispatch input. Remaining: run it once for real and confirm the Direct VPC egress / internal ingress assumption (README: Verify), per-service runtime service accounts, the gateway's deployment (still not deployed), and dropping the compatibility views after 056 has rolled out.

Each phase: tests and `npm run verify:split` pass, rollback scripts for every migration, a
commit only when asked.

## Not changing

- The public API (`/api/*`) and the frontend.
- One Postgres server and one Redis.
- `npm run dev` stays a single process (`SERVICE=all`) until M7, and after M7 a dev supervisor
  starts the services.

## M7 part A: one bundle and image per service

Decision (2026-12-07): the services stay in one package; "own package" means one bundle/image per
service holding only that service's code plus the shared kit. Done: a code catalog per service
(`src/runtime/services/<service>.ts`, owned by that service), entries `src/entry/<service>.ts` and
`edge.ts`, `npm run build:services` (esbuild, `dist/services/<name>.js`), a test that every
bundled source is the service's, kit or platform (and the edge has no service code), job groups
regrouped so each holds one service's jobs (`identity-sweepers`, `land-sync`, `accounts-jobs`,
`spend-jobs`, `legacy-jobs`, `family-jobs`), `backend/Dockerfile.services` (`ARG SERVICE`),
`docker-compose.split.yml` building one image per service, and `SPLIT_USE_BUNDLES=1` /
`npm run verify:split:bundles`. Details: `service-architecture.md`, "One bundle per service".
The all-in-one `backend/Dockerfile` and `dist/index.js` are unchanged.

## Account deletion saga (M3 part B)

`POST /api/auth/user/delete` no longer deletes other services' rows. One identity transaction sets `users.deletion_requested_at`, clears sessions, inserts `identity.user_erasures` (the saga state: stage, pending services, last_error, no PII) and publishes `identity.user_erasure_requested {userId, stage, services}`; login/token issue then refuse the user and the response is the same 200 envelope as before (the frontend only checks success). Each service's eraser (`<service>/userErasure.ts`, consumer `user-erasure`, `startFrom: '0'`) deletes only its own tables, its Redis keys and files, and publishes `<service>.user_data_erased {userId, stage}` in the same transaction. Identity consumes those, runs the next stage, and after the last one deletes its own rows and the user row and publishes `identity.user_deleted`. Stages come from the cross-service foreign keys (`family` and `spend` reference `accounts.canonical_assets`): stage 1 `legacy, family, commerce, spend`, stage 2 `accounts` (documented in `src/platform/erasure.ts`, checked against the live schema by `tests/runtime/userErasure.test.ts`). A failing eraser is redelivered (every 20 s, up to 15 times) and reports `<service>.user_erasure_failed`, which identity stores in `last_error`; the `erasure-reconciler` job (housekeeping group, every 5 min) republishes a stage with no progress for 10 minutes (`ERASURE_STALL_MINUTES`). `npm run erasure:status [-- --minutes N | <userId>]` lists incomplete erasures. Without Redis the request runs the erasers in the same process before returning. `b2b_user_consents` (gateway-owned, no FK) is deleted by the gateway itself since M8 (see "M8 gateway part").

## M8 gateway part: the gateway stops reading backend tables

**Legacy `/b2b/v1` transforms.** `b2b_gateway/src/b2b/transforms/*` used to query `accounts.*`, `commerce.loan_scorecards` and `identity.users` directly. They now take a `PartnerDataSource` (`b2b_gateway/src/internal/backendClient.ts`) whose default is `BackendClient`: each call signs a 60 s HS256 service token (`iss = gateway`, `aud` = the owning service, `sub` = the user; `internal/serviceToken.ts`, same format as the agent worker's) and calls the owner's internal route. The routes run the exact SQL the gateway used to run (column lists, filters, ordering), served to the `gateway` caller only (`PARTNER_DATA_CALLERS`, 403 for every other service), values as pg returns them (bigint/numeric as strings, DATE columns as `YYYY-MM-DD` text which the client turns back into the local-midnight `Date` pg would have returned, so the partner JSON is unchanged). Encrypted columns, account numbers, nominee names and narrations never leave; nothing in the gateway decrypts backend data.

| Transform | Read before | Read now |
| --- | --- | --- |
| law firm | `accounts.canonical_assets`, `identity.users` (aadhaar/pan present) | accounts `GET /users/:id/partner/assets?view=estate`; identity `GET /users/:id/identifier-presence` (booleans only) |
| wealth manager | `accounts.canonical_assets`, `networth_monthly`, `insurance_gap_analysis` | accounts `.../partner/assets?view=portfolio`, `.../partner/networth-history`, `.../partner/insurance-gap` |
| NBFC | `commerce.loan_scorecards` | commerce `GET /users/:id/loan-scorecards/:scorecardId` |
| insurance | `accounts.canonical_assets`, `insurance_gap_analysis`, `insurance_policies` | accounts `.../partner/assets?view=insurance`, `.../partner/insurance-gap`, `.../partner/insurance-policies` |
| HR / payroll | `accounts.transactions` (salary aggregate), `accounts.canonical_assets` | accounts `.../partner/salary-credits` (the aggregate stays inside accounts), `.../partner/assets?view=payroll` |

The gateway's `platform.audit_logs` INSERT (`services/auditLogger.ts`) stays (every service may insert). The insurance transform's policy query selected `has_nominee`, a column `insurance_policies` does not have, so that endpoint failed with a 500 before; accounts now derives it as `nominee_name_enc IS NOT NULL` (the only behaviour change; the name never leaves). Golden evidence: `b2b_gateway/src/b2b/fixtures/transformGolden.json` holds the partner JSON captured from the ORIGINAL direct-SQL code (a fixture user with 19 assets, 26 net-worth months, two gap analyses, four policies, salary transactions and a scorecard, plus an empty user) and the rows it read; `transformGolden.test.ts` replays them through the new code, directly and over HTTP through the real client, and requires equality. The backend test `tests/services/partnerInternalApi.test.ts` checks each route against the old SQL, the allowlist and the shapes.

**Erasure.** Only the gateway ever wrote `public.b2b_user_consents` (`b2b_gateway/src/routes/b2b.ts`); the backend only deleted it in `identity/userErasure.ts`. That delete is gone, and migration 060 (+ rollback) revokes the `svc_identity` SELECT (user_id) / DELETE grant from 059, so the ownership baseline is empty and identity has no privilege on the table (asserted in `tests/runtime/serviceRoles.test.ts`). In the gateway's worker role (`--role=worker`, and `all`): `src/workers/userErasure.ts` consumes the Redis stream `events:identity.user_erasure_requested` with its own group `gateway.user-erasure` (created at `0`, blocking reads on a duplicate connection, `XPENDING` + `XCLAIM` redelivery after 30 s, acknowledged and logged after 10 failed deliveries, malformed events acknowledged) and runs an idempotent `DELETE ... WHERE user_id = $1` (the event comes once per saga stage; repeats delete nothing). Logs carry event ids and counts, never user ids. Because the gateway is not deployed in production yet and streams are trimmed, `src/workers/orphanConsents.ts` also sweeps at startup and every `CONSENT_ORPHAN_SWEEP_MINUTES` (default 360): it pages through the distinct `user_id`s (200 at a time), asks identity `POST /internal/identity/users/exists {ids}` (caller `gateway`, at most 500 ids, answers ids only) and deletes the rows of ids identity does not know. A failed or malformed answer (including an unconfigured link) deletes nothing. Config: `INTERNAL_SERVICE_SECRET`, `BACKEND_INTERNAL_URL` or `SERVICE_URL_<IDENTITY|ACCOUNTS|COMMERCE>`, `CONSENT_ORPHAN_SWEEP_MINUTES` (all in `b2b_gateway/.env.example`).
