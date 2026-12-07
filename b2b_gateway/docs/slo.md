# Reliability targets (design goals, not commitments)

These are the targets the gateway is designed and tested against. They are **not** a service-level
agreement: no availability or latency figure is promised to any institution until it is written
into a contract, backed by production monitoring that does not exist yet (see "Gaps"). Measurements
so far come from a developer machine (`docs/load-test-results.md`).

## Targets

| What | Target | Measured at | How it is checked today |
|---|---|---|---|
| Availability of the synchronous `/v1` API | 99.5% per calendar month (about 3.6 hours of downtime) | The gateway's `/health` endpoint | Not measured in production yet (no external probe) |
| Latency of synchronous reads (`GET` customers, holdings, net worth, cashflow, insurance gaps, consents) | p95 under 300 ms, p99 under 1 s | Inside the gateway (excludes the internet path to the client) | `npm run loadtest` |
| Latency of synchronous writes (create customer, record consent, request a pack) | p95 under 500 ms | Inside the gateway | `npm run loadtest` (request assessment) |
| Data push (`POST /v1/customers/{id}/data`) | p95 under 2 s for a typical payload (a few accounts, up to 1,000 transactions) | Inside the gateway | Not in the load test yet (payload-dependent) |
| Lending assessment, request to result | p95 under 60 s | `requestAssessment` → `getAssessment` reports `completed` | `npm run loadtest` (async section) |
| Estate report, request to result | p95 under 5 minutes | Same, for estate reports | Not load-tested yet |
| Webhook delivery, event to first attempt | p95 under 30 s | `webhook_deliveries.created_at` → first attempt | `webhook_queue` health check |
| Public status data (`GET /status`) | p95 under 50 ms (served from a 30-second cache) | Inside the gateway | `npm run loadtest` |

A job "starts promptly" when it is claimed within a minute of becoming ready. The `job_queue` and
`webhook_queue` health checks (`src/health/queueChecks.ts`) warn when the oldest ready job has
waited 5 minutes, the backlog reaches 5,000 ready jobs, or a job has been running longer than the
15-minute stale timeout, and fail at 30 minutes of waiting. `/status` shows a warning as
"degraded" and a failure as "outage" for the affected component only.

## Error budget

At 99.5%, the monthly budget is about 3.6 hours. Planned maintenance counts against it unless it is
announced to institutions in advance. Requests that fail with 4xx because of the caller (invalid
input, missing scope, rate limit) do not count; 5xx responses, timeouts and 503 during a failed
dependency do.

## Design choices that serve these targets

- **Fair queue.** Pack jobs and webhook deliveries are claimed round-robin across organisations
  (`b2b.claim_next_job`), so one institution's burst cannot starve the others.
- **Timeouts and circuit breakers** around external calls (LLM, webhooks): a slow dependency
  degrades one feature (deterministic narrative fallback, delayed delivery) instead of the API.
- **Asynchronous packs.** Assessments and estate reports return `202` immediately; results are
  fetched or delivered by webhook, so slow computations never hold an HTTP request.
- **Rate limits and quotas** per key and per organisation protect shared capacity.
- **Freshness metadata** on data responses tells clients how old the underlying data is, so stale
  data is visible rather than silent.

## Gaps (before any of this can become an SLA)

- No production deployment of the gateway yet, so nothing is measured in production.
- No external uptime probe, metrics exporter, dashboards or alerting; no on-call rota.
- One region, one database: no failover. Backup, restore and RTO/RPO targets are not defined
  (`docs/compliance/controls-mapping.md`, row 21).
- Load tests ran on a developer machine with local Postgres and Redis 5; production numbers will
  differ (network, managed database, TLS).
- Redis below 6.2 is reported by BullMQ as not recommended; production should use 6.2 or newer.
