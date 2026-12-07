# ADR 0003: API authentication and access control (Phase 2)

- Status: accepted (2026-12-01)
- Migrations: `043_b2b_api_keys.sql`, `044_b2b_idempotency.sql` (rollbacks in `migrations/rollback/`)

## API keys

- Format `am_<live|test>_<publicId 12>_<secret 40>` (base62). `am_live_` = production, `am_test_` =
  sandbox; the environment of a request always comes from the key, never from the request.
- Shown once at creation. Stored: a keyed HMAC of the whole key (`B2B_HASH_KEY`, which is not in the
  database, so a database leak alone does not allow offline guessing), the public id, scopes, CIDR
  allowlist, expiry and lifecycle timestamps. Compared in constant time.
- Scopes: `assets:read`, `cashflow:read`, `score:read`, `estate:read`, `consent:write`, `webhooks:manage`,
  and `data:write` (added in Phase 3, migration 046, for pushing customer data).
- Expiry 1–730 days (default 365). Rotation issues a replacement with the same scopes, allowlist and
  signing setting; the old key keeps working for a 0–168 h overlap (default 24 h). Revocation is
  immediate. Keys are never deleted (audit trail); identity columns cannot change.
- Production keys can only be created for an approved org with production enabled.
- Resolving a key happens before the tenant is known: `b2b.api_key_index` (registry table, not
  readable by `b2b_app`) is reached only through `b2b.resolve_api_key(public_id)`: one exact lookup,
  no listing. The full key row is then read under the tenant's row-level security.
- Unknown keys, wrong secrets and environment-mismatched keys all get the same `INVALID_API_KEY`, so a
  public id's existence is never confirmed. Once the caller has proven possession of the real key,
  precise reasons are returned (`API_KEY_REVOKED`, `API_KEY_EXPIRED`, `IP_NOT_ALLOWED`, ...).
- Key records are cached in Redis for 60 s; every change overwrites the cache after the commit, so
  revocation and rotation take effect on the next request.

## Request pipeline (`src/v1/pipeline.ts`, every `/v1` route)

1. Authenticate: strategy chain, API keys today. mTLS slots in as another `AuthStrategy` that maps a
   verified client certificate to a key record (TODO when an institution requires it).
2. IP allowlist (CIDRs, IPv4 and IPv6; nothing broader than /8 or /32).
3. Org status and environment (suspended / pending review / production not enabled).
4. HMAC request signing when the key requires it (see below). **Fails closed** if Redis is down.
5. Route scope (`config.scopes`).
6. Rate limit and daily quota. **Fails open** if Redis is down (logged).
7. `Idempotency-Key` for POST.

Security-relevant rejections of a real key (revoked, expired, IP, signature, replay) are written to
that org's audit log, at most once per key and reason per minute.

## Request signing (optional per key)

```
X-AssetMap-Timestamp: <unix seconds>
X-AssetMap-Nonce:     <16-64 chars [A-Za-z0-9_-]>
X-AssetMap-Signature: v1=<hex HMAC-SHA256(signing secret, string-to-sign)>
string-to-sign = "v1\n" + timestamp + "\n" + nonce + "\n" + METHOD + "\n" + path?query + "\n" + hex(SHA-256(raw body))
```
Timestamp within ±300 s; each nonce accepted once per key (kept 10 min). The signing secret is
field-encrypted, bound to the key id.

## Rate limits and quotas

Per key per minute, per org per minute (all keys of that environment), and a daily quota per org
(resets at midnight IST). Defaults (tunable, and overridable per org and environment in
`b2b.rate_limit_policies`; per plan from Phase 9):

| Environment | Per key / min | Per org / min | Daily quota |
|---|---|---|---|
| sandbox | 60 | 120 | 2,000 |
| production | 600 | 1,200 | 100,000 |

Headers on every authenticated response: `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
`X-RateLimit-Reset` (seconds; reports whichever per-minute limit binds), `X-Quota-Limit`,
`X-Quota-Remaining`, `X-Quota-Reset`; `Retry-After` on 429. Fixed one-minute windows: a client can
burst up to twice its per-key limit across a window boundary; the per-org limit bounds the total.

## Idempotency

Optional `Idempotency-Key` (8–255 chars) on every POST, scoped to org and environment, kept 24 h.
Same key and same request (method, path, raw body) replays the stored response with
`Idempotent-Replayed: true`; a different request with the same key is `422 IDEMPOTENCY_KEY_REUSED`;
while the first is running, `409 IDEMPOTENCY_IN_PROGRESS`. A 5xx is not stored, so the client can
retry. Stored responses are field-encrypted.

## Deviations from the plan

- Migrations 043–044 (the plan said 044–045, because Phase 1 needed only two).
- The `api_key_store` health check, planned for Phase 11, is in now: it is cheap and every request
  depends on it.
- Key management is operator-only (`npm run org -- create-key ...`) until the admin console (Phase 10).
