import { createHash } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { tenantRows, type TenantContext } from '../tenancy/context.js'
import { getCustomer, auditActor, type ApiActor } from '../customers/customers.js'
import { getConsent } from '../consent/consents.js'
import { requireConsent } from '../consent/enforcement.js'
import { emitEvent } from '../webhooks/events.js'
import { ALL_ASSET_TYPES, DATA_SCOPES, scopeOfAssetType, type DataScope } from '../consent/vocabulary.js'
import {
  ItemRejected, accountIdentity, assertDateInRange, classify, counterpartyHash, normaliseDetails, parseAmount,
  parseDate, parseDirection, parseMode, todayIst, transactionFingerprint, type RejectionCode,
} from './normalise.js'

// POST /v1/customers/:id/data: an institution pushes a customer's financial data, in the
// documented assetmap.ingest.v1 format (docs/ingest-schema.md), under one of that customer's
// consents. Only data inside the consent's scopes is stored; the rest is rejected per item.
// Account numbers and narrations are not stored (see normalise.ts).

export const INGEST_FORMAT = 'assetmap.ingest.v1'
export const SOURCES = ['account_aggregator', 'institution_records', 'self_declared'] as const
export type Source = typeof SOURCES[number]
export const MAX_ACCOUNTS = 200
export const MAX_TRANSACTIONS = 10_000
const MAX_REJECTIONS_LISTED = 100

export interface IngestTransaction {
  txnId?: string
  date: string
  amount: number | string
  type?: string
  mode?: string
  narration?: string
}

export interface IngestAccount {
  type: string
  institution: string
  accountRef: string
  holding?: 'single' | 'joint'
  nominee?: 'registered' | 'not_registered' | 'unknown'
  currentValue?: number | string
  valuedAt?: string
  details?: Record<string, unknown>
  transactions?: { items: IngestTransaction[] }
}

export interface IngestPayload {
  format?: string
  consentId: string
  source: Source
  asOf?: string
  accounts: IngestAccount[]
}

export interface IngestSummary {
  batchId: string
  consentId: string
  storedScopes: DataScope[]
  accounts: { received: number; stored: number; rejected: number }
  transactions: { received: number; stored: number; duplicates: number; rejected: number }
  rejections: { path: string; code: RejectionCode; field?: string }[]
  rejectionsTruncated: boolean
}

// Request schema. Structure is strict (unknown properties are dropped by the validator before the
// handler sees them, so stray personal fields are never even parsed); field CONTENT is checked by
// the normaliser, per item, so one bad row does not fail a push.
const looseValue = { type: ['string', 'number'] }
export const ingestBodySchema = {
  type: 'object',
  required: ['consentId', 'source', 'accounts'],
  additionalProperties: false,
  properties: {
    format: { type: 'string', maxLength: 40 },
    consentId: { type: 'string', maxLength: 64 },
    source: { type: 'string', enum: [...SOURCES] },
    asOf: { type: 'string', maxLength: 40 },
    accounts: {
      type: 'array', minItems: 1, maxItems: MAX_ACCOUNTS,
      items: {
        type: 'object',
        required: ['type', 'institution', 'accountRef'],
        additionalProperties: false,
        properties: {
          type: { type: 'string', enum: [...ALL_ASSET_TYPES] },
          institution: { type: 'string', minLength: 1, maxLength: 120 },
          accountRef: { type: 'string', minLength: 1, maxLength: 80 },
          holding: { type: 'string', enum: ['single', 'joint'] },
          nominee: { type: 'string', enum: ['registered', 'not_registered', 'unknown'] },
          currentValue: looseValue,
          valuedAt: { type: 'string', maxLength: 40 },
          details: { type: 'object', maxProperties: 30 },
          transactions: {
            type: 'object',
            additionalProperties: false,
            required: ['items'],
            properties: {
              items: {
                type: 'array', maxItems: MAX_TRANSACTIONS,
                items: {
                  type: 'object',
                  required: ['date', 'amount'],
                  additionalProperties: false,
                  properties: {
                    txnId: { type: 'string', maxLength: 100 },
                    date: { type: 'string', maxLength: 40 },
                    amount: looseValue,
                    type: { type: 'string', maxLength: 20 },
                    mode: { type: 'string', maxLength: 30 },
                    narration: { type: 'string', maxLength: 500 },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const

interface TxnRow {
  fingerprint: string; bookedOn: string; direction: string; amount: number; category: string
  mode: string | null; counterpartyHash: string | null
}

export async function ingestCustomerData(
  client: pg.PoolClient, ctx: TenantContext, customerId: string, payload: IngestPayload,
  actor: ApiActor, rawBody: Buffer | undefined
): Promise<IngestSummary> {
  if (payload.format !== undefined && payload.format !== INGEST_FORMAT) {
    // TODO(verify with vendor docs): a ReBIT FI adapter (sources.ts) will accept AA FI documents
    // once the schema version our partners use is confirmed. Until then only our own format.
    throw new ApiError(422, 'FORMAT_NOT_SUPPORTED', `Only ${INGEST_FORMAT} is accepted. Convert the data to that format (see the ingest schema docs).`, { supported: [INGEST_FORMAT] })
  }
  const txnTotal = payload.accounts.reduce((n, a) => n + (a.transactions?.items.length ?? 0), 0)
  if (txnTotal > MAX_TRANSACTIONS) {
    throw new ApiError(413, 'TOO_MANY_TRANSACTIONS', `At most ${MAX_TRANSACTIONS} transactions per request; split the push`, { limit: MAX_TRANSACTIONS })
  }

  await getCustomer(client, ctx, customerId, { lock: true })
  // The consent must be this customer's, valid now, and is locked so a concurrent revocation
  // waits for this push to commit (its deletion then removes what was pushed)
  let purpose: string
  try {
    purpose = (await getConsent(client, ctx, payload.consentId)).purpose
  } catch (err) {
    if (err instanceof ApiError && err.code === 'CONSENT_NOT_FOUND') {
      throw new ApiError(403, 'CONSENT_REQUIRED', 'consentId does not name a consent recorded for this customer', { reason: 'consent_not_found', consentId: payload.consentId })
    }
    throw err
  }
  const grant = await requireConsent(client, ctx, customerId, { purpose, scopes: DATA_SCOPES, consentId: payload.consentId, lock: true })
    .catch((err: unknown) => {
      if (err instanceof ApiError && (err.details as { reason?: string } | undefined)?.reason === 'consent_not_found_for_purpose') {
        throw new ApiError(403, 'CONSENT_REQUIRED', 'consentId does not name a consent recorded for this customer', { reason: 'consent_not_found', consentId: payload.consentId })
      }
      throw err
    })
  const allowed = new Set<DataScope>(grant.allowedScopes)

  const source = payload.source
  let asOfDate: string
  try {
    asOfDate = payload.asOf ? assertDateInRange(parseDate(payload.asOf)) : todayIst()
  } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', 'asOf must be a valid date, not in the future', { fields: [{ field: 'asOf', rule: 'format' }] })
  }

  const batch = (await tenantRows(client, ctx, `
    INSERT INTO b2b.ingest_batches (org_id, environment, customer_id, consent_id, source, format, payload_sha256, api_key_id, request_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, org_id, environment`,
    [ctx.orgId, ctx.environment, customerId, grant.consent.id, source, INGEST_FORMAT,
     createHash('sha256').update(rawBody ?? JSON.stringify(payload)).digest('hex'), actor.apiKeyId, actor.requestId ?? null]))[0]
  const batchId = batch.id as string

  const rejections: IngestSummary['rejections'] = []
  let rejectedCount = 0
  const reject = (path: string, code: RejectionCode, field?: string) => {
    rejectedCount++
    if (rejections.length < MAX_REJECTIONS_LISTED) rejections.push({ path, code, ...(field ? { field } : {}) })
  }
  const counts = { accReceived: payload.accounts.length, accStored: 0, accRejected: 0, txReceived: txnTotal, txStored: 0, txDup: 0, txRejected: 0 }
  const storedScopes = new Set<DataScope>()

  for (const [i, acc] of payload.accounts.entries()) {
    const path = `accounts[${i}]`
    const items = acc.transactions?.items ?? []
    const scope = scopeOfAssetType(acc.type)!
    if (!allowed.has(scope)) {
      reject(path, 'OUT_OF_CONSENT_SCOPE', 'type')
      counts.accRejected++
      counts.txRejected += items.length
      continue
    }
    let identity: ReturnType<typeof accountIdentity>
    let value: number | null = null
    let valuedAt: string = asOfDate
    try {
      identity = accountIdentity(ctx, acc.institution, acc.accountRef)
      if (acc.currentValue !== undefined) {
        const a = parseAmount(acc.currentValue)
        if (a.negative) throw new ItemRejected('INVALID_AMOUNT', 'currentValue')
        value = a.value
      }
      if (acc.valuedAt !== undefined) valuedAt = assertDateInRange(parseDate(acc.valuedAt))
    } catch (err) {
      if (!(err instanceof ItemRejected)) throw err
      reject(path, err.code, err.field ?? (err.code === 'INVALID_AMOUNT' ? 'currentValue' : err.code.includes('DATE') ? 'valuedAt' : undefined))
      counts.accRejected++
      counts.txRejected += items.length
      continue
    }
    const details = normaliseDetails(acc.details)
    for (const k of details.invalid) reject(`${path}.details`, 'INVALID_DETAIL', k)
    for (const k of details.ignored) reject(`${path}.details`, 'UNKNOWN_DETAIL_IGNORED', k)

    const account = (await tenantRows(client, ctx, `
      INSERT INTO b2b.customer_accounts
        (org_id, environment, customer_id, data_scope, asset_type, institution_name, account_ref_hash, masked_ref,
         holding, nominee_status, current_value, value_source, valued_at, attributes, source, last_batch_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (org_id, environment, customer_id, account_ref_hash) DO UPDATE SET
        data_scope = EXCLUDED.data_scope, asset_type = EXCLUDED.asset_type, institution_name = EXCLUDED.institution_name,
        masked_ref = EXCLUDED.masked_ref,
        holding = CASE WHEN EXCLUDED.holding = 'unknown' THEN b2b.customer_accounts.holding ELSE EXCLUDED.holding END,
        nominee_status = CASE WHEN EXCLUDED.nominee_status = 'unknown' THEN b2b.customer_accounts.nominee_status ELSE EXCLUDED.nominee_status END,
        current_value = COALESCE(EXCLUDED.current_value, b2b.customer_accounts.current_value),
        value_source = EXCLUDED.value_source,
        valued_at = CASE WHEN EXCLUDED.current_value IS NULL THEN b2b.customer_accounts.valued_at ELSE EXCLUDED.valued_at END,
        attributes = b2b.customer_accounts.attributes || EXCLUDED.attributes,
        source = EXCLUDED.source, last_batch_id = EXCLUDED.last_batch_id, updated_at = NOW()
      RETURNING id, org_id, environment`,
      [ctx.orgId, ctx.environment, customerId, scope, acc.type, acc.institution.trim(), identity.refHash, identity.maskedRef,
       acc.holding ?? 'unknown', acc.nominee ?? 'unknown', value, source === 'self_declared' ? 'self_declared' : 'reported',
       valuedAt, JSON.stringify(details.attributes), source, batchId]))[0]
    counts.accStored++
    storedScopes.add(scope)

    if (!items.length) continue
    if (!allowed.has('transactions')) {
      reject(`${path}.transactions`, 'OUT_OF_CONSENT_SCOPE')
      counts.txRejected += items.length
      continue
    }
    const rows: TxnRow[] = []
    const seen = new Map<string, number>()
    for (const [j, t] of items.entries()) {
      try {
        const amount = parseAmount(t.amount)
        if (amount.value === 0) throw new ItemRejected('INVALID_AMOUNT')
        const direction = parseDirection(t.type, amount.negative)
        const date = assertDateInRange(parseDate(t.date), { notBefore: '1990-01-01' })
        const narration = typeof t.narration === 'string' ? t.narration : ''
        const mode = parseMode(t.mode, narration)
        const txnId = typeof t.txnId === 'string' && t.txnId.trim() ? t.txnId : null
        const dupKey = `${date}|${direction}|${amount.value}|${narration}`
        const ordinal = txnId ? 0 : (seen.get(dupKey) ?? 0)
        if (!txnId) seen.set(dupKey, ordinal + 1)
        rows.push({
          fingerprint: transactionFingerprint(identity.refHash, { txnId, date, direction, amount: amount.value, narration }, ordinal),
          bookedOn: date, direction, amount: amount.value,
          category: classify(direction, mode, narration), mode,
          counterpartyHash: counterpartyHash(ctx, narration),
        })
      } catch (err) {
        if (!(err instanceof ItemRejected)) throw err
        reject(`${path}.transactions.items[${j}]`, err.code)
        counts.txRejected++
      }
    }
    if (rows.length) {
      const inserted = await client.query(`
        INSERT INTO b2b.customer_transactions
          (org_id, environment, customer_id, account_id, batch_id, fingerprint, booked_on, direction, amount, category, mode, counterparty_hash)
        SELECT $1, $2, $3, $4, $5, f, d, dir, amt, cat, m, cp
          FROM unnest($6::text[], $7::date[], $8::text[], $9::numeric[], $10::text[], $11::text[], $12::text[]) AS u(f, d, dir, amt, cat, m, cp)
        ON CONFLICT (org_id, environment, account_id, fingerprint) DO NOTHING`,
        [ctx.orgId, ctx.environment, customerId, account.id, batchId,
         rows.map(r => r.fingerprint), rows.map(r => r.bookedOn), rows.map(r => r.direction), rows.map(r => r.amount),
         rows.map(r => r.category), rows.map(r => r.mode), rows.map(r => r.counterpartyHash)])
      counts.txStored += inserted.rowCount ?? 0
      counts.txDup += rows.length - (inserted.rowCount ?? 0)
      storedScopes.add('transactions')
    }
  }

  await client.query(`
    UPDATE b2b.ingest_batches SET accounts_received = $2, accounts_stored = $3, txns_received = $4, txns_stored = $5,
           txns_duplicate = $6, items_rejected = $7
     WHERE id = $1`, [batchId, counts.accReceived, counts.accStored, counts.txReceived, counts.txStored, counts.txDup, counts.accRejected + counts.txRejected])

  await appendAuditEvent(client, ctx.orgId, {
    action: 'data.ingested', ...auditActor(actor),
    environment: ctx.environment, resourceType: 'end_customer', resourceId: customerId, consentId: grant.consent.id,
    requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
    metadata: {
      batchId, source, scopes: DATA_SCOPES.filter(s => storedScopes.has(s)),
      accountsStored: counts.accStored, transactionsStored: counts.txStored, duplicates: counts.txDup, rejected: counts.accRejected + counts.txRejected,
    },
  })

  if (counts.accStored + counts.txStored > 0) {
    await emitEvent(client, ctx, 'data.refreshed', {
      customerId, batchId, consentId: grant.consent.id, storedScopes: DATA_SCOPES.filter(s => storedScopes.has(s)),
      accountsStored: counts.accStored, transactionsStored: counts.txStored,
    })
  }

  return {
    batchId,
    consentId: grant.consent.id,
    storedScopes: DATA_SCOPES.filter(s => storedScopes.has(s)),
    accounts: { received: counts.accReceived, stored: counts.accStored, rejected: counts.accRejected },
    transactions: { received: counts.txReceived, stored: counts.txStored, duplicates: counts.txDup, rejected: counts.txRejected },
    rejections,
    rejectionsTruncated: rejectedCount > rejections.length,
  }
}
