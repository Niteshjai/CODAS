import type { FastifyInstance } from 'fastify'
import { withTenant, tenantRows } from '../tenancy/context.js'
import { auditDataAccess, requireConsent } from '../consent/enforcement.js'
import { ASSET_TYPES, type HoldingScope } from '../consent/vocabulary.js'
import { computeCashflow } from '../insights/cashflow.js'
import { loadHoldings, loadTransactions } from '../insights/load.js'
import { todayIst } from '../ingest/normalise.js'
import { pageLimit, paginationQuery } from '../http/pagination.js'
import { computeWealthSummary, WEALTH_METHODOLOGY } from '../packs/wealth.js'
import { estatePdf } from '../packs/estate.js'
import { FEEDBACK_REASONS, getPackResult, listAssessments, requestPack, submitFeedback, type ResourceType } from '../packs/results.js'
import { actorOf } from './customers.js'
import { getCustomer } from '../customers/customers.js'
import { ConsentUsed, DataFreshness, ErrorEnvelope, ScopeCoverage, component, customerParams, listOf, purposeQuery, successOf } from './schemas.js'

// Use-case packs: lending assessments and estate reports (asynchronous), wealth summary
// (synchronous). Key scopes: score:read for assessments, estate:read for estate reports,
// assets:read for the wealth summary.

const HOLDING_SCOPES = Object.keys(ASSET_TYPES) as HoldingScope[]
const money = { type: 'number', description: 'Indian rupees' }
const nNum = { type: ['number', 'null'] }
const nStr = { type: ['string', 'null'] }
const strings = { type: 'array', items: { type: 'string' } }
const uuid = { type: 'string', format: 'uuid' }

const Narrative = component('Narrative', {
  type: 'object', required: ['text', 'source', 'model', 'promptVersion'],
  description: 'Plain-language summary of the computed result. source "llm": written by the named model from pseudonymised, aggregated facts; "template": fixed text. It never changes the result.',
  properties: { text: { type: 'string' }, source: { enum: ['llm', 'template'] }, model: nStr, promptVersion: { type: 'string' } },
})
const ResultInputs = {
  type: 'object', required: ['consentId', 'scopesUsed', 'scopesNotConsented', 'holdingsConsidered'],
  description: 'Input data completeness: what the result was computed from',
  properties: { consentId: uuid, scopesUsed: strings, scopesNotConsented: strings, holdingsConsidered: { type: 'integer' }, transactionMonths: { type: 'integer' } },
}

const LendingResult = component('LendingAssessmentResult', {
  type: 'object',
  required: ['model', 'scoreBand', 'score', 'components', 'reasonCodes', 'reasons', 'metrics', 'obligations', 'collateral', 'dataQuality', 'humanReview', 'disclaimer', 'asOf', 'narrative', 'inputs'],
  properties: {
    model: { type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } },
    scoreBand: { enum: ['A', 'B', 'C', 'D', 'E', 'insufficient_data'], description: 'A is strongest. Decision support only: not an approval or rejection' },
    score: { type: ['integer', 'null'], minimum: 0, maximum: 100 },
    components: {
      type: 'array',
      items: { type: 'object', required: ['name', 'points', 'maxPoints', 'assessed', 'reasonCodes'], properties: { name: { type: 'string' }, points: { type: 'integer' }, maxPoints: { type: 'integer' }, assessed: { type: 'boolean' }, reasonCodes: strings } },
    },
    reasonCodes: { ...strings, description: 'Ordered by the points they cost' },
    reasons: { ...strings, description: 'The reason codes in plain language' },
    metrics: {
      type: 'object',
      required: ['averageMonthlyIncome', 'incomeVariability', 'fullMonthsOfHistory', 'existingMonthlyObligations', 'proposedEmi', 'foir', 'liquidAssets', 'monthsOfObligationsCovered', 'overdueAmount'],
      properties: {
        averageMonthlyIncome: money, incomeVariability: nNum, fullMonthsOfHistory: { type: 'integer' }, existingMonthlyObligations: money, proposedEmi: money,
        foir: { ...nNum, description: '(existing + proposed EMIs) / average monthly income' }, liquidAssets: money, monthsOfObligationsCovered: nNum, overdueAmount: money,
      },
    },
    obligations: {
      type: 'array',
      items: { type: 'object', required: ['source', 'type', 'monthlyAmount', 'notional'], properties: { source: { enum: ['declared', 'detected'] }, type: { type: 'string' }, monthlyAmount: money, notional: { type: 'boolean' } } },
    },
    collateral: {
      type: 'object', required: ['items', 'totalLendable', 'coverageOfRequest'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object', required: ['holdingId', 'type', 'value', 'valueSource', 'ltv', 'haircutReasons', 'lendableValue'],
            properties: { holdingId: uuid, type: { type: 'string' }, value: money, valueSource: { enum: ['reported', 'self_declared'] }, ltv: { type: 'number' }, haircutReasons: strings, lendableValue: money },
          },
        },
        totalLendable: money, coverageOfRequest: nNum,
      },
    },
    dataQuality: { type: 'object', required: ['completeness', 'flags'], properties: { completeness: { enum: ['full', 'partial', 'insufficient'] }, flags: strings } },
    humanReview: { type: 'object', required: ['required', 'reasons'], properties: { required: { type: 'boolean' }, reasons: strings } },
    disclaimer: { type: 'string' },
    asOf: { type: 'string', format: 'date' },
    narrative: Narrative,
    inputs: ResultInputs,
  },
})

const EstateItem = {
  type: 'object', required: ['holdingId', 'category', 'type', 'institution', 'maskedRef', 'ownership', 'nominee', 'value', 'valueSource', 'asOf', 'verification'],
  properties: {
    holdingId: uuid, category: { type: 'string' }, type: { type: 'string' }, institution: nStr, maskedRef: nStr, ownership: { type: 'string' },
    nominee: { enum: ['registered', 'not_registered', 'unknown'] }, value: nNum, valueSource: { enum: ['reported', 'self_declared'] }, asOf: nStr,
    verification: { enum: ['reported_by_institution', 'unverified'] },
  },
}
const EstateResult = component('EstateReportResult', {
  type: 'object', required: ['methodology', 'asOf', 'summary', 'inventory', 'liabilities', 'nomineeGaps', 'probableUnclaimed', 'disclaimers', 'narrative', 'inputs'],
  properties: {
    methodology: { type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } },
    asOf: { type: 'string', format: 'date' },
    summary: {
      type: 'object', required: ['assets', 'liabilities', 'netEstate', 'holdings', 'withoutRegisteredNominee', 'valueWithoutRegisteredNominee', 'leads'],
      properties: { assets: money, liabilities: money, netEstate: money, holdings: { type: 'integer' }, withoutRegisteredNominee: { type: 'integer' }, valueWithoutRegisteredNominee: money, leads: { type: 'integer' } },
    },
    inventory: { type: 'array', items: EstateItem },
    liabilities: { type: 'array', items: EstateItem },
    nomineeGaps: { type: 'array', items: EstateItem },
    probableUnclaimed: {
      type: 'array',
      items: {
        type: 'object', required: ['holdingId', 'type', 'institution', 'maskedRef', 'rule', 'confidence', 'estimatedValue', 'explanation', 'disclaimer'],
        properties: {
          holdingId: uuid, type: { type: 'string' }, institution: nStr, maskedRef: nStr, rule: { type: 'string' }, confidence: { enum: ['high', 'medium', 'low'] },
          estimatedValue: nNum, explanation: { type: 'string' }, disclaimer: { type: 'string', description: 'Every lead is a lead, not proof' },
        },
      },
    },
    disclaimers: strings,
    narrative: Narrative,
    inputs: ResultInputs,
  },
})

const packEnvelope = (name: string, result: object) => component(name, {
  type: 'object', required: ['id', 'customerId', 'consentId', 'status', 'createdAt', 'completedAt', 'failureCode', 'humanReview', 'result'],
  properties: {
    id: uuid, customerId: uuid, consentId: uuid,
    status: { enum: ['queued', 'running', 'completed', 'failed', 'cancelled', 'withdrawn'], description: 'withdrawn: the consent ended and the result was deleted' },
    createdAt: { type: 'string', format: 'date-time' }, completedAt: { type: ['string', 'null'], format: 'date-time' }, failureCode: nStr,
    humanReview: { type: 'object', required: ['required', 'disputed'], properties: { required: { type: 'boolean' }, disputed: { type: 'boolean' } } },
    result: { anyOf: [result, { type: 'null' }], description: 'Present when status is completed' },
  },
})
const Assessment = packEnvelope('Assessment', LendingResult)
const EstateReport = packEnvelope('EstateReport', EstateResult)

const Requested = component('PackRequested', {
  type: 'object', required: ['id', 'status', 'consentId', 'createdAt', 'links'],
  properties: { id: uuid, status: { const: 'queued' }, consentId: uuid, createdAt: { type: 'string', format: 'date-time' }, links: { type: 'object', required: ['self'], properties: { self: { type: 'string' } } } },
})
const Feedback = component('ResultFeedback', {
  type: 'object', required: ['id', 'kind', 'reasonCode', 'status', 'createdAt'],
  properties: { id: uuid, kind: { enum: ['feedback', 'dispute'] }, reasonCode: { type: 'string' }, status: { enum: ['open', 'resolved'] }, createdAt: { type: 'string', format: 'date-time' } },
})
const AssessmentSummary = component('AssessmentSummary', {
  type: 'object', required: ['id', 'status', 'scoreBand', 'model', 'humanReviewRequired', 'createdAt', 'completedAt'],
  properties: { id: uuid, status: { type: 'string' }, scoreBand: nStr, model: nStr, humanReviewRequired: { type: 'boolean' }, createdAt: { type: 'string', format: 'date-time' }, completedAt: { type: ['string', 'null'], format: 'date-time' } },
})
const WealthSummary = component('WealthSummary', {
  type: 'object', required: ['customerId', 'consent', 'scopes', 'methodology', 'totals', 'allocation', 'largestHoldings', 'liquidity', 'flags', 'dataFreshness'],
  properties: {
    customerId: uuid, consent: ConsentUsed, scopes: ScopeCoverage,
    methodology: { type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } },
    totals: { type: 'object', required: ['assets', 'financialAssets', 'liabilities', 'currency'], properties: { assets: money, financialAssets: money, liabilities: nNum, currency: { const: 'INR' } } },
    allocation: { type: 'array', items: { type: 'object', required: ['assetClass', 'value', 'share'], properties: { assetClass: { type: 'string' }, value: money, share: { type: 'number' } } } },
    largestHoldings: {
      type: 'array',
      items: { type: 'object', required: ['holdingId', 'type', 'assetClass', 'institution', 'value', 'share'], properties: { holdingId: uuid, type: { type: 'string' }, assetClass: { type: 'string' }, institution: nStr, value: money, share: { type: 'number' } } },
    },
    liquidity: { type: 'object', required: ['liquidAssets', 'illiquidAssets', 'monthsOfOutgoingsCovered'], properties: { liquidAssets: money, illiquidAssets: money, monthsOfOutgoingsCovered: nNum } },
    flags: { type: 'array', items: { type: 'object', required: ['code', 'detail'], properties: { code: { type: 'string' }, detail: { type: 'string' } } } },
    dataFreshness: DataFreshness,
  },
})

const idParams = (name: string) => ({ type: 'object', required: [name], properties: { [name]: { type: 'string', maxLength: 64 } } })
const feedbackBody = {
  type: 'object', additionalProperties: false, required: ['kind', 'reasonCode'],
  properties: {
    kind: { enum: ['feedback', 'dispute'] },
    reasonCode: { enum: [...new Set([...FEEDBACK_REASONS.feedback, ...FEEDBACK_REASONS.dispute])], description: `feedback: ${FEEDBACK_REASONS.feedback.join(', ')}; dispute: ${FEEDBACK_REASONS.dispute.join(', ')}` },
    comment: { type: 'string', maxLength: 1000, description: 'Optional; no personal data (refused if it looks like an identifier). Stored encrypted.' },
  },
}
const CONSENT_NOTE = 'Needs a valid consent for the purpose (403 CONSENT_REQUIRED / CONSENT_EXPIRED). The result is withdrawn if that consent later ends.'

export function registerPackRoutes(app: FastifyInstance): void {
  const requestRoute = (type: ResourceType, url: string, opts: { operationId: string; summary: string; description: string; tag: string; scope: 'score:read' | 'estate:read'; body: object; self: (id: string) => string }) =>
    app.post(url, {
      config: { scopes: [opts.scope] },
      schema: { operationId: opts.operationId, summary: opts.summary, tags: [opts.tag], description: `${opts.description} ${CONSENT_NOTE}`, params: customerParams, body: opts.body, response: { 202: successOf(Requested) } },
    }, async (req, reply) => {
      const { customerId } = req.params as { customerId: string }
      const r = await withTenant(req.tenant!, c => requestPack(c, req.tenant!, type, customerId, (req.body ?? {}) as { consentId?: string; loan?: unknown }, actorOf(req)))
      return reply.status(202).send({ success: true, data: { ...r, links: { self: opts.self(r.id) } } })
    })

  // ---- lending -----------------------------------------------------------------------------------
  requestRoute('assessment', '/customers/:customerId/assessments', {
    operationId: 'requestAssessment', summary: 'Request a credit-support assessment', tag: 'Lending', scope: 'score:read',
    description: 'Asynchronous. Uses the customer\'s credit_assessment consent. The result (GET /v1/assessments/{id}) is decision support: a score band, reason codes, FOIR, obligations, collateral after haircuts and data-quality flags. It never approves or rejects.',
    body: {
      type: 'object', additionalProperties: false,
      properties: {
        consentId: { type: 'string', maxLength: 64, description: 'Default: the valid credit_assessment consent that covers the most' },
        loan: {
          type: 'object', additionalProperties: false, description: 'The facility being considered (optional; used for FOIR and collateral coverage)',
          properties: { amount: { type: 'number' }, tenureMonths: { type: 'integer' }, annualRatePct: { type: 'number' }, proposedEmi: { type: 'number' } },
        },
      },
    },
    self: id => `/v1/assessments/${id}`,
  })

  app.get('/assessments/:assessmentId', {
    config: { scopes: ['score:read'] },
    schema: { operationId: 'getAssessment', summary: 'Get an assessment', tags: ['Lending'], params: idParams('assessmentId'), response: { 200: successOf(Assessment) } },
  }, async (req) => {
    const { assessmentId } = req.params as { assessmentId: string }
    return { success: true, data: await withTenant(req.tenant!, c => getPackResult(c, req.tenant!, 'assessment', assessmentId)) }
  })

  app.get('/customers/:customerId/assessments', {
    config: { scopes: ['score:read'] },
    schema: {
      operationId: 'listAssessments', summary: "List a customer's assessments", tags: ['Lending'], description: 'Newest first.',
      params: customerParams, querystring: { type: 'object', properties: { ...paginationQuery } }, response: { 200: listOf(AssessmentSummary) },
    },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const q = req.query as { cursor?: string; limit?: number }
    const limit = pageLimit(q.limit)
    const page = await withTenant(req.tenant!, async c => {
      await getCustomer(c, req.tenant!, customerId)
      return listAssessments(c, req.tenant!, customerId, { limit, cursor: q.cursor })
    })
    return { success: true, data: page.items, pagination: { nextCursor: page.nextCursor, limit } }
  })

  // ---- estate --------------------------------------------------------------------------------------
  requestRoute('estate_report', '/customers/:customerId/estate-reports', {
    operationId: 'requestEstateReport', summary: 'Request an estate and asset-discovery report', tag: 'Estate', scope: 'estate:read',
    description: 'Asynchronous. Uses the customer\'s estate_planning consent. The report (GET /v1/estate-reports/{id}, JSON or PDF) lists assets, nominee status and possible unclaimed assets; every lead carries a confidence label and is a lead, not proof.',
    body: { type: 'object', additionalProperties: false, properties: { consentId: { type: 'string', maxLength: 64 } } },
    self: id => `/v1/estate-reports/${id}`,
  })

  app.get('/estate-reports/:reportId', {
    config: {
      scopes: ['estate:read'],
      openapiResponses: {
        200: {
          description: 'The report: JSON by default, PDF with ?format=pdf (completed reports only)',
          content: { 'application/json': { schema: successOf(EstateReport) }, 'application/pdf': { schema: { type: 'string', contentMediaType: 'application/pdf' } } },
        },
        409: { description: 'PDF requested before the report completed (REPORT_NOT_READY)', content: { 'application/json': { schema: ErrorEnvelope } } },
      },
    },
    schema: {
      operationId: 'getEstateReport', summary: 'Get an estate report', tags: ['Estate'],
      params: idParams('reportId'), querystring: { type: 'object', properties: { format: { type: 'string', enum: ['json', 'pdf'], default: 'json' } } },
    },
  }, async (req, reply) => {
    const { reportId } = req.params as { reportId: string }
    const ctx = req.tenant!
    const { report, org } = await withTenant(ctx, async c => ({
      report: await getPackResult(c, ctx, 'estate_report', reportId),
      org: (await tenantRows(c, ctx, `SELECT id AS org_id, legal_name FROM b2b.organizations WHERE id = $1`, [ctx.orgId]))[0],
    }))
    if ((req.query as { format?: string }).format === 'pdf') {
      if (report.status !== 'completed' || !report.result) {
        return reply.status(409).send({ success: false, error: { code: 'REPORT_NOT_READY', message: `The report is ${report.status}; a PDF exists only for completed reports` } })
      }
      return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="estate-report-${report.id}.pdf"`).header('Cache-Control', 'no-store')
        .send(estatePdf(report.result, { reportId: report.id, organisation: String(org?.legal_name ?? ''), customerId: report.customerId, issuedAt: new Date() }))
    }
    return reply.send({ success: true, data: report })
  })

  // ---- feedback and disputes -----------------------------------------------------------------------
  for (const [type, url, param, scope, tag, opId] of [
    ['assessment', '/assessments/:assessmentId/feedback', 'assessmentId', 'score:read', 'Lending', 'submitAssessmentFeedback'],
    ['estate_report', '/estate-reports/:reportId/feedback', 'reportId', 'estate:read', 'Estate', 'submitEstateReportFeedback'],
  ] as const) {
    app.post(url, {
      config: { scopes: [scope] },
      schema: {
        operationId: opId, summary: 'Send feedback or open a dispute', tags: [tag],
        description: 'A dispute flags the result for human review (humanReview.disputed) and is recorded in the audit log.',
        params: idParams(param), body: feedbackBody, response: { 201: successOf(Feedback) },
      },
    }, async (req, reply) => {
      const id = (req.params as Record<string, string>)[param]
      const fb = await withTenant(req.tenant!, c => submitFeedback(c, req.tenant!, type, id, req.body as { kind: 'feedback' | 'dispute'; reasonCode: string; comment?: string }, actorOf(req)))
      return reply.status(201).send({ success: true, data: fb })
    })
  }

  // ---- wealth ----------------------------------------------------------------------------------------
  app.get('/customers/:customerId/wealth', {
    config: { scopes: ['assets:read'] },
    schema: {
      operationId: 'getWealthSummary', summary: 'Wealth summary: allocation, concentration and liquidity', tags: ['Wealth'],
      description: `Consolidated holdings by asset class with concentration and liquidity flags (methodology ${WEALTH_METHODOLOGY.id} ${WEALTH_METHODOLOGY.version}). Uses transactions, when consented, to compare liquid assets with monthly outgoings. Decision support, not advice. ${CONSENT_NOTE.split('.')[0]}.`,
      params: customerParams, querystring: { type: 'object', required: ['purpose'], properties: { ...purposeQuery } }, response: { 200: successOf(WealthSummary) },
    },
  }, async (req) => {
    const { customerId } = req.params as { customerId: string }
    const { purpose, consentId } = req.query as { purpose: string; consentId?: string }
    const ctx = req.tenant!
    return withTenant(ctx, async c => {
      const grant = await requireConsent(c, ctx, customerId, { purpose, scopes: [...HOLDING_SCOPES, 'transactions'], consentId })
      const holdings = await loadHoldings(c, ctx, customerId, grant.allowedScopes.filter(s => s !== 'transactions'))
      let monthlyOutgoings: number | null = null
      if (grant.allowedScopes.includes('transactions')) {
        const cf = computeCashflow(await loadTransactions(c, ctx, customerId, 12), { months: 12, today: todayIst() })
        if (cf.period.fullMonths >= 3) monthlyOutgoings = cf.summary.averageMonthlyObligations + cf.summary.averageMonthlySpending
      }
      const liabilities = grant.allowedScopes.includes('liabilities') ? holdings.filter(h => h.data_scope === 'liabilities').reduce((s, h) => s + Number(h.current_value ?? 0), 0) : null
      const w = computeWealthSummary(holdings, { monthlyOutgoings, liabilities })
      await auditDataAccess(c, ctx, grant, actorOf(req), { endpoint: 'GET /v1/customers/{id}/wealth' })
      const last = (await c.query(`SELECT max(received_at) AS at FROM b2b.ingest_batches WHERE customer_id = $1`, [customerId])).rows[0]?.at
      return {
        success: true,
        data: {
          customerId, consent: { id: grant.consent.id, purpose: grant.consent.purpose, expiresAt: grant.consent.expiresAt },
          scopes: { included: grant.allowedScopes, omitted: grant.omittedScopes }, ...w,
          dataFreshness: { lastUpdatedAt: last ? new Date(last).toISOString() : null },
        },
      }
    })
  })
}
