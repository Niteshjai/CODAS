# Webhooks

AssetMap tells your systems when something happens, so you do not have to poll. Manage endpoints
with an API key that has the `webhooks:manage` scope. Sandbox and production endpoints are separate.

## Events

| Event | When | `data` |
|---|---|---|
| `assessment.completed` | A lending assessment finished: `status` completed, failed or cancelled | `assessmentId`, `customerId`, `status`, `scoreBand`, `humanReviewRequired`, `failureCode` |
| `estate_report.completed` | An estate report finished (same statuses) | `estateReportId`, `customerId`, `status`, `leads`, `failureCode` |
| `consent.revoked` | A consent was revoked; access under it has stopped | `consentId`, `customerId`, `reason`, `revokedAt` |
| `data.refreshed` | Data was stored for a customer (a push, or a sandbox reset) | `customerId`, `batchId`, `consentId`, `storedScopes`, `accountsStored`, `transactionsStored` |
| `key.expiring` | An API key expires within 14, 7 or 1 days (one notice per threshold) | `keyId`, `keyPrefix`, `expiresAt`, `daysLeft` |
| `statement.analysis_completed` | A statement's analysis finished (`status` analysed) or processing failed (`status` failed); `integrityLevel` is `clear`, `review_suggested`, `review_strongly_suggested` or `not_computed` | `statementId`, `customerId`, `status`, `integrityLevel`, `failureCode` |
| `statement_set.analysis_completed` | A statement set's combined analysis finished (`status` completed or failed) | `statementSetId`, `customerId`, `status`, `integrityLevel`, `failureCode` |
| `webhook.test` | You pressed "send test event" (`POST /v1/webhooks/{id}/test`) | `message`, `endpointId` |

Payloads are deliberately thin: ids, statuses and counts, never financial details or personal
data. Fetch the details through the API, where consent is checked again. The exact schemas are in
the `webhooks` section of `GET /v1/openapi.json`.

```json
{
  "id": "6d3c1c1e-5d0b-4f62-9d55-2f1f7f0ad6b1",
  "type": "assessment.completed",
  "apiVersion": "1.0.0",
  "environment": "production",
  "createdAt": "2026-12-01T10:15:02.118Z",
  "data": { "assessmentId": "…", "customerId": "…", "status": "completed", "scoreBand": "B", "humanReviewRequired": false }
}
```

## Endpoints

```
POST   /v1/webhooks                         { url, eventTypes[], description? }   -> 201, returns the secret ONCE
GET    /v1/webhooks                         list
GET    /v1/webhooks/{id}
PATCH  /v1/webhooks/{id}                    { url?, eventTypes?, description?, status?: active|disabled }
DELETE /v1/webhooks/{id}                    pending deliveries are cancelled
POST   /v1/webhooks/{id}/rotate-secret      { overlapHours?: 0-72, default 24 } -> new secret ONCE
POST   /v1/webhooks/{id}/test               queues a webhook.test event to this endpoint
GET    /v1/webhook-deliveries               delivery log; ?endpointId=, ?status=dead for the dead-letter list
GET    /v1/webhook-deliveries/{id}          payload and every attempt (time, HTTP status, error, duration)
POST   /v1/webhook-deliveries/{id}/replay   send the same event again (new delivery, same event id)
```

URLs must be `https://`, without credentials, and resolve to public internet addresses; at most
10 endpoints per environment.

## Verifying a delivery

Each request carries:

```
X-AssetMap-Event:      assessment.completed
X-AssetMap-Event-Id:   <event id>        (the same on retries and replays: use it to ignore duplicates)
X-AssetMap-Delivery:   <delivery id>
X-AssetMap-Timestamp:  <unix seconds>
X-AssetMap-Signature:  v1=<hex>[,v1=<hex>]
```

The signature is `HMAC-SHA256(secret, "<timestamp>.<raw body>")` in hex. During a secret rotation two
`v1=` values are sent (new and previous secret); accept the request if any matches. Reject
timestamps more than 5 minutes from your clock. Compute the HMAC over the raw bytes you received,
before parsing the JSON.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(secret, rawBody, headers) {
  const ts = Number(headers['x-assetmap-timestamp'])
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false
  const expected = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest()
  return headers['x-assetmap-signature'].split(',').some(part => {
    const [scheme, hex] = part.trim().split('=')
    return scheme === 'v1' && /^[0-9a-f]{64}$/.test(hex) && timingSafeEqual(Buffer.from(hex, 'hex'), expected)
  })
}
```

## Delivery, retries and the dead-letter list

- Respond with any `2xx` within 10 seconds. Redirects are not followed; the response body is
  ignored and never stored.
- Anything else is retried with exponential backoff (30 s, 1, 2, 4, 8, 16 and 30 minutes): 8 attempts
  over about an hour. Then the delivery is `dead` and appears in `GET /v1/webhook-deliveries?status=dead`;
  replay it once your endpoint works.
- After 10 dead deliveries in a row the endpoint is disabled (`disabledReason: repeated_failures`).
  Re-enable it with `PATCH /v1/webhooks/{id} { "status": "active" }`.
- Deliveries can arrive out of order and more than once: de-duplicate on `X-AssetMap-Event-Id` and
  fetch the current state from the API when order matters.
