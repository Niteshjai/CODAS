# Webhooks

AssetMap tells your systems when something happens, so you do not have to poll. Manage endpoints with
an API key that has the `webhooks:manage` scope. Sandbox and production endpoints are separate.

## Events

The events below, and their payload schemas, come from the `webhooks` section of the OpenAPI document.
Payloads are deliberately thin: ids, statuses and counts, never financial details or personal data.
Fetch the details through the API, where consent is checked again.

<!-- generated:webhook-events -->

## Managing endpoints

- `POST /v1/webhooks` with `url`, `eventTypes` and an optional `description`. The signing secret
  (`whsec_...`) is returned once, in the response. Store it immediately.
- URLs must be `https://`, without credentials, and resolve to public internet addresses. At most 10
  endpoints per environment.
- `PATCH /v1/webhooks/{webhookId}` changes the URL, events or status (`active` or `disabled`).
- `POST /v1/webhooks/{webhookId}/rotate-secret` issues a new secret; the previous one also signs for
  `overlapHours` (0 to 72, default 24), so you can switch without dropping events.
- `POST /v1/webhooks/{webhookId}/test` queues a `webhook.test` event.

## Verifying a delivery

Each request carries these headers:

| Header | Meaning |
|---|---|
| `X-AssetMap-Event` | event type, for example `assessment.completed` |
| `X-AssetMap-Event-Id` | the event id; the same on retries and replays, so you can drop duplicates |
| `X-AssetMap-Delivery` | the delivery id |
| `X-AssetMap-Timestamp` | unix seconds |
| `X-AssetMap-Signature` | `v1=<hex>`, with a second `v1=<hex>` during a secret rotation |

The signature is `HMAC-SHA256(secret, "<timestamp>.<raw body>")` in hex. Compute it over the raw bytes
you received, before parsing the JSON. Accept the request if any `v1=` value matches, compare in
constant time, and reject timestamps more than 5 minutes from your clock.

TypeScript, with the SDK helper (WebCrypto, Node 18+):

```ts
import { verifyWebhookSignature } from './sdk/typescript/src/index.js'

// Express-style handler; rawBody must be the unparsed request body
async function handle(rawBody: Buffer, headers: Record<string, string>) {
  const ok = await verifyWebhookSignature(process.env.WEBHOOK_SECRET!, rawBody, {
    timestamp: headers['x-assetmap-timestamp'],
    signature: headers['x-assetmap-signature'],
  })
  if (!ok) return { status: 401 }
  const event = JSON.parse(rawBody.toString('utf8'))
  // de-duplicate on headers['x-assetmap-event-id'], then handle event.type
  return { status: 200 }
}
```

TypeScript, with Node's built-in crypto only:

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

export function verify(secret: string, rawBody: Buffer, h: { timestamp: string; signature: string }): boolean {
  const ts = Number(h.timestamp)
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false
  const expected = createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest()
  return h.signature.split(',').some(part => {
    const [scheme, hex] = part.trim().split('=')
    return scheme === 'v1' && /^[0-9a-f]{64}$/.test(hex ?? '') && timingSafeEqual(Buffer.from(hex, 'hex'), expected)
  })
}
```

Python, standard library only (also `assetmap_gateway.verify_webhook_signature`):

```python
import hashlib, hmac, time

def verify(secret: str, raw_body: bytes, timestamp: str, signature: str) -> bool:
    try:
        ts = int(timestamp)
    except ValueError:
        return False
    if abs(time.time() - ts) > 300:
        return False
    expected = hmac.new(secret.encode(), str(ts).encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return any(
        scheme == "v1" and hmac.compare_digest(value, expected)
        for scheme, _, value in (part.strip().partition("=") for part in signature.split(","))
    )
```

## Delivery, retries and the dead-letter list

- Respond with any `2xx` within 10 seconds. Redirects are not followed. The response body is ignored
  and never stored.
- Anything else is retried with exponential backoff (30 s, 1, 2, 4, 8, 16 and 30 minutes): 8 attempts
  over about an hour. After that the delivery is `dead` and appears in
  `GET /v1/webhook-deliveries?status=dead`.
- After 10 dead deliveries in a row the endpoint is disabled (`disabledReason: repeated_failures`).
  Re-enable it with `PATCH /v1/webhooks/{webhookId}` and `{ "status": "active" }`.
- Deliveries can arrive out of order and more than once. De-duplicate on `X-AssetMap-Event-Id` and
  fetch current state from the API when order matters.

## Replay

`POST /v1/webhook-deliveries/{deliveryId}/replay` sends the same event again as a new delivery with the
same event id. Use it for dead deliveries once your endpoint works.
`GET /v1/webhook-deliveries/{deliveryId}` shows the payload and every attempt (time, HTTP status,
error code, duration).
