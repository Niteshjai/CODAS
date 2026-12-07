# Errors

Every error uses one envelope, whatever the status:

```json
{
  "success": false,
  "error": {
    "code": "CONSENT_REQUIRED",
    "message": "No valid consent covers this request",
    "requestId": "0c1f6e5e-8c6b-4d0e-9d57-6a5f3f6f2a10",
    "details": { "reason": "no_consent" }
  }
}
```

- `code` is stable and safe to branch on. `message` is safe to show to a partner engineer but may be
  reworded, so do not parse it.
- `requestId` is also sent in the `X-Request-Id` header on every response. Quote it when you ask for help.
- `details` is optional and never contains submitted values or personal data. Validation errors list
  `details.fields` (field and rule) and `details.location`.
- Network failures never reach the gateway. The SDKs report them as an `ApiError` with status 0 and
  code `NETWORK_ERROR`.

## Retrying

| Status | What to do |
|---|---|
| 400, 401, 403, 404, 413, 415, 422 | Fix the request or credentials; retrying unchanged will fail again. |
| 409 `IDEMPOTENCY_IN_PROGRESS` | Retry shortly with the same `Idempotency-Key`. |
| 429 | Wait for `Retry-After` seconds, then retry. |
| 5xx | Retry with backoff, reusing the same `Idempotency-Key` on POSTs. A 5xx is never stored. |

## Codes

The table below is generated from the codes raised in the gateway's source, so it lists exactly the
codes that can occur. Codes for the admin console API are not included. The HTTP status is the one the
code is raised with.

<!-- generated:error-codes -->
