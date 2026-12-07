# Authentication

## API keys

Send the key as `Authorization: Bearer <key>` or in the `X-API-Key` header. Keys look like
`am_test_<publicId>_<secret>` (sandbox) or `am_live_<publicId>_<secret>` (production). The secret is
shown once at creation. A key belongs to one organisation and one environment.

Unknown keys, wrong secrets and keys from the other environment all answer `401 INVALID_API_KEY`, so
the existence of a key is never confirmed to someone who does not hold it. Once you prove you hold the
real key you get precise reasons: `API_KEY_REVOKED`, `API_KEY_EXPIRED`, `IP_NOT_ALLOWED`.

Keys expire (1 to 730 days, default 365). Rotating a key issues a replacement with the same scopes,
allowlist and signing setting; the old key keeps working for an overlap of 0 to 168 hours (default 24).
Revocation is immediate. A `key.expiring` webhook warns you 14, 7 and 1 days before expiry.

## Environments

| Prefix | Environment | Data |
|---|---|---|
| `am_test_` | sandbox | synthetic personas, never real data |
| `am_live_` | production | real customers, real consent; needs an approved organisation |

## Scopes

Every operation lists the scopes it needs in the reference. A key without one gets
`403 INSUFFICIENT_SCOPE` and `details.required`.

| Scope | Allows |
|---|---|
| `consent:write` | customers, consents, receipts, erasure, sandbox reset |
| `data:write` | pushing customer data |
| `assets:read` | holdings, net worth, insurance gaps, wealth summary |
| `cashflow:read` | cashflow analysis |
| `score:read` | lending assessments |
| `estate:read` | estate reports |
| `webhooks:manage` | webhook endpoints and deliveries |
| `audit:read` | audit events and export |

Scopes on a key are separate from the consent scopes of a customer. A read needs both: the key must
have the scope, and the customer's consent must cover the data.

## IP allowlists

A key can be restricted to CIDR ranges (IPv4 and IPv6; nothing broader than /8 for IPv4). A request
from another address gets `403 IP_NOT_ALLOWED`.

## Request signing (optional, per key)

A key can require signed requests. Send three more headers:

```
X-AssetMap-Timestamp: <unix seconds>
X-AssetMap-Nonce:     <16-64 characters from A-Za-z0-9_->
X-AssetMap-Signature: v1=<hex HMAC-SHA256(signing secret, string-to-sign)>
```

The string to sign is these six values joined by a newline:

```
v1
<timestamp>
<nonce>
<METHOD in upper case>
<path and query exactly as sent, for example /v1/customers?limit=10>
<hex SHA-256 of the raw request body bytes (of the empty string when there is no body)>
```

The timestamp must be within 300 seconds of the gateway's clock. Each nonce is accepted once per key
(kept for 10 minutes). If the nonce store is unavailable the request is refused
(`503 SIGNATURE_CHECK_UNAVAILABLE`) rather than risk a replay. Sign the exact bytes you send: do not
re-serialise the JSON after signing.

```python
import hashlib, hmac, secrets, time

def sign(secret, method, path_with_query, body=b""):
    ts, nonce = str(int(time.time())), secrets.token_hex(16)
    to_sign = "\n".join(["v1", ts, nonce, method.upper(), path_with_query, hashlib.sha256(body).hexdigest()])
    sig = "v1=" + hmac.new(secret.encode(), to_sign.encode(), hashlib.sha256).hexdigest()
    return {"X-AssetMap-Timestamp": ts, "X-AssetMap-Nonce": nonce, "X-AssetMap-Signature": sig}
```

Both SDKs do this for you when you pass `signingSecret` / `signing_secret`.

## Rate limits and quotas

Limits apply per key per minute, per organisation per minute (all keys of that environment), and as a
daily quota per organisation (resets at midnight IST). Defaults can be tuned for your organisation and
by plan.

| Environment | Per key / min | Per org / min | Daily quota |
|---|---|---|---|
| sandbox | 60 | 120 | 2,000 |
| production | 600 | 1,200 | 100,000 |

Every authenticated response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
`X-RateLimit-Reset`, `X-Quota-Limit`, `X-Quota-Remaining` and `X-Quota-Reset`. When a limit is hit you
get `429 RATE_LIMIT_EXCEEDED` or `429 QUOTA_EXCEEDED` with a `Retry-After` header; wait that long.
Windows are fixed one-minute windows, so a client can briefly burst up to twice its per-key limit
across a window boundary. A plan's monthly allowance, when used up, answers `402 PLAN_LIMIT_REACHED`.
`GET /v1/usage` shows live counters without counting as an extra request.

## Idempotency

Send an `Idempotency-Key` (8 to 255 characters) on any POST. Keys are scoped to your organisation and
environment and kept for 24 hours.

- The same key with the same request (method, path and raw body) replays the stored response and adds
  `Idempotent-Replayed: true`.
- The same key with a different request answers `422 IDEMPOTENCY_KEY_REUSED`.
- While the first request is still running a second one gets `409 IDEMPOTENCY_IN_PROGRESS`; retry shortly.
- A 5xx answer is not stored, so you can retry with the same key.

The SDKs generate a fresh key for every POST unless you pass your own. To retry safely after a
timeout, pass the same key again.
