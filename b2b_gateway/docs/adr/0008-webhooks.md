# ADR 0008: Webhooks v2 (Phase 7)

- Status: accepted (2026-12-01)
- Migration: `051_b2b_webhooks.sql` (rollback in `migrations/rollback/`)
- Partner guide: `docs/webhooks.md`

## Design

- **Outbox.** `emitEvent()` (`src/webhooks/events.ts`) runs inside the transaction of the change it
  reports (consent revocation, data push, pack completion, key-expiry sweep), writing the event, one
  delivery per subscribed active endpoint, and a job per delivery. An event exists if and only if
  the change committed.
- **Delivery on the fair job queue** (kind `webhook_delivery`, 8 attempts, exponential backoff):
  one organisation's slow or failing endpoint cannot hold up the others. Processors can now return
  `{ retry: code }`, which commits their writes (the attempt log) and schedules the retry; throwing
  still rolls back.
- **Signing** (`src/webhooks/signing.ts`): `X-AssetMap-Signature: v1=<HMAC-SHA256(secret,
  "<timestamp>.<body>")>`, both secrets during a rotation (0-72 h overlap). Secrets `whsec_...`,
  shown once, field-encrypted per endpoint.
- **Thin payloads**: ids, statuses, counts; checked with the PII guard. Published as JSON Schemas
  in the OpenAPI document's `webhooks` section; contract tests validate real deliveries against it.
- **Delivery log** (`webhook_deliveries` plus `webhook_delivery_attempts`), the **dead-letter list**
  (`status=dead`), **replay** (a new delivery for the same event id), **test events**, and
  **auto-disable** after 10 consecutive dead deliveries (audited).
- **key.expiring**: the 15-minute sweep notifies each key at 14, 7 and 1 days before expiry, once
  per threshold (`key_expiry_notices`).

## SSRF

URLs must be https, without credentials, and resolve to public addresses. The transport
(`src/webhooks/transport.ts`) uses `node:https` with a custom DNS `lookup` that refuses blocked
addresses, so the address checked is the address connected to: no DNS-rebinding window between
check and request (the 009 worker checked, then let `fetch` resolve again). IP literals, which skip
the lookup, are checked separately. Brackets on IPv6 literals are stripped first: without that,
`https://[::1]/` was reachable (found by the tests). The blocklist now also covers every
IPv4-mapped IPv6 form, NAT64, 6to4 and the reserved IPv4 ranges. No redirects are followed and
response bodies are discarded.

## Replacing the 009 layer

- `public.b2b_webhook_endpoints` and `public.b2b_webhook_deliveries` move, with their data, to schema
  `b2b_legacy` (backup); the rollback moves them back. They can be dropped once no longer needed.
- The legacy BullMQ webhook worker and queue are removed. The legacy `/b2b/v1/*` API no longer sends
  `data.accessed` webhooks, and `POST /b2b/v1/webhook/test` answers `410 GONE` pointing to
  `/v1/webhooks`. (The 009 worker also wrote columns its table did not have, so legacy deliveries
  were already failing.)

## Deviations

- Migration 051 (the plan said 052).
- `assessment.completed` / `estate_report.completed` are sent for failed and cancelled results too
  (with `status`), so integrations never wait forever.
- Delivery uses the Postgres fair queue rather than BullMQ, for the same reason as ADR 0007.
