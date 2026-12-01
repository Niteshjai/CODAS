# Pushing customer data: `assetmap.ingest.v1`

`POST /v1/customers/{customerId}/data` with an API key that has the `data:write` scope. The customer
must have an active consent; name it in `consentId`. Only data inside that consent's scopes is stored.
Supports `Idempotency-Key`. Request body up to 1 MB; at most 200 accounts and 10,000 transactions per
request (split larger pushes).

```json
{
  "format": "assetmap.ingest.v1",
  "consentId": "1fbdf851-192a-4765-ad85-27de70e804c1",
  "source": "account_aggregator",
  "asOf": "2026-11-30",
  "accounts": [
    {
      "type": "savings",
      "institution": "ICICI Bank",
      "accountRef": "001234567890",
      "holding": "single",
      "nominee": "registered",
      "currentValue": "45,000.00",
      "valuedAt": "30/11/2026",
      "details": { "interestRate": 3.5 },
      "transactions": {
        "items": [
          { "txnId": "S81234", "date": "01-Nov-2026", "amount": "60,000.00", "type": "Cr", "narration": "SAL CR NOV 2026" },
          { "date": "2026-11-03", "amount": -15000, "mode": "NACH", "narration": "NACH DR BAJAJ FIN EMI" }
        ]
      }
    }
  ]
}
```

## Fields

| Field | Required | Notes |
|---|---|---|
| `format` | no | `assetmap.ingest.v1` (default). Anything else is `422 FORMAT_NOT_SUPPORTED`; ReBIT FI is not accepted yet. |
| `consentId` | yes | A consent of this customer that is active now. |
| `source` | yes | `account_aggregator`, `institution_records`, or `self_declared` (values are marked self-declared). |
| `asOf` | no | Default valuation date for accounts without `valuedAt`. Default: today (IST). |
| `accounts[].type` | yes | See the table below; it decides the data scope. |
| `accounts[].institution` | yes | Bank, AMC, insurer or registry name (1-120 characters). |
| `accounts[].accountRef` | yes | Account, folio or policy number. **Not stored**: only a keyed hash (to recognise the account next time) and `XX` + its last 4 characters. |
| `accounts[].holding` | no | `single` or `joint`. |
| `accounts[].nominee` | no | `registered`, `not_registered`, `unknown`. |
| `accounts[].currentValue` | no | Balance or value in rupees; for loans and cards, the outstanding amount. Not negative. |
| `accounts[].valuedAt` | no | Date of `currentValue`. |
| `accounts[].details` | no | Optional typed fields, below. Unknown fields are dropped and reported. |
| `accounts[].transactions.items[]` | no | Needs the `transactions` scope. |
| `…items[].txnId` | no | The bank's transaction id; makes de-duplication exact. |
| `…items[].date` | yes | |
| `…items[].amount` | yes | Positive with `type`; without `type`, signed: negative is a debit, positive a credit. |
| `…items[].type` | no | `credit`/`debit`, `CR`/`DR`, `C`/`D`, `deposit`/`withdrawal`. |
| `…items[].mode` | no | UPI, NEFT, RTGS, IMPS, NACH, ACH, ECS, ATM, POS, cheque, cash, card, internal. Inferred from the narration if absent. |
| `…items[].narration` | no | **Not stored.** Used once to categorise the transaction and to recognise recurring payments to the same party (digits are removed first; only a keyed hash is kept). |

Accepted value formats: amounts `1,23,456.50`, `Rs. 500`, `₹2,000`, `INR 75`, `(1,000.00)`,
`999.00 Dr`; dates `2026-11-30`, `30/11/2026`, `30-11-26`, `30.11.2026`, `30-Nov-2026`, `30 Nov 2026`
(day first).

### Account types and the data scope each needs

| Scope | Types |
|---|---|
| `accounts` | `savings`, `current`, `term_deposit`, `recurring_deposit` |
| `investments` | `mutual_fund`, `equity`, `bond`, `etf`, `reit`, `invit`, `sovereign_gold_bond`, `government_security`, `nps`, `ppf`, `epf`, `aif`, `gold`, `other_investment` |
| `insurance` | `life_insurance`, `health_insurance`, `general_insurance` |
| `liabilities` | `home_loan`, `personal_loan`, `vehicle_loan`, `education_loan`, `gold_loan`, `business_loan`, `loan_against_property`, `credit_card`, `other_loan` |
| `property` | `land`, `residential_property`, `commercial_property` |

### `details` fields

Amounts: `interestRate` (%), `principalAmount`, `maturityAmount`, `sumAssured`, `premiumAmount`,
`emiAmount`, `sanctionedAmount`, `outstandingAmount`, `overdueAmount`, `creditLimit`, `units`,
`investedValue`, `areaSqm`, `ownershipSharePct` (%). Whole months: `tenureMonths`,
`remainingTenureMonths`. Dates: `openedOn`, `maturityDate`, `policyEndDate`, `nextDueDate`.
`premiumFrequency`: `monthly`, `quarterly`, `half_yearly`, `yearly`, `single`. `interestType`:
`fixed`, `floating`. `accountStatus`: `active`, `dormant`, `closed`, `npa`.

## Response (`201`)

```json
{
  "success": true,
  "data": {
    "batchId": "1503d445-996b-468a-818b-ae91a1318765",
    "consentId": "1fbdf851-192a-4765-ad85-27de70e804c1",
    "storedScopes": ["accounts", "transactions"],
    "accounts": { "received": 2, "stored": 1, "rejected": 1 },
    "transactions": { "received": 2, "stored": 2, "duplicates": 0, "rejected": 0 },
    "rejections": [{ "path": "accounts[1]", "code": "OUT_OF_CONSENT_SCOPE", "field": "type" }],
    "rejectionsTruncated": false
  }
}
```

A push is accepted item by item: one unreadable row does not fail the rest. Rejection codes:
`OUT_OF_CONSENT_SCOPE`, `INVALID_ACCOUNT_REF`, `INVALID_AMOUNT`, `INVALID_DATE`,
`DATE_OUT_OF_RANGE`, `INVALID_DIRECTION`, `INVALID_DETAIL`, and the warning `UNKNOWN_DETAIL_IGNORED`.
At most 100 are listed. Values are never echoed back.

Request-level errors: `403 CONSENT_REQUIRED` / `CONSENT_EXPIRED` (the consent is not usable),
`404 CUSTOMER_NOT_FOUND`, `413 TOO_MANY_TRANSACTIONS`, `422 FORMAT_NOT_SUPPORTED`, `400 VALIDATION_ERROR`.

Pushing the same account again updates it; transactions already received are counted as
`duplicates` and not stored twice.
