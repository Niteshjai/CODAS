# ADR 0012: Developer experience: docs site, Postman collection and SDKs (Phase 11)

- Status: accepted (2026-12-02)
- No migration.

## What was added

| Artifact | Path | Served or used as |
|---|---|---|
| Docs site | `docs/site/index.html` (generated, one self-contained file) | `GET /docs` and `GET /docs/` on the gateway |
| Guides | `docs/guides/*.md` (hand-written) | rendered into the site |
| Postman collection and sandbox environment | `postman/assetmap-gateway.postman_collection.json`, `postman/assetmap-sandbox.postman_environment.json` | import into Postman |
| TypeScript client | `sdk/typescript/src/index.ts` (generated); `package.json`, `tsconfig.json`, README by hand | `@assetmap/gateway-client`, zero dependencies |
| Python client | `sdk/python/assetmap_gateway/{__init__,client}.py` (generated); `pyproject.toml`, README by hand | standard library only, Python 3.9+ |

## Generator and drift check

`src/dx/generate.ts` builds the real app (`buildApp`, throwaway JWT secret, no logger), fetches
`GET /v1/openapi.json` with `app.inject`, and derives every artifact from that document plus the
guides. Nothing is copied by hand. Output is deterministic (no timestamps, stable ordering).

- `npm run dx:generate` writes the files; `npm run dx:check` exits 1 and lists files that differ.
- `src/dx/dx.test.ts` runs the same comparison, so a route, schema or guide change that is not
  followed by `npm run dx:generate` fails `npm test`. Commit the regenerated files with the change.
- The test also checks that every operation is in the Postman collection, both clients and the docs
  reference, and exercises both clients against the real app on an ephemeral port (the Python client
  only when `python3` or `python` is on PATH; otherwise the test is skipped with a message).

## Content decisions

- Guides cover quickstart, authentication, consent flow (ASCII sequence diagram), errors, webhooks and
  packs. The error table is generated from the `ApiError` codes found in `src/` (console-only codes are
  left out); a test fails when a code has no documented meaning in `src/dx/errorCodes.ts`.
- Pack sample responses come from the real pack functions (`computeLendingAssessment`,
  `computeEstateReport`, `computeWealthSummary`) run offline on deterministic sandbox personas
  (`src/dx/samples.ts`): the persona's ingest payload goes through the same parsers as the ingest
  pipeline, minus the database and keyed hashes. Narratives are the template text. Long arrays are
  shortened and the docs say so.
- Nothing is invented about Account Aggregator, ReBIT or vendor formats; the docs link to the ingest
  schema and keep the `TODO(verify with vendor docs)` stance. The docs make no certification or SLA claims.
- The clients implement request signing exactly as `src/auth/requestSigning.ts` verifies it, and
  webhook verification as `src/webhooks/signing.ts` signs. Tests use the gateway's own signer.
- `/docs` is public, outside `/v1` (so not in the OpenAPI document or the contract test), with
  `Content-Security-Policy: default-src 'none'; style-src 'self' 'unsafe-inline'; img-src data:` and
  more, `X-Content-Type-Options: nosniff`, an ETag and `Cache-Control: public, max-age=300`. The page
  has no scripts and loads nothing from other sites. The gateway reads the generated file at first
  request, so deploy `docs/site/` with the code.

## Not done

- The clients and the collection are **not published** to npm, PyPI or the Postman network yet.
- No automatic retries in the clients (retry with the same `Idempotency-Key`; see the docs).
- The Postman collection does not sign requests; use a client for keys that require signing.
- The Python client was run on the Python versions available in development (3.11 and later); it is
  written for 3.9 (no `X | Y` annotations, no `match`) but 3.9 itself was not run.
