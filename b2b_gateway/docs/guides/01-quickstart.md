# Quickstart

This guide takes you from a sandbox API key to your first consented read in a few minutes. The
sandbox is already filled with synthetic customers, so you do not need any data of your own.

## 1. Get a sandbox key

Sandbox keys start with `am_test_`. Create one in the institution console (API keys page) or ask
your AssetMap contact. The key is shown once. Keep it in your secret store, never in source control
or client-side code. Production keys (`am_live_`) are issued only after your organisation is
approved; the environment of a request always comes from the key, never from the request.

Your base URL is the gateway address you were given. Below it is written as `$BASE_URL`.

## 2. Check the key

```bash
curl -s "$BASE_URL/v1/auth/check" -H "Authorization: Bearer $ASSETMAP_API_KEY"
```

The answer lists your organisation, environment, the key's scopes, whether signing is required and
the IP allowlist.

## 3. Find a sandbox customer

```bash
curl -s "$BASE_URL/v1/sandbox/personas" -H "Authorization: Bearer $ASSETMAP_API_KEY"
```

Each persona has a `customerId` and one active consent per purpose. See the sandbox notes at the end
of this guide.

## 4. Make your first consented read

```bash
curl -s "$BASE_URL/v1/customers/<customerId>/assets?purpose=credit_assessment" \
  -H "Authorization: Bearer $ASSETMAP_API_KEY"
```

Every data endpoint needs a `purpose` and returns only what the customer's consent covers. Anything
left out is listed under `scopes.omitted`.

## The same call with the SDKs

TypeScript (`sdk/typescript`, no dependencies, Node 18+):

```ts
import { AssetMapClient, ApiError } from './sdk/typescript/src/index.js'

const client = new AssetMapClient({ apiKey: process.env.ASSETMAP_API_KEY!, baseUrl: process.env.BASE_URL! })

const who = await client.checkAuth()
console.log(who.data.environment, who.data.scopes)

try {
  const assets = await client.listHoldings({ customerId: '<customerId>', purpose: 'credit_assessment' })
  console.log(assets.data.holdings.length, 'holdings')
} catch (err) {
  if (err instanceof ApiError) console.error(err.code, err.requestId)
  else throw err
}
```

Python (`sdk/python`, standard library only, Python 3.9+):

```python
import os
from assetmap_gateway import AssetMapClient, ApiError

client = AssetMapClient(api_key=os.environ["ASSETMAP_API_KEY"], base_url=os.environ["BASE_URL"])

print(client.check_auth()["data"]["environment"])
try:
    assets = client.list_holdings("<customerId>", purpose="credit_assessment")
    print(len(assets["data"]["holdings"]), "holdings")
except ApiError as err:
    print(err.code, err.request_id)
```

Postman users can import `postman/assetmap-gateway.postman_collection.json` and
`postman/assetmap-sandbox.postman_environment.json`, then set `baseUrl` and `apiKey`.

## Sandbox notes

- Sandbox data is synthetic; sandbox requests can never reach a real data provider.
- `POST /v1/sandbox/reset` regenerates every persona (once a minute). Customer ids and consent ids
  are kept; only the data is regenerated.
- Three demo customers return `403 CONSENT_REQUIRED` or `403 CONSENT_EXPIRED` on purpose, so you can
  test your error handling.
- Sandbox limits are lower than production: 60 requests a minute per key, 120 per organisation, and a
  daily quota of 2,000.

## Next steps

- [Authentication](#guide-authentication) for scopes, signing, limits and idempotency.
- [Consent flow](#guide-consent-flow) before you read real customer data.
- [Errors](#guide-errors) for every code you can receive.
- Service status is published at [/status](/status). The machine-readable contract is
  [/v1/openapi.json](/v1/openapi.json).
