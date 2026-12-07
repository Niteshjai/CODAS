# ADR 0013: Process roles: partner API, admin console and workers run separately

- Status: accepted (2026-12-02)
- No migration. Builds on ADR 0002 (tenancy), 0008 (webhooks), 0010 (metering) and 0011 (console).

## Context

The gateway ran as one process: the partner API, the admin console API, the docs, the deletion
worker and the Postgres job worker (assessments, estate reports, webhook deliveries). A bug or load
spike in the console, or a worker busy with a large batch, could stall or crash the process that
partners depend on. The code is one codebase and should stay that way, but the parts need to be
startable, scalable and killable on their own.

## Decision

One entry point (`src/server.ts`), one role per process, chosen with `GATEWAY_ROLE` or a
`--role=<name>` argument (the argument wins; both work on Windows and Linux without extra
packages). The role table lives in `src/runtime/roles.ts`; an unknown value fails at startup.

| Role | Serves | Runs workers | Port (env, default) | Needs JWT_SECRET |
|---|---|---|---|---|
| `all` (default) | `/v1`, legacy `/b2b/v1`, `/admin/b2b`, `/api/b2b`, `/console`, `/docs`, health, `/status` | deletion + job queue | `GATEWAY_PORT` 3001 | yes |
| `api` | `/v1`, legacy routes, `/docs`, health, `/status` | no | `GATEWAY_PORT` 3001 | yes (legacy routes) |
| `console` | `/console`, health (no `/status`) | no | `CONSOLE_PORT` 3002 | no |
| `worker` | health only (`/health/live`, `/health`) | deletion worker (BullMQ, also the 15-minute sweep with key expiry and retention) and the Postgres fair job queue | `WORKER_HEALTH_PORT` 3003 | no |

npm scripts: `start:api`, `start:console`, `start:worker`; `start` and `dev` stay all-in-one.

`buildApp` takes `routes` (`'v1' | 'legacy' | 'console' | 'docs'`, default all) and `statusPage`
(default true). Cookies are registered only with `console`; `@fastify/jwt` and `app.pg` only with
`legacy`. Request context, error handling and the health checks are in every HTTP role. Job
processors are registered by importing `src/workers/processors.js` (from `buildApp`, so tests that
call `runNextJob` are unchanged, and from the worker). A worker without the processors would throw
"No processor" and never dead-letter a job, so that import is mandatory for any process running
`startPackWorker`.

### Shutdown order (every role, each step only if the piece exists)

1. flag set: `/health` and `/health/live` answer 503
2. `app.close()` (stop taking requests)
3. pack worker (waits up to 20 s for in-flight jobs and webhook deliveries)
4. deletion worker
5. deletion queue, if this process created one (the API creates it lazily to enqueue deletions)
6. `closeB2BPools()`: flushes the batched API-call meter, then closes the tenant and platform pools
7. main `pg` pool, then Redis (`quit`)

A 25 s force-exit stays above the 20 s pack-worker wait. Before this change shutdown never called
`closeB2BPools()`, so up to one second of API-call counts was lost on every deploy, and the tenant
and platform pools and Redis were never closed.

### Connection budget per process

Each process opens: the main pool (`pg` default, 10), the tenant pool (`B2B_PG_POOL_MAX`, default
10), the platform pool (3, lazily) and Redis connections (the shared client plus BullMQ's own for
the worker and queue). Budget about 23 Postgres connections per process at defaults, so three roles
need about 70 where the all-in-one process needed about 23. Lower `B2B_PG_POOL_MAX` on the console
and worker, which carry little concurrent load, and count every replica.

## Consequences

- A crash, memory leak or overload in the console cannot stop `/v1`; a worker busy with a large
  batch no longer competes with request handling for the event loop.
- `/status` lives on the `api` role. A dead worker does not fail `/health`; it shows as growing
  `job_queue` / `webhook_queue` backlog (advisory checks, and the `/status` components built on
  them). `npm run health-check` also probes `CONSOLE_URL` and `WORKER_HEALTH_URL` when set
  (advisory warnings, like `GATEWAY_URL`).
- Run exactly the roles you need: with `api` only, jobs, webhooks and deletions are not processed
  until a `worker` (or `all`) process runs. The load test needs one.
- Not isolated: all roles share Postgres and Redis, so a database or Redis outage still affects
  every role. This is process isolation, not infrastructure isolation.
- The legacy `/b2b/v1` routes stay on the `api` role until they are retired.
- The `worker` role (and `all`) also runs the account-erasure consumer and the orphan-consent sweep
  (`src/workers/userErasure.ts`, `orphanConsents.ts`): they delete the gateway-owned
  `b2b_user_consents` rows of erased users. The sweep needs the backend internal API
  (`INTERNAL_SERVICE_SECRET`, `BACKEND_INTERNAL_URL`); without it the sweep logs once and skips.
