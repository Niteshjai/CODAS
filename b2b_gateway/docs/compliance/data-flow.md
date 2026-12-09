# Data flow: institution API

```mermaid
flowchart LR
  subgraph Institution [Institution: data fiduciary]
    SYS[Institution systems]
    HOOK[Webhook receiver]
  end
  subgraph AssetMap [AssetMap: processor]
    GW[b2b_gateway API\n/v1, auth pipeline]
    W[Workers (own `worker` process, or in the all-in-one process):\npack jobs, webhook delivery,\nconsent deletion and retention sweep]
    PG[(PostgreSQL\nschema b2b, RLS per org+env)]
    RD[(Redis\nrate limits, caches,\ndeletion queue)]
  end
  LLM[[LLM provider\noff by default;\nsandbox uses a mock]]
  AA[[Account Aggregator / FIP\nthe institution fetches;\nno AssetMap integration yet]]

  AA -- FI data --> SYS
  SYS -- "HTTPS + API key (+HMAC): customers, consents,\ndata push (assetmap.ingest.v1), reads, packs" --> GW
  GW -- "tenant transaction as b2b_app" --> PG
  GW -- "counters, cached key records" --> RD
  W -- "tenant transactions" --> PG
  W -- "pseudonymised aggregates only" --> LLM
  W -- "signed thin events (ids)" --> HOOK
```

## What is stored, where, and for how long

| Data | Table(s) | Protection | Kept until |
|---|---|---|---|
| Customer (pseudonymous id; institution reference as keyed hash) | `end_customers` | RLS; hash with key outside the DB | Erasure (row kept as `erased`, reference removed) |
| Consent records (purpose, scopes, dates, evidence reference) | `consent_records` | RLS; immutable except revocation | Retained as evidence (no personal data) |
| Holdings (type, institution, last 4 of reference, values, typed details) | `customer_accounts` | RLS | Consent end + grace period (deleted or anonymised), or erasure |
| Transactions (date, amount, direction, category, counterparty as keyed hash) | `customer_transactions` | RLS; no narrations | As holdings |
| Push records (counts, payload SHA-256) | `ingest_batches` | RLS | Erasure |
| Assessment / estate results | `assessments`, `estate_reports` | RLS; result field-encrypted | Consent end (withdrawn), result retention, or erasure |
| Feedback comments | `result_feedback` | RLS; encrypted | Erasure |
| Webhook endpoints (URL, encrypted secret) / events / deliveries | `webhook_*` | RLS; secret encrypted | Webhook log retention (default 90 days) |
| API keys (keyed hash, encrypted signing secret) | `api_keys` | RLS; never deleted (audit) | Indefinitely (revoked keys inert) |
| Audit events (ids, actions, metadata without PII) | `audit_events` | RLS; append-only, hash-chained | Audit retention (see gap: no purge procedure yet) |
| LLM usage (tokens, model, outcome; no content) | `llm_usage` | RLS | Indefinitely (billing) |
| Uploaded bank statements (ADR 0014: file, extracted text, page images; account number masked, keyed hash) | `statements`, `statement_blobs` | RLS; files and extracts AES-GCM under a per-statement key wrapped by the field key | The organisation's statement retention (default 30 days), consent end or erasure; a deletion record (ids and counts) remains |
| Statement transactions (narration, reference, merchant), analyses, integrity results, sets, signals, reviews, overrides | `statement_transactions`, `statement_analyses`, `statement_integrity`, `statement_sets`, `statement_signals`, `statement_signal_reviews`, `statement_overrides` | RLS; narrations, references, merchants, results and reviewer notes field-encrypted | With the statement |
| Organisation merchant memory (HMAC key of organisation + merchant; category) | backend `spend.org_merchant_memory` | Keyed, no merchant text, never used for the shared map | Not deleted with statements; an operator step at organisation closure (ADR 0014) |
| Rate-limit counters, cached key records | Redis | Short TTLs (60-90 s; day counters 25 h) | Expiry |

Never stored: Aadhaar, PAN, mobile numbers, emails of customers, full account numbers, transaction
narrations (the one bounded exception is an uploaded bank statement, above), raw pushed payloads, LLM prompts or responses, webhook response bodies.

## Trust boundaries

1. Institution → gateway: TLS (hosting platform), API key, optional request signature, IP allowlist.
2. Gateway → database: tenant set per transaction; RLS enforced by PostgreSQL for `b2b_app`.
3. Gateway → outside (webhooks, LLM, future vendors): vendor ledger checked by the database; connect-time
   address checks for webhooks; pseudonymisation and PII guard before the LLM.
