import type pg from 'pg'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { withTenant, tenantRows, type TenantContext } from '../tenancy/context.js'
import { auditDataAccess, requireConsent, type ConsentGrant } from '../consent/enforcement.js'
import { ASSET_TYPES, type DataScope, type HoldingScope } from '../consent/vocabulary.js'
import { decodeCursor, pageLimit, paginationQuery, toPage } from '../http/pagination.js'
import { todayIst } from '../ingest/normalise.js'
import { computeNetWorth, type HoldingRow } from '../insights/networth.js'
import { computeCashflow, type TxnRow } from '../insights/cashflow.js'
import { computeInsuranceGaps, type GapHolding } from '../insights/insuranceGaps.js'
import { actorOf } from './customers.js'
import { ConsentUsed, DataFreshness, Holding, Pagination, ScopeCoverage, component, customerParams, purposeQuery, successOf } from './schemas.js'

// Consent-gated reads. Each one: the caller states a purpose; requireConsent() picks the valid
// consent; only the scopes it covers are read (the rest are listed as omitted); the read is
// audited with key and consent in the same transaction; responses carry data-freshness metadata.

const HOLDING_SCOPES = Object.keys(ASSET_TYPES) as HoldingScope[]
const MAX_ANALYSED_HOLDINGS = 5000

interface Gate { scopes: readonly DataScope[]; mustCover?: readonly DataScope[]; endpoint: string }

async function consentedRead<T>(req: FastifyRequest, gate: Gate, fn: (c: pg.PoolClient, ctx: TenantContext, grant: ConsentGrant, customerId: string) => Promise<T>): Promise<T> {
  const { customerId } = req.params as { customerId: string }
  const { purpose, consentId } = req.query as { purpose: string; consentId?: string }
  const ctx = req.tenant!
  return withTenant(ctx, async c => {
    const grant = await requireConsent(c, ctx, customerId, { purpose, scopes: gate.scopes, mustCover: gate.mustCover, consentId })
    const result = await fn(c, ctx, grant, customerId)
    await auditDataAccess(c, ctx, grant, actorOf(req), { endpoint: gate.endpoint })
    return result
  })
}

const consentBlock = (g: ConsentGrant) => ({ id: g.consent.id, purpose: g.consent.purpose, expiresAt: g.consent.expiresAt })
const scopeBlock = (g: ConsentGrant) => ({ included: g.allowedScopes, omitted: g.omittedScopes })
const holdingScopesOf = (g: ConsentGrant) => g.allowedScopes.filter((s): s is HoldingScope => (HOLDING_SCOPES as string[]).includes(s))

async function lastUpdated(c: pg.PoolClient, ctx: TenantContext, customerId: string): Promise<string | null> {
  const r = await c.query(`SELECT max(received_at) AS at FROM b2b.ingest_batches WHERE customer_id = $1 AND org_id = $2 AND environment = $3`,
    [customerId, ctx.orgId, ctx.environment])
  return r.rows[0]?.at ? new Date(r.rows[0].at as string).toISOString() : null
}

async function loadHoldings(c: pg.PoolClient, ctx: TenantContext, customerId: string, scopes: string[]) {
  return tenantRows(c, ctx, `
    SELECT id, org_id, environment, data_scope, asset_type, institution_name, masked_ref, nominee_status, current_value,
           value_source, valued_at::text AS valued_at, attributes
      FROM b2b.customer_accounts
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND data_scope = ANY($4::text[])
     ORDER BY data_scope, asset_type, id LIMIT ${MAX_ANALYSED_HOLDINGS}`, [customerId, ctx.orgId, ctx.environment, scopes])
}

const purposeQs = (extra: Record<string, unknown> = {}) => ({ type: 'object', required: ['purpose'], properties: { ...purposeQuery, ...extra } })
const CONSENT_ERRORS = '403 CONSENT_REQUIRED (no valid consent for the purpose, revoked, or not covering the data) or 403 CONSENT_EXPIRED.'

// ---- response schemas ------------------------------------------------------------------------

const money = { type: 'number', description: 'Indian rupees' }
const NetWorthData = component('NetWorth', {
  type: 'object',
  required: ['customerId', 'consent', 'scopes', 'asOf', 'totals', 'byCategory', 'byType', 'valueSources', 'completeness', 'dataFreshness'],
  properties: {
    customerId: { type: 'string', format: 'uuid' }, consent: ConsentUsed, scopes: ScopeCoverage, asOf: { type: 'string', format: 'date' },
    totals: { type: 'object', required: ['assets', 'liabilities', 'netWorth', 'currency'], properties: { assets: money, liabilities: money, netWorth: money, currency: { const: 'INR' } } },
    byCategory: { type: 'array', items: { type: 'object', required: ['category', 'total', 'holdings'], properties: { category: { type: 'string' }, total: money, holdings: { type: 'integer' } } } },
    byType: { type: 'array', items: { type: 'object', required: ['type', 'category', 'total', 'holdings'], properties: { type: { type: 'string' }, category: { type: 'string' }, total: money, holdings: { type: 'integer' } } } },
    valueSources: { type: 'object', required: ['reported', 'selfDeclared'], description: 'Asset value by source; self-declared values are not verified', properties: { reported: money, selfDeclared: money } },
    completeness: {
      type: 'object', required: ['partial', 'reasons', 'holdingsWithoutValue'],
      properties: {
        partial: { type: 'boolean', description: 'True when consent does not cover liabilities or some assets, or values are missing: treat the total as incomplete' },
        reasons: { type: 'array', items: { enum: ['LIABILITIES_NOT_CONSENTED', 'SOME_ASSET_SCOPES_NOT_CONSENTED', 'HOLDINGS_WITHOUT_VALUE', 'INCLUDES_SELF_DECLARED_VALUES', 'STALE_VALUATIONS'] } },
        holdingsWithoutValue: { type: 'integer' },
      },
    },
    dataFreshness: DataFreshness,
  },
})

const monthTotals = {
  type: 'object', required: ['month', 'partial', 'transactions', 'income', 'otherInflows', 'obligations', 'spending', 'otherOutflows', 'net'],
  properties: {
    month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' }, partial: { type: 'boolean' }, transactions: { type: 'integer' },
    income: money, otherInflows: money, obligations: money, spending: money, otherOutflows: money,
    net: { ...money, description: 'income - obligations - spending' },
  },
}
const recurring = {
  type: 'object', required: ['ref', 'category', 'kind', 'frequency', 'typicalAmount', 'dayOfMonth', 'occurrences', 'firstSeen', 'lastSeen', 'active'],
  properties: {
    ref: { type: 'string', description: 'Opaque, stable reference to the counterparty (no name or account number)' },
    category: { type: 'string' }, kind: { enum: ['obligation', 'regular_payment', 'income'] }, frequency: { enum: ['monthly', 'quarterly'] },
    typicalAmount: money, dayOfMonth: { type: 'integer' }, occurrences: { type: 'integer' },
    firstSeen: { type: 'string', format: 'date' }, lastSeen: { type: 'string', format: 'date' }, active: { type: 'boolean' },
  },
}
const CashflowData = component('Cashflow', {
  type: 'object', required: ['customerId', 'consent', 'scopes', 'period', 'monthly', 'categories', 'summary', 'recurring', 'dataFreshness'],
  properties: {
    customerId: { type: 'string', format: 'uuid' }, consent: ConsentUsed, scopes: ScopeCoverage,
    period: {
      type: 'object', required: ['from', 'to', 'months', 'fullMonths', 'firstTransaction', 'lastTransaction'],
      properties: {
        from: { type: 'string' }, to: { type: 'string' }, months: { type: 'integer' }, fullMonths: { type: 'integer' },
        firstTransaction: { type: ['string', 'null'], format: 'date' }, lastTransaction: { type: ['string', 'null'], format: 'date' },
      },
    },
    monthly: { type: 'array', items: monthTotals },
    categories: {
      type: 'array',
      items: {
        type: 'object', required: ['category', 'group', 'direction', 'total', 'monthlyAverage', 'monthsPresent'],
        properties: { category: { type: 'string' }, group: { enum: ['income', 'otherInflows', 'obligations', 'spending', 'otherOutflows'] }, direction: { enum: ['credit', 'debit'] }, total: money, monthlyAverage: money, monthsPresent: { type: 'integer' } },
      },
    },
    summary: {
      type: 'object', required: ['averageMonthlyIncome', 'averageMonthlyObligations', 'averageMonthlySpending', 'averageMonthlyNet', 'monthsWithIncome', 'incomeVariability'],
      description: 'Averages over full months only',
      properties: {
        averageMonthlyIncome: money, averageMonthlyObligations: money, averageMonthlySpending: money, averageMonthlyNet: money,
        monthsWithIncome: { type: 'integer' },
        incomeVariability: { type: ['number', 'null'], description: 'Coefficient of variation of monthly income (lower is steadier); null with fewer than 3 full months' },
      },
    },
    recurring: { type: 'object', required: ['obligations', 'income'], properties: { obligations: { type: 'array', items: recurring }, income: { type: 'array', items: recurring } } },
    dataFreshness: DataFreshness,
  },
})

const nullableNumber = { type: ['number', 'null'] }
const InsuranceGapsData = component('InsuranceGaps', {
  type: 'object', required: ['customerId', 'consent', 'scopes', 'asOf', 'methodology', 'coverage', 'policies', 'nomineeGaps', 'reasonCodes', 'disclaimer', 'dataFreshness'],
  properties: {
    customerId: { type: 'string', format: 'uuid' }, consent: ConsentUsed, scopes: ScopeCoverage, asOf: { type: 'string', format: 'date' },
    methodology: { type: 'object', required: ['id', 'version', 'notes'], properties: { id: { type: 'string' }, version: { type: 'string' }, notes: { type: 'array', items: { type: 'string' } } } },
    coverage: {
      type: 'object', required: ['life', 'health'],
      properties: {
        life: {
          type: 'object', required: ['status', 'totalSumAssured', 'estimatedNeed', 'gap', 'basis', 'reasons'],
          properties: {
            status: { enum: ['adequate', 'gap', 'none', 'not_assessed'] }, totalSumAssured: money, estimatedNeed: nullableNumber, gap: nullableNumber,
            basis: { type: ['object', 'null'], additionalProperties: true }, reasons: { type: 'array', items: { type: 'string' } },
          },
        },
        health: { type: 'object', required: ['status', 'totalSumAssured', 'baseline'], properties: { status: { enum: ['adequate', 'below_baseline', 'none'] }, totalSumAssured: money, baseline: money } },
      },
    },
    policies: {
      type: 'array',
      items: {
        type: 'object', required: ['holdingId', 'type', 'institution', 'maskedRef', 'sumAssured', 'premiumAmount', 'premiumFrequency', 'policyEndDate', 'status', 'nominee'],
        properties: {
          holdingId: { type: 'string', format: 'uuid' }, type: { type: 'string' }, institution: { type: ['string', 'null'] }, maskedRef: { type: ['string', 'null'] },
          sumAssured: nullableNumber, premiumAmount: nullableNumber, premiumFrequency: { type: ['string', 'null'] }, policyEndDate: { type: ['string', 'null'], format: 'date' },
          status: { enum: ['active', 'expiring', 'ended', 'unknown'] }, nominee: { enum: ['registered', 'not_registered', 'unknown'] },
          possiblyUnclaimedAmount: { ...money, description: 'Maturity amount of an ended policy: a lead to check, not proof of an unclaimed amount' },
        },
      },
    },
    nomineeGaps: {
      type: 'object', required: ['holdingsChecked', 'notRegistered', 'unknown', 'valueWithoutNominee', 'items'],
      properties: {
        holdingsChecked: { type: 'integer' }, notRegistered: { type: 'integer' }, unknown: { type: 'integer' }, valueWithoutNominee: money,
        items: {
          type: 'array',
          items: {
            type: 'object', required: ['holdingId', 'category', 'type', 'institution', 'maskedRef', 'nominee', 'value'],
            properties: {
              holdingId: { type: 'string', format: 'uuid' }, category: { type: 'string' }, type: { type: 'string' }, institution: { type: ['string', 'null'] },
              maskedRef: { type: ['string', 'null'] }, nominee: { enum: ['not_registered', 'unknown'] }, value: nullableNumber,
            },
          },
        },
      },
    },
    reasonCodes: { type: 'array', items: { type: 'string' } },
    disclaimer: { type: 'string' },
    dataFreshness: DataFreshness,
  },
})

// ---- routes ------------------------------------------------------------------------------------

export function registerDataRoutes(app: FastifyInstance): void {
  app.get('/customers/:customerId/assets', {
    config: { scopes: ['assets:read'] },
    schema: {
      operationId: 'listHoldings', summary: 'Unified holdings view', tags: ['Customer data'],
      description: `Accounts, investments, insurance, liabilities and property the consent covers. ${CONSENT_ERRORS}`,
      params: customerParams, querystring: purposeQs(paginationQuery),
      response: {
        200: successOf({
          type: 'object', required: ['customerId', 'consent', 'scopes', 'holdings', 'dataFreshness'],
          properties: { customerId: { type: 'string', format: 'uuid' }, consent: ConsentUsed, scopes: ScopeCoverage, holdings: { type: 'array', items: Holding }, dataFreshness: DataFreshness },
        }, { pagination: Pagination }),
      },
    },
  }, async (req) => {
    const q = req.query as { cursor?: string; limit?: number }
    const limit = pageLimit(q.limit)
    const after = decodeCursor('holdings', q.cursor, 3)
    return consentedRead(req, { scopes: HOLDING_SCOPES, endpoint: 'GET /v1/customers/{id}/assets' }, async (c, ctx, grant, customerId) => {
      const rows = await tenantRows(c, ctx, `
        SELECT id, org_id, environment, data_scope, asset_type, institution_name, masked_ref, holding, nominee_status,
               current_value, value_source, valued_at::text AS valued_at, attributes, source
          FROM b2b.customer_accounts
         WHERE customer_id = $1 AND org_id = $2 AND environment = $3 AND data_scope = ANY($4::text[])
           AND ($5::text IS NULL OR (data_scope, asset_type, id) > ($5::text, $6::text, $7::uuid))
         ORDER BY data_scope, asset_type, id
         LIMIT $8`,
        [customerId, ctx.orgId, ctx.environment, holdingScopesOf(grant), after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null, limit + 1])
      const page = toPage('holdings', rows, limit, r => [r.data_scope as string, r.asset_type as string, r.id as string], r => ({
        id: r.id, category: r.data_scope, type: r.asset_type, institution: r.institution_name, maskedRef: r.masked_ref,
        holding: r.holding, nominee: r.nominee_status,
        value: r.current_value === null ? null : { amount: Number(r.current_value), currency: 'INR', source: r.value_source, asOf: (r.valued_at as string | null) ?? null },
        details: r.attributes, dataSource: r.source,
      }))
      return {
        success: true,
        data: { customerId, consent: consentBlock(grant), scopes: scopeBlock(grant), holdings: page.items, dataFreshness: { lastUpdatedAt: await lastUpdated(c, ctx, customerId) } },
        pagination: { nextCursor: page.nextCursor, limit },
      }
    })
  })

  app.get('/customers/:customerId/networth', {
    config: { scopes: ['assets:read'] },
    schema: {
      operationId: 'getNetWorth', summary: 'Net worth with breakdown', tags: ['Customer data'],
      description: `Assets minus liabilities over the consented scopes. completeness.partial is true when the consent leaves out liabilities or some assets, or values are missing. ${CONSENT_ERRORS}`,
      params: customerParams, querystring: purposeQs(), response: { 200: successOf(NetWorthData) },
    },
  }, async (req) => consentedRead(req, { scopes: HOLDING_SCOPES, endpoint: 'GET /v1/customers/{id}/networth' }, async (c, ctx, grant, customerId) => {
    const asOf = todayIst()
    const rows = await loadHoldings(c, ctx, customerId, holdingScopesOf(grant))
    const nw = computeNetWorth(rows as unknown as HoldingRow[], grant.omittedScopes, asOf)
    return {
      success: true,
      data: {
        customerId, consent: consentBlock(grant), scopes: scopeBlock(grant), asOf,
        totals: nw.totals, byCategory: nw.byCategory, byType: nw.byType, valueSources: nw.valueSources, completeness: nw.completeness,
        dataFreshness: { lastUpdatedAt: await lastUpdated(c, ctx, customerId), oldestValuationDate: nw.freshness.oldestValuationDate, staleValuations: nw.freshness.staleValuations },
      },
    }
  }))

  app.get('/customers/:customerId/cashflow', {
    config: { scopes: ['cashflow:read'] },
    schema: {
      operationId: 'getCashflow', summary: 'Income, spending and recurring obligations', tags: ['Customer data'],
      description: `Monthly totals by group, category totals, and recurring payments and income detected from categorised transactions. No narrations or counterparties are returned. Needs a consent covering transactions. ${CONSENT_ERRORS}`,
      params: customerParams,
      querystring: purposeQs({ months: { type: 'integer', minimum: 1, maximum: 24, default: 12, description: 'Months of history, ending with the latest transaction month' } }),
      response: { 200: successOf(CashflowData) },
    },
  }, async (req) => consentedRead(req, { scopes: ['transactions'], mustCover: ['transactions'], endpoint: 'GET /v1/customers/{id}/cashflow' }, async (c, ctx, grant, customerId) => {
    const months = (req.query as { months?: number }).months ?? 12
    const cf = computeCashflow(await loadTransactions(c, ctx, customerId, months), { months, today: todayIst() })
    return {
      success: true,
      data: { customerId, consent: consentBlock(grant), scopes: scopeBlock(grant), ...cf, dataFreshness: { lastUpdatedAt: await lastUpdated(c, ctx, customerId) } },
    }
  }))

  app.get('/customers/:customerId/insurance-gaps', {
    config: { scopes: ['assets:read'] },
    schema: {
      operationId: 'getInsuranceGaps', summary: 'Insurance coverage and nominee gaps', tags: ['Customer data'],
      description: `Rule-of-thumb coverage gaps (versioned methodology returned with the result) and holdings without a registered nominee. Needs a consent covering insurance; income (transactions) and liabilities sharpen the life-cover estimate. Decision support, not advice. ${CONSENT_ERRORS}`,
      params: customerParams, querystring: purposeQs(), response: { 200: successOf(InsuranceGapsData) },
    },
  }, async (req) => consentedRead(req, {
    scopes: ['insurance', 'accounts', 'investments', 'liabilities', 'property', 'transactions'], mustCover: ['insurance'], endpoint: 'GET /v1/customers/{id}/insurance-gaps',
  }, async (c, ctx, grant, customerId) => {
    const asOf = todayIst()
    const holdings = await loadHoldings(c, ctx, customerId, holdingScopesOf(grant))
    let monthlyIncome: number | null = null
    let fullMonths = 0
    const txConsented = grant.allowedScopes.includes('transactions')
    if (txConsented) {
      const cf = computeCashflow(await loadTransactions(c, ctx, customerId, 12), { months: 12, today: asOf })
      fullMonths = cf.period.fullMonths
      if (fullMonths >= 3) monthlyIncome = cf.summary.averageMonthlyIncome
    }
    const liabilities = grant.allowedScopes.includes('liabilities')
      ? holdings.filter(h => h.data_scope === 'liabilities').reduce((s, h) => s + Number(h.current_value ?? 0), 0)
      : null
    const gaps = computeInsuranceGaps({
      holdings: holdings as unknown as GapHolding[], monthlyIncome, incomeFullMonths: fullMonths, transactionsConsented: txConsented, liabilities, asOf,
    })
    return {
      success: true,
      data: { customerId, consent: consentBlock(grant), scopes: scopeBlock(grant), asOf, ...gaps, dataFreshness: { lastUpdatedAt: await lastUpdated(c, ctx, customerId) } },
    }
  }))
}

async function loadTransactions(c: pg.PoolClient, ctx: TenantContext, customerId: string, months: number): Promise<TxnRow[]> {
  // Window: `months` months back from the latest transaction (computeCashflow trims precisely)
  return (await tenantRows(c, ctx, `
    SELECT booked_on::text AS booked_on, direction, amount, category, counterparty_hash, org_id, environment
      FROM b2b.customer_transactions
     WHERE customer_id = $1 AND org_id = $2 AND environment = $3
       AND booked_on > (SELECT max(booked_on) FROM b2b.customer_transactions WHERE customer_id = $1) - make_interval(months => $4)
     ORDER BY booked_on`, [customerId, ctx.orgId, ctx.environment, months + 1])) as unknown as TxnRow[]
}

