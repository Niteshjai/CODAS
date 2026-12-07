# Microservices: schema per service

Status: in progress (M1 and M2 done: ownership ratchet, internal calls, event bus, migrations 055 and 056). Decided 2026-12-07: schema per service in one Postgres server, each
service its own package and deploy. Follows the process split in `service-architecture.md`.

## Goal

Each consumer-backend service owns its data and its code:

- its tables live in its own Postgres schema, and its database login can reach only that schema
  (plus `platform`, below), so another service cannot read or change them;
- other services get that data only through the owner's internal API (`/internal/*`) or from
  events the owner publishes;
- its code is its own package with its own image and deploy, and imports no other service's code,
  only the shared kit.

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
- **Grants.** Each `svc_<service>` role has ALL on its schema's tables and sequences (and on future
  ones); every service role may INSERT into `platform.audit_logs`, `svc_identity` may also read it.
  The login switch itself is M7.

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
| M3 | `identity`: user profile API and `user.registered` / `user.deleted` events; other services stop reading `users`, sessions and two-factor tables. Account deletion becomes a saga: identity publishes `user.deleted`, each service erases its own rows and acknowledges |
| M4 | `commerce`: entitlements API (plan, feature, quota) replaces direct `planEnforcer` table access; support, loans and scoring read assets through `accounts`. **Part A done**: `/internal/commerce/users/:id/{entitlements,usage}` (atomic `consume`, `record`, `release`), the kit client and preHandlers in `src/platform/entitlements.ts` (`requireFeature`, `checkLimit`, `recordUsage`, `consumeQuota`; commerce unreachable = 503, never 402), ancestral search consumes its quota through it, migration 058 gives commerce its own `commerce.user_current_plan` (no `users` join; no subscription row = free plan, resolved in `planEnforcer`; `public.user_current_plan` stays until M7), and a test checks that no view in a service schema reads another schema |
| M5 | `accounts`: assets API (canonical assets, transactions, nominee status, anomalies); notification feed built from events instead of reading other services' tables |
| M6 | `spend`, `legacy` and `family` decoupled; each job moves to the job group of the service that owns its data |
| M7 | Packages: npm workspaces under `assetmap/` (`packages/service-kit`, `services/<name>`), one image per service, compose and edge updated, each service's login restricted to its schema, and the public compatibility views from M2 dropped (migration with rollback) |
| M8 | CI: per-service build and deploy (Cloud Run, building on the Google Cloud move in `deploy/gcp/`), edge as the public origin, migrations per service; the gateway's legacy routes call `accounts` |

Each phase: tests and `npm run verify:split` pass, rollback scripts for every migration, a
commit only when asked.

## Not changing

- The public API (`/api/*`) and the frontend.
- One Postgres server and one Redis.
- `npm run dev` stays a single process (`SERVICE=all`) until M7, and after M7 a dev supervisor
  starts the services.

## Account deletion saga (M3 part B)

`POST /api/auth/user/delete` no longer deletes other services' rows. One identity transaction sets `users.deletion_requested_at`, clears sessions, inserts `identity.user_erasures` (the saga state: stage, pending services, last_error, no PII) and publishes `identity.user_erasure_requested {userId, stage, services}`; login/token issue then refuse the user and the response is the same 200 envelope as before (the frontend only checks success). Each service's eraser (`<service>/userErasure.ts`, consumer `user-erasure`, `startFrom: '0'`) deletes only its own tables, its Redis keys and files, and publishes `<service>.user_data_erased {userId, stage}` in the same transaction. Identity consumes those, runs the next stage, and after the last one deletes its own rows and the user row and publishes `identity.user_deleted`. Stages come from the cross-service foreign keys (`family` and `spend` reference `accounts.canonical_assets`): stage 1 `legacy, family, commerce, spend`, stage 2 `accounts` (documented in `src/platform/erasure.ts`, checked against the live schema by `tests/runtime/userErasure.test.ts`). A failing eraser is redelivered (every 20 s, up to 15 times) and reports `<service>.user_erasure_failed`, which identity stores in `last_error`; the `erasure-reconciler` job (housekeeping group, every 5 min) republishes a stage with no progress for 10 minutes (`ERASURE_STALL_MINUTES`). `npm run erasure:status [-- --minutes N | <userId>]` lists incomplete erasures. Without Redis the request runs the erasers in the same process before returning. `b2b_user_consents` (gateway-owned, no FK) is still deleted by identity: a baseline entry until phase M8.
