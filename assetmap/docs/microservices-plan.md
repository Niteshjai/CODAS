# Microservices: schema per service

Status: in progress (M1 done: ownership ratchet, internal calls, event bus, migration 055). Decided 2026-12-07: schema per service in one Postgres server, each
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
| M2 | Migration 056 moves each table into its owner's schema (`ALTER TABLE ... SET SCHEMA`, metadata only, rollback moves them back). Each process sets `search_path`: all schemas for `SERVICE=all`, all schemas for a service until it is finished. Gateway and agent worker updated |
| M3 | `identity`: user profile API and `user.registered` / `user.deleted` events; other services stop reading `users`, sessions and two-factor tables. Account deletion becomes a saga: identity publishes `user.deleted`, each service erases its own rows and acknowledges |
| M4 | `commerce`: entitlements API (plan, feature, quota) replaces direct `planEnforcer` table access; support, loans and scoring read assets through `accounts` |
| M5 | `accounts`: assets API (canonical assets, transactions, nominee status, anomalies); notification feed built from events instead of reading other services' tables |
| M6 | `spend`, `legacy` and `family` decoupled; each job moves to the job group of the service that owns its data |
| M7 | Packages: npm workspaces under `assetmap/` (`packages/service-kit`, `services/<name>`), one image per service, compose and edge updated, and each service's login restricted to its schema |
| M8 | CI: per-service build and deploy (Cloud Run, building on the Google Cloud move in `deploy/gcp/`), edge as the public origin, migrations per service; the gateway's legacy routes call `accounts` |

Each phase: tests and `npm run verify:split` pass, rollback scripts for every migration, a
commit only when asked.

## Not changing

- The public API (`/api/*`) and the frontend.
- One Postgres server and one Redis.
- `npm run dev` stays a single process (`SERVICE=all`) until M7, and after M7 a dev supervisor
  starts the services.
