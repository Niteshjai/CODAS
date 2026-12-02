# Load test results

Measured with `npm run loadtest` (`src/loadtest/run.ts`, autocannon) against a gateway started with
`npm start`. These are numbers from a developer laptop, recorded so regressions are visible and the
design targets in `docs/slo.md` can be checked. They are not production capacity figures.

## Setup

- **Machine:** AMD Ryzen 7 5800HS (16 threads), 15 GB RAM, Windows 11, Node 26.
- **Services:** local PostgreSQL 18 and Redis 5.0, on the same machine as the gateway and the load
  generator.
- **Gateway:** one process, `LOG_LEVEL=warn`, tenant pool of 10 connections, pack worker with 4
  slots.
- **Data:** a throwaway organisation with the seeded synthetic sandbox (14 personas, each with an
  active consent for every purpose); rate limits lifted for the run; sandbox key with every scope.
- **Load:** each synchronous scenario ran for 20 s with 10 concurrent keep-alive connections, and
  rotated across the 14 customers. Per-customer reads pass `purpose=wealth_advisory`, so each one
  checks consent, reads data, meters the call and appends a `data.accessed` audit event.
- **Asynchronous:** 40 lending assessments, requested one after another, then polled every 250 ms
  until they finished. The sandbox plan allows 100 assessments a month, a cap that cannot be lifted
  in sandbox.

## Results on a quiet machine (2 December 2026, 04:48 IST)

| Scenario | Req/s | p50 ms | p95 ms | p99 ms | Errors |
|---|--:|--:|--:|--:|--:|
| `GET /status` (cached, public) | 15,062 | 0 | 0 | 1 | 0 |
| `GET /v1/auth/check` (authentication pipeline only) | 3,932 | 2 | 5 | 8 | 0 |
| `GET /v1/customers?limit=50` ¹ | 1,024 | 9 | 12 | 14 | 0 |
| `GET /v1/customers/{id}/assets` | 448 | 14 | 30 | 48 | 0 |
| `GET /v1/customers/{id}/networth` | 601 | 15 | 23 | 32 | 0 |
| `GET /v1/customers/{id}/cashflow` | 437 | 22 | 35 | 42 | 0 |
| `GET /v1/customers/{id}/insurance-gaps` | 418 | 24 | 37 | 43 | 0 |

| Asynchronous | p50 | p95 | Max |
|---|--:|--:|--:|
| `POST /v1/customers/{id}/assessments` (202 response) | 8.8 ms | 11.6 ms | — |
| Assessment, request to `completed` (40/40 completed) | 0.78 s | 1.02 s | 1.03 s |

¹ Measured alone. In the full run this scenario hit the metering stall described below.

Percentiles above p90 are interpolated from autocannon's histogram (p95 between p90 and p97.5).

## Results on a busy machine (2 December 2026, 15:41 IST, after the fix)

This run used the same machine while it was at about 90% CPU from unrelated programs (an
installer, a 3D editor, IDEs). It is kept because it shows how the gateway behaves under CPU
starvation, not as a capacity figure.

| Scenario | Req/s | p50 ms | p95 ms | p99 ms | Errors |
|---|--:|--:|--:|--:|--:|
| `GET /status` | 1,552 | 5 | 12 | 17 | 0 |
| `GET /v1/auth/check` | 333 | 25 | 46 | 65 | 0 |
| `GET /v1/customers?limit=50` | 108 | 87 | 146 | 200 | 0 |
| `GET /v1/customers/{id}/assets` | 57 | 171 | 267 | 344 | 0 |
| `GET /v1/customers/{id}/networth` | 65 | 154 | 207 | 241 | 0 |
| `GET /v1/customers/{id}/cashflow` | 48 | 206 | 322 | 366 | 0 |
| `GET /v1/customers/{id}/insurance-gaps` | 35 | 279 | 408 | 473 | 0 |

Assessments: 40/40 completed; 202 response p95 219 ms; request to completion p50 3.9 s, p95 6.2 s.
A single request sent right after each burst answered within 100–190 ms.

## Against the design targets

| Target (`docs/slo.md`) | Quiet machine | Busy machine |
|---|---|---|
| Synchronous reads p95 < 300 ms | Met (12–37 ms) | Mostly met; cashflow 322 ms and insurance gaps 408 ms over |
| Writes p95 < 500 ms (assessment request) | Met (11.6 ms) | Met (219 ms) |
| Assessment, request to result, p95 < 60 s | Met (1.0 s) | Met (6.2 s) |
| `/status` p95 < 50 ms | Met | Met |

## What the load test found, and what changed

1. **API-call metering queued behind a single row lock.** Every authenticated call was metered in
   its own transaction after the response, and every call to the same operation updated the same
   `usage_daily` row. During a burst (about 4,000 req/s on `/v1/auth/check`), thousands of these
   writes queued in the 10-connection pool. The next requests waited up to 10 s for a connection
   and some timed out. The response had already gone out, so the client never slowed down.
   **Fix:** API calls are now counted in memory and written once a second as one upsert per
   organisation and environment, and again on shutdown (`src/billing/meter.ts`). After the fix the
   stall is gone. The trade-off is in ADR 0010: usage figures lag by up to a second, and a crash
   (not a graceful stop) can lose at most the last second of API-call counts, which only ever
   under-counts. Billable pack, token and vendor usage is still metered in its own transaction.
2. **Request logging is expensive at high rates.** At the default `info` level the gateway writes
   two log lines per request. Through a slow stdout pipe this delayed request handling by seconds.
   **Change:** a `LOG_LEVEL` setting (default `info`); use `warn` when log volume matters, and
   ship logs through a fast collector in production.
3. **Per-organisation write serialisation remains.** Audited reads append to the organisation's
   hash-chained audit log, which locks one chain-head row per organisation. That is by design
   (a gapless chain) and capped one organisation at about 400–600 audited reads/s here. If one
   institution needs more, the options are batching audit appends or separate chains per
   environment. That would be a design change for ADR 0002, not a tuning fix.

## Not covered yet

- Data push (`POST /v1/customers/{id}/data`): its cost depends on the payload, and it needs a
  realistic payload mix.
- Estate reports and webhook delivery throughput.
- Several organisations at once, to show the fair queue under contention, and more than one
  gateway process.
- A production-like setup: managed Postgres over the network, TLS, Redis 6.2 or newer.

Rerun on an idle machine with:

```bash
npm start            # in one terminal (LOG_LEVEL=warn recommended)
npm run loadtest     # DURATION, CONNECTIONS, ASYNC_COUNT, SCENARIOS and PROBE are optional
```
