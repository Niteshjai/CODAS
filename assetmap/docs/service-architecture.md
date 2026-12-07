# Service architecture: one codebase, many processes

## Why

The consumer backend used to be one process: `src/index.ts` registered all 26 route modules and
started all 11 background jobs. Any crash, import error, memory leak or event-loop block in one
area (a slow land-registry lookup, a runaway spend analysis, a bad deploy of one route file) took
down every feature and every job.

Now the same codebase runs as separate processes, sharing one Postgres and one Redis:

- one process per **API service** (a group of related URL prefixes),
- one process per **job group** (a group of cron jobs / queue workers),
- an **edge** router in front, so the frontend still calls one origin (`/api/*`).

A crash, hang or overload in one process only affects its own routes or jobs. The edge answers a
dead service's routes with a fast `503` JSON envelope, and the other services keep working.

`npm run dev` is unchanged: `SERVICE` unset means `all`, the old single process.

## Topology

The source of truth is `assetmap/backend/src/runtime/serviceMap.ts` (prefixes, ports, pool sizes);
`src/runtime/services/<service>.ts` binds each service and its jobs to its code (see "One bundle per service").

### API services

| Service | Port | Prefixes | PG pool |
|---|---|---|---|
| `identity` | 3101 | `/api/auth`, `/api/2fa`, `/api/settings`, `/api/logs` | 6 |
| `accounts` | 3102 | `/api/consent`, `/api/assets` (assets and land), `/api/insurance`, `/api/manual`, `/api/reports`, `/api/engagement`, `/api/notifications`, `/api/agent` | 8 |
| `spend` | 3103 | `/api/spend` | 6 |
| `legacy` | 3104 | `/api/estate`, `/api/documents`, `/api/will`, `/api/nominee`, `/api/recovery`, `/api/unclaimed` | 6 |
| `family` | 3105 | `/api/family`, `/api/ancestral` | 4 |
| `commerce` | 3106 | `/api/plans` (incl. the Razorpay webhook), `/api/support`, `/api/loan`, `/api/scoring`, `/api/admin` (incl. `/api/admin/billing/*` and `POST /api/admin/run-migration`) | 4 |

### Job groups

Every group holds jobs of exactly one service (`JobGroup.service` in `serviceMap.ts`; a test checks
that the module implementing each job is owned by the group's service). A service's jobs are
split into several groups only for an isolation reason.

| Group | Service | Health port | Jobs | PG pool |
|---|---|---|---|---|
| `identity-sweepers` | identity | 3201 | two-factor-sweeper, erasure-reconciler | 2 |
| `land-sync` | accounts | 3202 | land-sync (paid external lookups, kept alone so its failures and cost stay separate) | 3 |
| `accounts-jobs` | accounts | 3203 | asset-change (SMS/email/push alerts), net-worth-snapshot | 3 |
| `spend-jobs` | spend | 3204 | spend-alerts, classifier queue worker (AI) | 3 |
| `legacy-jobs` | legacy | 3205 | status-sweeper, nominee-verification (alerts), unclaimed-sync | 3 |
| `family-jobs` | family | 3206 | family-snapshot, ancestral-search queue worker | 3 |

`commerce` has no background jobs.

### Edge

`SERVICE=edge`, port 3000 (the address the frontend already uses). Routes `/api/*` to the owning
service by longest prefix (`ownerOf()` in `serviceMap.ts`), using `SERVICE_URL_<NAME>` variables
(`SERVICE_URL_IDENTITY=http://127.0.0.1:3101`, ...). Code: `src/edge/`.

## How to run

```bash
cd assetmap/backend

npm run dev                    # everything in one process, exactly as before
npm run dev:split              # supervisor: 6 API services + 6 job groups + edge (tsx)
npm run start:split            # same from dist/ (after npm run build)
npm run build:services         # one esbuild bundle per service: dist/services/<name>.js
SPLIT_USE_BUNDLES=1 npm run dev:split   # the supervisor runs those bundles (after build:services)
npm run verify:split:bundles   # verify:split on the bundles
npm run verify:split           # starts the topology and checks isolation (see below)

# One role on its own
SERVICE=api:spend npx tsx --env-file=.env src/index.ts
npx tsx --env-file=.env src/index.ts --service=jobs:spend-jobs   # Windows-friendly form
```

`SERVICE` values: `all` (default), `edge`, `api:<name>`, `jobs:<group>`. An unknown value stops
the process with the list of valid ones.

Role behaviour:

- `all`: every route; every job when `RUN_BACKGROUND_JOBS=true`; `PORT` default 3000.
- `api:<name>`: that service's routes only, on `PORT` (default: its port above). Never starts jobs.
- `jobs:<group>`: that group's jobs plus a small health server on `PORT` (default: its port above)
  with `/health/live` and `/health` (database and Redis). `RUN_BACKGROUND_JOBS=false` is still a
  kill switch: the process stays up and says so in the log, but starts no jobs.
- `edge`: the router.

Supervisor options (env): `SPLIT_SERVICES=identity,accounts`, `SPLIT_JOBS=spend-jobs,land-sync` (or
`none`), `SPLIT_EDGE=false`. Each child gets `SERVICE`, `PORT` and `PG_POOL_MAX` from the service
map (overriding any `PG_POOL_MAX` in `.env`), and the edge gets `SERVICE_URL_*`. A crashed child is
restarted with exponential backoff (1 s doubling to 30 s; reset after 30 s of uptime). Output is
prefixed with the child's name. Ctrl+C / SIGTERM stops all children gracefully.

`npm run verify:split` starts the supervisor topology (or attaches with `VERIFY_ATTACH=1`, which
skips the kill phases) and checks: every health endpoint; a representative route of each service
through the edge; killing the family service gives a fast 503 JSON envelope at the edge while the
other services still answer, then recovery; killing the spend job group (spend-alerts + classifier) leaves every API
service unaffected, then recovery. It prints a PASS/FAIL table and exits non-zero on failure.

With Docker, layer the split file on the main compose file. Its `backend` service becomes the edge on
port 3000 and every API service and job group gets its own container, built per service from
`backend/Dockerfile.services` (see "One bundle per service"), with the ports and pool sizes above. One crashing container only affects its own routes or jobs:

```bash
cd assetmap
docker compose -f docker-compose.yml -f docker-compose.split.yml up -d
```

Logs: each role logs with `service: assetmap-backend:<role>` and writes errors to
`logs/backend-error-<role>.log` (`all` keeps `logs/backend-error.log`).

## What had to change besides the split

1. **Queue producers.** The BullMQ queues for `transaction-classifier` and `ancestral-search` were
   created only inside `startClassifierWorker()` / `startAncestralSearchWorker()`. An API-only
   process called `.add` on `undefined`: spend analyse/reclassify and ancestral search returned
   500 (the latter after inserting the search row and charging quota), and
   `enqueueSpendAnalysis` silently dropped work. Producers now live in `src/workers/queues.ts`,
   are created lazily on first use, closed on shutdown, and the workers consume the same queue
   names.
2. **Distributed job lock.** None of the cron jobs had one. `src/runtime/jobLock.ts` adds
   `runExclusive(name, ttlMs, fn)` (Redis `SET NX PX`, token-checked release, heartbeat while
   running, falls back to running locally with a log line when Redis is not in use or errors) and
   `cronExclusive()`, which wraps every cron handler (land-sync, asset-change, net-worth snapshot
   including its run-on-start, nominee-verification, status-sweeper, family-snapshot,
   two-factor-sweeper, spend-alerts). A 2 minute cooldown after a run stops a second replica whose
   tick fires slightly later from running the job again. `unclaimed-sync` already used
   `FOR UPDATE SKIP LOCKED`, and BullMQ workers are safe across replicas, so both are unchanged.
3. **Per-user spend analysis serialisation.** `runSpendAnalysis` serialised runs per user with an
   in-process Map, which no longer covers the inline `/analyze` (spend service) versus the queued
   job (spend-jobs group). A second caller still waits for the first (as before), now through a
   Redis lock `spend-analysis:<userId>` (`runSerialised`: waits up to 10 minutes, heartbeat-extended
   while the holder runs, expires after 5 minutes if the holder dies). The in-process chain remains
   as the first gate and the only one when Redis is not in use.
4. **Shared AI health.** `aiHealth` was in-memory, so Claude failures in the spend-jobs group were
   invisible to the spend API. Success and failure timestamps are now also written to Redis
   (`ai:health:last_failure`, 15 minute TTL; `ai:health:last_success`, 24 h) and `status()` takes
   the newest of local and shared state. `status()` is now async; the readers were adapted.

## Connection budget

Sum of `PG_POOL_MAX` over the split topology: API services 6+8+6+6+4+4 = 34, job groups
2+3+3+3+3+3 = 17, edge 0 (no database): **51 connections** per full set. Keep
`replicas x 51` plus the agent worker and the B2B gateway under about 80% of Postgres
`max_connections` (default 100; managed Postgres usually allows more, and a pooler such as
PgBouncer is the next step). The all-in-one process used `PG_POOL_MAX` (default 20) once; the split
costs more connections in total, bought with isolation. Tune the sizes in `serviceMap.ts`. Setting
`PG_POOL_MAX` explicitly in the environment of a single role overrides its map value (the
supervisor always uses the map).

## One bundle per service (M7 part A)

The services stay in this one package (one `package.json`, one `src/` tree); "its own package"
is realised as one **bundle and image per service** that contains only that service's code plus
the shared kit.

- **Catalog per service.** `src/runtime/services/<service>.ts` exports a `ServiceCatalog`: lazy route
  modules, internal-route registrars, event consumers, job starters (each with the `module` that
  implements it) and, for identity, the MOCK_MODE startup hook. The file is listed under its
  service in `MODULE_OWNERS`, so the ownership ratchet treats it as that service's code (it may import
  only that service's code and the kit). `src/runtime/registry.ts` (kit) is what `httpApp.ts` and
  `processes.ts` ask: `registerCatalog()`, `registerServiceRoutes()`, `eventSubscriptions()`,
  `startJobs()`. `src/runtime/catalog.ts` registers all six and re-exports the merged tables
  (`API_ROUTE_MODULES`, `JOB_STARTERS`, ...) for `index.ts` (all-in-one, tsx, dist) and the tests.
- **Entries.** `src/entry/<service>.ts` registers that one catalog and calls `bootService()`
  (`entry/serviceBoot.ts`): the same startup as `index.ts` (telemetry, `.env`, role, pool size), but
  it refuses roles of other services. `src/entry/edge.ts` imports no service code and not even the
  database layer.
- **Build.** `npm run build:services` (`scripts/buildServices.ts`, esbuild: CJS, node22,
  `packages: external`, source maps, metafile) writes `dist/services/<name>.js` for identity,
  accounts, spend, legacy, family, commerce and edge. `npm run build` (tsc, `dist/index.js`) is
  unchanged. Sizes (before node_modules): identity 251 KB, accounts 467 KB, spend 289 KB, legacy
  328 KB, family 228 KB, commerce 217 KB, edge 23 KB.
- **Enforcement.** `tests/runtime/serviceBundles.test.ts` builds every bundle in memory and fails if a
  bundled `src/` file is owned by another service (kit and platform are allowed), if a service bundle
  contains the composite catalog or another service's catalog, or if the edge bundle contains
  any service code, routes or the database layer.
- **Roles.** `node dist/services/accounts.js` runs `api:accounts`; `SERVICE=jobs:land-sync node
  dist/services/accounts.js` runs one of its job groups; `--healthcheck` makes the bundle probe its own
  health URL (used by the image HEALTHCHECK). `SPLIT_USE_BUNDLES=1` (or `npm run verify:split:bundles`)
  makes the supervisor run the bundles instead of tsx.
- **Disk resources.** The only file the code reads relative to its own location is the migration of
  `POST /api/admin/run-migration` (commerce). `runtime/resources.ts` finds it in `src/db/migrations`
  (tsx) or `dist/db/migrations` (tsc and bundles); the commerce image copies it there. Other disk use is
  independent of the build layout: `.uploads/` (documents without a bucket) is `/app/.uploads` in
  every layout, and the UIDAI certificate is read from `./certs` in the working directory (not shipped
  in any image today).
- **Images.** `backend/Dockerfile.services` (`--build-arg SERVICE=<name>`, context filtered by
  `Dockerfile.services.dockerignore`): builder (npm ci, esbuild) -> production `node_modules` -> runner
  with only `dist/services/<name>.js(.map)`, non-root, HEALTHCHECK, `CMD node dist/services/<name>.js`.
  `docker-compose.split.yml` builds one image per service and runs the API and that service's job groups
  from it as separate containers (`SERVICE=jobs:<group>`).
- **Behaviour differences from the all-in-one process.** The in-process account-deletion fallback (no
  Redis) can erase only services whose code the process holds; a split deployment needs Redis for the
  saga, as before in practice. Only the identity bundle ensures the MOCK_MODE user exists, so start
  identity first in a MOCK_MODE split run.

## What is still shared

- **Postgres and Redis.** An outage of either still affects everything; the health endpoints show
  it. Isolation covers code and load, not the datastores.
- **The edge** is a single entry point. Run at least two replicas behind the platform load
  balancer; it is small and stateless.
- Job groups share Redis for locks and queues; a Redis outage makes `runExclusive` fall back to
  running locally (possible duplicate runs only if replicas are running).

## Database logins and the compatibility views

Migration 059 completes the `svc_<service>` group roles so that a login in one of them reaches
only its own schema (plus `platform.audit_logs`, the shared enums and trigger functions in
`public`). Operators create the logins; no password is in a migration:

```bash
cd assetmap/backend
npm run db:service-logins -- --print                     # connection-string templates, no passwords
# with SVC_IDENTITY_DB_PASSWORD, SVC_ACCOUNTS_DB_PASSWORD, ... (all six) in the environment and an
# admin DATABASE_URL:
npm run db:service-logins -- --apply [--services identity,spend]
SPLIT_SERVICE_DB_LOGINS=1 npm run verify:split           # each child under its own login
```

In production give each service's container `DATABASE_URL=postgresql://svc_<service>_login:...`
(from its own secret) and the agent worker the `accounts` login; the all-in-one process and the
migration runner keep the owner login. Re-running `--apply` rotates a password.

The temporary `public` compatibility views from migration 056 (and `public.user_current_plan`)
are dropped by an operator step once the release containing 056 has **fully rolled out and no old
revision is serving**: `npm run db:drop-compat-views -- --dry-run`, then `-- --apply`
(`-- --restore` undoes it). Until then a restricted login is denied on them (permission denied),
so only the owner login and old revisions use them.

## What production needs

- One container (or App Service / Container App / Cloud Run service) per role. Each role runs the image
  of its service (`Dockerfile.services`, `--build-arg SERVICE=<name>`); the API and the service's job
  groups share that image and are selected with `SERVICE=...` (unset = the API). The all-in-one image
  (`Dockerfile`, `dist/index.js`) still works for `SERVICE=all` and any role. Give each its own `PG_POOL_MAX` (or leave it unset to use the map), and expose the
  health paths: `/api/health/live` for API services and the edge, `/health/live` for job groups
  (the images have a HEALTHCHECK that does this).
- The **edge as the public origin** (the address `FRONTEND_URL` / the frontend's API base points
  to), with `SERVICE_URL_IDENTITY`, `SERVICE_URL_ACCOUNTS`, `SERVICE_URL_SPEND`,
  `SERVICE_URL_LEGACY`, `SERVICE_URL_FAMILY`, `SERVICE_URL_COMMERCE` set to the internal addresses
  of the services. API services should not be reachable publicly.
- **`TRUST_PROXY_HOPS`**: API services sit behind the edge, so they need one more hop than the edge.
  With the edge directly behind Azure's front end (edge = 1), set the API services to 2. The edge
  must forward `X-Forwarded-For`; otherwise rate limits and audit IPs see the edge's address.
- Job groups: `RUN_BACKGROUND_JOBS=true` for production, `false` for staging slots. Multiple
  replicas of a group are safe (cron locks, `SKIP LOCKED`, BullMQ), but one is enough.
- Webhooks (`/api/consent/callback` for Setu, `/api/plans/webhook/razorpay`) go through the edge to
  `accounts` and `commerce`, which keep their raw-body parsers.
- **Google Cloud (`deploy/gcp/`, M8 deployment part).** `TOPOLOGY=all` (default) runs the all-in-one
  backend as `assetmap-api`; `TOPOLOGY=split` (repo variable `DEPLOY_TOPOLOGY`) runs six `--ingress=internal`
  Cloud Run services `assetmap-svc-<name>`, six job-group worker pools `assetmap-jobs-<group>` and turns
  `assetmap-api` into the edge (`SERVICE=edge`, `SERVICE_URL_<NAME>` = the services' run.app URLs, no database),
  so the load balancer and DNS do not change. Each service and pool has its own database login
  (`DATABASE_URL_<SERVICE>` = `svc_<service>_login`, created by the workflow's migrate job with
  `db:service-logins`); the agent worker uses the accounts login. Services, edge and agent worker use Direct
  VPC egress `all-traffic` (+ Cloud NAT) so service-to-service calls count as internal; the edge has
  `TRUST_PROXY_HOPS=2` and the services 3. `/internal/*` is never routed by the load balancer in either mode
  (only `/api` and `/api/*` reach the backend). The workflow builds the per-service images and deploys
  services, then pools, then the edge; `drop_compat_views` is a manual input. Details and the switch
  procedure: `deploy/gcp/README.md`. The old Azure workflow is not used.
