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
`src/runtime/catalog.ts` binds each service and job to its code.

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

| Group | Health port | Jobs | PG pool |
|---|---|---|---|
| `housekeeping` | 3201 | status-sweeper, two-factor-sweeper, family-snapshot | 2 |
| `land-sync` | 3202 | land-sync (paid external lookups) | 3 |
| `alerts` | 3203 | asset-change, spend-alerts, nominee-verification (SMS/email/push) | 3 |
| `net-worth` | 3204 | net-worth-snapshot | 3 |
| `unclaimed` | 3205 | unclaimed-sync | 3 |
| `classifier` | 3206 | classifier queue worker | 3 |
| `ancestral` | 3207 | ancestral-search queue worker | 3 |

### Edge

`SERVICE=edge`, port 3000 (the address the frontend already uses). Routes `/api/*` to the owning
service by longest prefix (`ownerOf()` in `serviceMap.ts`), using `SERVICE_URL_<NAME>` variables
(`SERVICE_URL_IDENTITY=http://127.0.0.1:3101`, ...). Code: `src/edge/`.

## How to run

```bash
cd assetmap/backend

npm run dev                    # everything in one process, exactly as before
npm run dev:split              # supervisor: 6 API services + 7 job groups + edge (tsx)
npm run start:split            # same from dist/ (after npm run build)
npm run verify:split           # starts the topology and checks isolation (see below)

# One role on its own
SERVICE=api:spend npx tsx --env-file=.env src/index.ts
npx tsx --env-file=.env src/index.ts --service=jobs:alerts     # Windows-friendly form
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

Supervisor options (env): `SPLIT_SERVICES=identity,accounts`, `SPLIT_JOBS=alerts,classifier` (or
`none`), `SPLIT_EDGE=false`. Each child gets `SERVICE`, `PORT` and `PG_POOL_MAX` from the service
map (overriding any `PG_POOL_MAX` in `.env`), and the edge gets `SERVICE_URL_*`. A crashed child is
restarted with exponential backoff (1 s doubling to 30 s; reset after 30 s of uptime). Output is
prefixed with the child's name. Ctrl+C / SIGTERM stops all children gracefully.

`npm run verify:split` starts the supervisor topology (or attaches with `VERIFY_ATTACH=1`, which
skips the kill phases) and checks: every health endpoint; a representative route of each service
through the edge; killing the family service gives a fast 503 JSON envelope at the edge while the
other services still answer, then recovery; killing the classifier job group leaves every API
service unaffected, then recovery. It prints a PASS/FAIL table and exits non-zero on failure.

With Docker, layer the split file on the main compose file. Its `backend` service becomes the edge on
port 3000 and every API service and job group gets its own container from the same image, with
the ports and pool sizes above. One crashing container only affects its own routes or jobs:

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
   job (classifier group). A second caller still waits for the first (as before), now through a
   Redis lock `spend-analysis:<userId>` (`runSerialised`: waits up to 10 minutes, heartbeat-extended
   while the holder runs, expires after 5 minutes if the holder dies). The in-process chain remains
   as the first gate and the only one when Redis is not in use.
4. **Shared AI health.** `aiHealth` was in-memory, so Claude failures in the classifier group were
   invisible to the spend API. Success and failure timestamps are now also written to Redis
   (`ai:health:last_failure`, 15 minute TTL; `ai:health:last_success`, 24 h) and `status()` takes
   the newest of local and shared state. `status()` is now async; the readers were adapted.

## Connection budget

Sum of `PG_POOL_MAX` over the split topology: API services 6+8+6+6+4+4 = 34, job groups
2+3+3+3+3+3+3 = 20, edge 0 (no database): **54 connections** per full set. Keep
`replicas x 54` plus the agent worker and the B2B gateway under about 80% of Postgres
`max_connections` (default 100; managed Postgres usually allows more, and a pooler such as
PgBouncer is the next step). The all-in-one process used `PG_POOL_MAX` (default 20) once; the split
costs more connections in total, bought with isolation. Tune the sizes in `serviceMap.ts`. Setting
`PG_POOL_MAX` explicitly in the environment of a single role overrides its map value (the
supervisor always uses the map).

## What is still shared

- **Postgres and Redis.** An outage of either still affects everything; the health endpoints show
  it. Isolation covers code and load, not the datastores.
- **The edge** is a single entry point. Run at least two replicas behind the platform load
  balancer; it is small and stateless.
- Job groups share Redis for locks and queues; a Redis outage makes `runExclusive` fall back to
  running locally (possible duplicate runs only if replicas are running).

## What production needs

- One container (or App Service / Container App) per role, all from the same image, selected with
  `SERVICE=...`. Give each its own `PG_POOL_MAX` (or leave it unset to use the map), and expose the
  health paths: `/api/health/live` for API services, `/health/live` for job groups.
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
- CI (`azure-deploy.yml`) still ships the all-in-one backend image; deploying split roles is an
  infrastructure change (one app per role from the same image) not made here.
