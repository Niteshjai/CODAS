# ADR 0005: Synthetic sandbox (Phase 4)

- Status: accepted (2026-12-01)
- Migration: `048_b2b_sandbox_vendor_guard.sql` (rollback in `migrations/rollback/`)
- Developer docs: `docs/sandbox.md`

## Generator (`src/sandbox/`)

- `rng.ts`: seeded PRNG (sfc32 from SHA-256 of `seedVersion|persona|asOf`), so the same inputs give
  byte-identical data everywhere.
- `personas.ts`: 14 personas (salaried, government, self-employed, kirana owner, pensioner, NRI,
  over-indebted, thin file, farmer with land, SM REIT investor, forgotten/unclaimed assets, HNI, joint
  couple, MSME) plus 3 demo customers for the consent errors. Each persona produces an
  `assetmap.ingest.v1` Account Aggregator push and, where relevant, a `self_declared` push.
- `bankStyles.ts`: five fictional bank export styles (date, amount, debit/credit and narration
  formats) and deterministic defects: odd type casing, same-day duplicate payments and occasional
  unreadable rows. `generatePersona()` reports how many unreadable rows it planted, and tests
  check the ingest rejects exactly those.

## Seeding (`seed.ts`)

`createOrganization()` seeds the sandbox after signup (failure does not undo signup; retry with
`npm run org -- seed-sandbox <orgId>` or `POST /v1/sandbox/reset`). Seeding is idempotent: customers
are found by an `externalRef` of `sandbox-persona:<id>`, consents are reused while active, and each
persona's holdings are replaced by a fresh generation pushed through the real ingest. It runs as a
system actor (audit `actorType: system`). `createTestOrg()` skips seeding unless asked.

## Isolation guarantees

1. Real data: `b2b_app` has no privilege outside schema `b2b` except `SELECT` on
   `_migrations_tracker`, and no role memberships. New critical health check
   `tenant_role_confined`.
2. Real vendors: write-ahead vendor ledger. `b2b.vendors` (registry; migration-managed;
   `b2b_app` read-only) and `b2b.vendor_calls` (tenant-scoped, append-only for `b2b_app`, cost in
   paise for Phase 9 metering). Its trigger refuses real vendors in sandbox, mocks in production,
   unregistered vendors and non-zero mock costs. `beginVendorCall()` (`vendorGuard.ts`) writes the
   row in a savepoint before any vendor request; `fetchAndIngest()` now uses it instead of the
   Phase 3 `sandboxOnly` flag.

## Other changes

- Classifier categories `pension`, `remittance`, `government_benefit`, `agri_produce_sale`;
  bounce charges classify as `fees_charges` (checked before EMI); `AMC` and `MMT` removed from
  keyword lists (they matched mutual fund and IMPS narrations).
- A transaction with no type and a positive amount is a credit (signed-amount statements), as the
  ingest docs already said; Phase 3 rejected it.

## Deviations from the plan

- Migration 048 (the plan said 049).
- "Seeded on signup" means operator-CLI signup today; console self-signup arrives in Phase 10 and
  calls the same function.
- The legacy 009-era routes in `src/routes/b2b.ts` still read consumer data through the admin pool.
  They are not reachable with institution (`am_`) keys; they are removed when the 009 layer is
  replaced (Phase 7).
