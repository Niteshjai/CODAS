import { createHash } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import type { TenantContext } from '../tenancy/context.js'
import type { ApiActor } from '../customers/customers.js'
import type { Consent } from '../consent/consents.js'
import { beginVendorCall } from '../sandbox/vendorGuard.js'
import { ingestCustomerData, INGEST_FORMAT, type IngestPayload, type IngestSummary } from './ingest.js'

// Where customer data comes from.
//
// Today institutions PUSH data (POST /v1/customers/:id/data): they are the FIU and fetch Account
// Aggregator data themselves. A later mode lets AssetMap fetch on the institution's behalf as its
// technology service provider. That fetch sits behind FinancialDataSource, so the rest of the
// pipeline (consent check, normalisation, storage, deletion) is the same for both.
//
// No real AA or FIP integration exists here, and none may be added from memory:
// TODO(verify with vendor docs): the AA (FIU-side) consent and FI-fetch API of the chosen AA or
// TSP vendor, its auth and encryption (the ReBIT spec's key exchange), and the ReBIT FI schema
// version partners send. Until then only the mock below and the push endpoint exist.

export interface FetchRequest {
  ctx: TenantContext
  customerId: string
  consent: Consent
}

export interface FinancialDataSource {
  /** Must be registered in b2b.vendors; the registry says whether it is a mock. */
  readonly name: string
  fetch(req: FetchRequest): Promise<IngestPayload>
}

/**
 * Converts a ReBIT FI document into our ingest format. Not implemented: the schema version our
 * partners use is not confirmed. TODO(verify with vendor docs).
 */
export function fromReBitFi(_document: unknown): IngestPayload {
  throw new ApiError(422, 'FORMAT_NOT_SUPPORTED', `ReBIT FI documents are not accepted yet. Send ${INGEST_FORMAT}.`, { supported: [INGEST_FORMAT] })
}

/**
 * Deterministic stand-in for an AA fetch: the same customer always gets the same data. Used by
 * tests and the sandbox; it makes no network calls.
 */
export const mockAccountAggregatorSource: FinancialDataSource = {
  name: 'mock_account_aggregator',          // registered as a mock in b2b.vendors (migration 048)
  async fetch({ customerId, consent }) {
    const seed = createHash('sha256').update(customerId).digest()
    const n = (i: number, mod: number) => seed[i % seed.length] % mod
    const salary = 40_000 + n(0, 60) * 1_000
    const items = Array.from({ length: 6 }, (_, k) => {
      const month = String(k + 1).padStart(2, '0')
      return [
        { txnId: `mock-sal-${k}`, date: `2026-${month}-01`, amount: salary, type: 'credit', narration: 'NEFT SALARY ACME CORP' },
        { txnId: `mock-emi-${k}`, date: `2026-${month}-05`, amount: 12_500, type: 'debit', narration: 'NACH DR HOME LOAN EMI' },
        { txnId: `mock-upi-${k}`, date: `2026-${month}-12`, amount: 1_000 + n(k + 1, 40) * 50, type: 'debit', narration: 'UPI SWIGGY' },
      ]
    }).flat()
    return {
      format: INGEST_FORMAT,
      consentId: consent.id,
      source: 'account_aggregator',
      accounts: [
        { type: 'savings', institution: 'Mock Bank', accountRef: `MOCK${n(2, 9000) + 1000}`, holding: 'single', nominee: 'registered',
          currentValue: 50_000 + n(3, 200) * 1_000, transactions: { items } },
        { type: 'mutual_fund', institution: 'Mock AMC', accountRef: `FOLIO${n(4, 9000) + 1000}`, nominee: 'not_registered',
          currentValue: 100_000 + n(5, 300) * 1_000, details: { units: 1234.5, investedValue: 90_000 } },
      ],
    }
  },
}

/** Fetch through a source and store the result exactly as a push would be stored. */
export async function fetchAndIngest(
  client: pg.PoolClient, source: FinancialDataSource, req: FetchRequest, actor: ApiActor
): Promise<IngestSummary> {
  // Write-ahead vendor ledger: refuses a real vendor in sandbox and a mock in production
  await beginVendorCall(client, req.ctx, source.name, 'fi.fetch', { requestId: actor.requestId })
  const payload = await source.fetch(req)
  return ingestCustomerData(client, req.ctx, req.customerId, payload, actor, undefined)
}
