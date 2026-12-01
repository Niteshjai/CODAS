# Security: AssetMap institution API (b2b_gateway)

This describes how the institution API protects data and how to report a problem. It is a technical
description, not a certification: AssetMap does **not** claim ISO/IEC 27001 or SOC 2 compliance. What is
implemented and what is still missing is mapped in [docs/compliance/controls-mapping.md](docs/compliance/controls-mapping.md).

## Reporting a vulnerability

Email the security contact listed on the AssetMap website (TODO: publish a dedicated address and a
`security.txt`) with steps to reproduce. Do not test against production customers' data; use a sandbox
key. We acknowledge within 2 business days (target, not a guarantee).

## Roles

The institution is the **data fiduciary**; AssetMap is its **technology service provider / processor**
and acts only on its instructions (consents it records, retention it sets, erasures it requests).

## Controls in place

| Area | What the gateway does | Where |
|---|---|---|
| Tenant isolation | Every institution table has PostgreSQL row-level security (forced, fail-closed) on org **and** environment; the gateway connects as `b2b_app`, which cannot bypass RLS and has no access to consumer-app tables. An application-level guard re-checks returned rows. Isolation is tested for every resource. | ADR 0002, `src/tenancy/` |
| Authentication | API keys stored as keyed HMACs only, scopes, expiry, rotation with overlap, immediate revocation, CIDR allowlists, optional HMAC request signing with replay protection. | ADR 0003, `src/auth/` |
| Abuse limits | Per-key and per-org rate limits and daily quotas; idempotency keys on every POST. | `src/auth/rateLimit.ts` |
| Consent | Every customer-data read and write checks a valid consent for the purpose and data scope, in the database, on every request; responses carry only consented scopes. | ADR 0004 |
| Data minimisation | No account numbers (keyed hash + last 4), no narrations, no raw payloads stored; webhook payloads carry ids only; LLM input is pseudonymised aggregates. A PII guard rejects identifiers in audit metadata, webhook payloads, references and LLM prompts. | `src/privacy/piiGuard.ts`, `src/ingest/normalise.ts` |
| Encryption | Sensitive fields AES-256-GCM, bound to their row/tenant by AAD, tagged with a key id; KMS-ready key provider; rotation by re-encryption job; the `encryption_keys` health check flags unknown keys and unfinished rotations. TLS in transit is provided by the hosting platform. | `src/crypto/`, ADR 0009 |
| Audit | Append-only, hash-chained audit log per org (who, what, when, which key, which consent), written in the same transaction as the action; auditors export it with chain verification. | ADR 0002, `src/audit/` |
| Retention and erasure | Per-org retention policy (grace period, delete or anonymise, result and log retention); verified erasure with a certificate anchored in the audit chain. | ADR 0009, `src/privacy/` |
| Outbound calls | Vendor calls go through a write-ahead ledger the database checks (no real vendors from sandbox, no mocks in production); webhook delivery blocks internal addresses at connect time; circuit breakers and timeouts. | ADR 0005, 0008 |
| AI | The LLM only words results already computed; output with decision language or identifiers is discarded; token usage metered per org; off by default in production. | ADR 0007 |
| Secrets | Only from the environment / secrets manager. Pre-commit and CI secret scan (`scripts/secret-scan.mjs`), CI dependency audit. | `.githooks/`, `.github/workflows/` |

## Operating rules

- Enable the secret-scan hook in every clone: `git config core.hooksPath .githooks`.
- Never use the admin `DATABASE_URL` for request handling; the gateway's tenant work uses `B2B_APP_DATABASE_URL`.
- Rotate the field-encryption key at least yearly and after any suspected exposure (ADR 0009).
- Incidents: follow [docs/compliance/incident-response.md](docs/compliance/incident-response.md).

## Known gaps (summary)

No dedicated KMS integration yet; no WAF / DDoS layer configured by this repository; no SIEM shipping of
logs; no formal access reviews for AssetMap staff; no penetration test performed yet; residency of some
components unverified ([docs/compliance/data-residency.md](docs/compliance/data-residency.md)). The full
list with owners is in the controls mapping.
