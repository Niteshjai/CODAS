# Sandbox

Every new organisation gets a sandbox already filled with synthetic customers. Use an `am_test_`
key. Sandbox data is generated, never real, and sandbox requests can never reach a real data
provider (see "Guarantees" below).

```
GET  /v1/sandbox/personas   customers, their ids and consent ids (any sandbox key)
POST /v1/sandbox/reset      regenerate every persona as of today (consent:write; once a minute)
```

Each persona has one active consent per purpose (`credit_assessment`, `wealth_advisory`,
`estate_planning`, `insurance_advisory`) covering every data scope, so any purpose works:

```
GET /v1/customers/{customerId}/assets?purpose=credit_assessment
```

Customers you create yourself in the sandbox are never touched by a reset. A reset keeps every
persona's customer id and consent ids; only the data is regenerated.

## Personas

All names, banks, employers and numbers are invented.

| Persona | Who | What to test with it |
|---|---|---|
| `salaried_it_bengaluru` | Salaried IT professional, Bengaluru | regular salary, home loan EMI, SIPs, credit card bill, EPF and PPF, nominees registered |
| `salaried_government_lucknow` | Government employee, Lucknow | very stable income, no liabilities, quarterly premiums, sovereign gold bonds, NPS |
| `self_employed_doctor_pune` | Self-employed doctor, Pune | irregular income, advance tax, vehicle loan, large fixed deposits, current account |
| `kirana_owner_indore` | Kirana store owner, Indore | business income via settlements, cash-heavy, gold loan, business loan, nominee gaps, messy co-op bank format |
| `retired_pensioner_chennai` | Retired pensioner, Chennai | pension income, interest income, senior citizen deposits, health cover, no liabilities |
| `nri_dubai` | NRI in Dubai with property in Kochi | remittance income, rental income, home loan, NRE/NRO accounts, self-declared property |
| `heavily_indebted_mumbai` | Over-leveraged salaried borrower, Mumbai | EMIs around 70% of salary, bounced NACH mandates, three unsecured loans, revolving cards, overdue amounts |
| `thin_file_gig_worker_delhi` | Gig delivery worker, Delhi | only 4 months of history, irregular small income, UPI only, no loans or investments |
| `farmer_landowner_nashik` | Farmer and landowner, Nashik | seasonal crop income, PM-KISAN credits, Kisan Credit Card and gold loans, three self-declared land parcels |
| `sm_reit_investor_hyderabad` | Salaried investor, Hyderabad | small and medium REIT units, REIT and InvIT distributions, bonds |
| `unclaimed_assets_kolkata` | Elderly customer with forgotten assets, Kolkata | dormant account, matured unclaimed deposit, matured policy, nominees not registered |
| `hni_gurugram` | High-net-worth family, Gurugram | concentrated equity, AIF, multiple properties, loan against property |
| `young_couple_ahmedabad` | Dual-income couple, Ahmedabad | joint account, two salaries, joint home loan, education loan |
| `msme_owner_coimbatore` | MSME manufacturer, Coimbatore | seasonal B2B receipts, GST outflows, business loan and LAP, commercial property |
| `demo_no_consent` | Demo customer | every data call returns `403 CONSENT_REQUIRED` (`no_consent`) |
| `demo_consent_revoked` | Demo customer | `403 CONSENT_REQUIRED` (`revoked`) |
| `demo_consent_expired` | Demo customer | `403 CONSENT_EXPIRED` |

Holdings marked `self_declared` (property, household gold) come from a separate push with
`source: self_declared`, as a real institution would send them.

## Messy bank formats

Persona transactions are rendered the way five fictional banks export them, and pushed through the
same ingest pipeline as production data:

| Bank style | Dates | Amounts | Debit/credit | Narrations |
|---|---|---|---|---|
| Saffron Bank | `05/04/26` | `12,345.00` | `DR` / `CR` | `UPI-SWIGGY-swiggy@oksaffron-...` |
| Deccan State Bank | `05 Apr 2026` | `12345` | `Debit` / `Credit` | `BY TRANSFER-NEFT*...*`, `TO TRANSFER-UPI/DR/...` |
| Konkan Bank | `05-04-2026` | `-450.00` (signed) | none | `MMT/IMPS/.../KONK` |
| Indus Valley Co-operative Bank | `05.04.2026` | `(1,000.00)` for debits | none | `BY CLG ...`, `CASH WDL ATM` |
| Zenith Bank | `2026-04-05` | `Rs. 1,234.50` | `D` / `C` | `UPI/SWIGGY/...` plus a mode column |

Some rows also have odd spacing or case in the type column (` dr `), repeated identical small
payments on the same day (kept as two transactions), and an occasional unreadable row (an
impossible date or a garbled amount). The ingest rejects only the unreadable rows; the push
response lists them.

## Guarantees

- **Never real data.** Every request runs as the `b2b_app` database role, which has no privilege on
  any AssetMap consumer table (only schema `b2b`, plus reading the migration list). The critical
  `tenant_role_confined` health check verifies this. Sandbox and production rows are separated by
  row-level security on `environment`.
- **Never a real or paid vendor.** Every outbound vendor call is written to `b2b.vendor_calls` before
  it is made. A database trigger refuses a real vendor in sandbox (`SANDBOX_VENDOR_BLOCKED`) and a
  mock in production (`MOCK_VENDOR_IN_PRODUCTION`). Whether a vendor is a mock is set by migration
  in `b2b.vendors`; the gateway cannot change it.
- **Synthetic data stays in sandbox.** The seeder only targets sandbox, and each run records a
  `synthetic_generator` vendor call, which the database refuses in production.
