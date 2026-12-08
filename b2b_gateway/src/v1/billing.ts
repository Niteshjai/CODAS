import type { FastifyInstance } from 'fastify'
import { withTenant, tenantRows } from '../tenancy/context.js'
import { planSummary } from '../billing/plans.js'
import { istMonth } from '../billing/meter.js'
import { buildStatement, statementCsv, statementPdf } from '../billing/statement.js'
import { component, successOf } from './schemas.js'

// Plan, month-to-date usage and monthly statements for the calling key's org and environment.
// Any scope. Invoices are prepared by AssetMap (operator CLI), not exposed here.

const nInt = { type: ['integer', 'null'] }
const Plan = component('Plan', {
  type: 'object',
  required: ['code', 'name', 'monthlyFeePaise', 'perKeyPerMinute', 'perOrgPerMinute', 'dailyQuota', 'monthlyApiCalls', 'monthlyAssessments', 'monthlyEstateReports', 'monthlyLlmTokens', 'monthlyStatements', 'monthlyStatementPages', 'monthlyStatementOcrPages', 'overageRule', 'overage'],
  properties: {
    code: { type: 'string' }, name: { type: 'string' }, monthlyFeePaise: { type: 'integer' },
    perKeyPerMinute: { type: 'integer' }, perOrgPerMinute: { type: 'integer' }, dailyQuota: { type: 'integer' },
    monthlyApiCalls: { ...nInt, description: 'null = unlimited' }, monthlyAssessments: nInt, monthlyEstateReports: nInt, monthlyLlmTokens: nInt,
    monthlyStatements: { ...nInt, description: 'Bank statements accepted per month (null = unlimited)' }, monthlyStatementPages: { ...nInt, description: 'PDF pages parsed per month' }, monthlyStatementOcrPages: { ...nInt, description: 'Scanned pages read with OCR per month' },
    overageRule: { enum: ['hard_cap', 'bill'], description: 'hard_cap: 402 PLAN_LIMIT_REACHED at the allowance; bill: excess billed at the overage prices' },
    overage: {
      type: 'object', required: ['per1000CallsPaise', 'perAssessmentPaise', 'perEstateReportPaise', 'per1000TokensPaise', 'perStatementPaise', 'per100StatementPagesPaise', 'perStatementOcrPagePaise'],
      properties: { per1000CallsPaise: { type: 'integer' }, perAssessmentPaise: { type: 'integer' }, perEstateReportPaise: { type: 'integer' }, per1000TokensPaise: { type: 'integer' }, perStatementPaise: { type: 'integer' }, per100StatementPagesPaise: { type: 'integer' }, perStatementOcrPagePaise: { type: 'integer' } },
    },
  },
})
const Statement = component('UsageStatement', {
  type: 'object',
  required: ['organizationId', 'environment', 'month', 'status', 'plan', 'currency', 'lines', 'subtotalPaise', 'taxNote', 'usage', 'generatedAt'],
  properties: {
    organizationId: { type: 'string', format: 'uuid' }, environment: { enum: ['sandbox', 'production'] }, month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
    status: { enum: ['provisional', 'final'] },
    plan: { type: 'object', required: ['code', 'name', 'overageRule'], properties: { code: { type: 'string' }, name: { type: 'string' }, overageRule: { type: 'string' } } },
    currency: { const: 'INR' },
    lines: {
      type: 'array',
      items: {
        type: 'object', required: ['code', 'description', 'unit', 'used', 'included', 'billable', 'unitPricePaise', 'amountPaise'],
        properties: { code: { type: 'string' }, description: { type: 'string' }, unit: { type: 'string' }, used: nInt, included: nInt, billable: nInt, unitPricePaise: nInt, amountPaise: { type: 'integer' } },
      },
    },
    subtotalPaise: { type: 'integer' }, taxNote: { type: 'string' },
    usage: {
      type: 'object', required: ['apiCallsByOperation', 'llmTokensByModel', 'statementsByInputKind', 'vendorCallsByVendor', 'daily'],
      properties: {
        apiCallsByOperation: { type: 'array', items: { type: 'object', required: ['operation', 'calls', 'errors'], properties: { operation: { type: 'string' }, calls: { type: 'integer' }, errors: { type: 'integer' } } } },
        llmTokensByModel: { type: 'array', items: { type: 'object', required: ['model', 'tokens'], properties: { model: { type: 'string' }, tokens: { type: 'integer' } } } },
        statementsByInputKind: { type: 'array', items: { type: 'object', required: ['inputKind', 'statements', 'pages', 'ocrPages'], properties: { inputKind: { type: 'string' }, statements: { type: 'integer' }, pages: { type: 'integer' }, ocrPages: { type: 'integer' } } } },
        vendorCallsByVendor: { type: 'array', items: { type: 'object', required: ['vendor', 'calls', 'costPaise'], properties: { vendor: { type: 'string' }, calls: { type: 'integer' }, costPaise: { type: 'integer' } } } },
        daily: {
          type: 'array',
          items: { type: 'object', required: ['day', 'meter', 'dimension', 'quantity', 'amountPaise'], properties: { day: { type: 'string', format: 'date' }, meter: { type: 'string' }, dimension: { type: 'string' }, quantity: { type: 'integer' }, amountPaise: { type: 'integer' } } },
        },
      },
    },
    generatedAt: { type: 'string', format: 'date-time' },
  },
})

export function registerBillingRoutes(app: FastifyInstance): void {
  app.get('/billing/plan', {
    schema: {
      operationId: 'getBillingPlan', summary: 'Plan, allowances and usage this month', tags: ['Billing'],
      description: 'The plan for this environment (sandbox is always free) with month-to-date usage (IST calendar month) and what remains of each allowance. Any scope.',
      response: {
        200: successOf({
          type: 'object', required: ['plan', 'month', 'monthToDate', 'remaining'],
          properties: {
            plan: Plan, month: { type: 'string' },
            monthToDate: {
              type: 'object', required: ['apiCalls', 'apiErrors', 'assessments', 'estateReports', 'llmTokens', 'vendorCalls', 'vendorCostPaise', 'statements', 'statementPages', 'statementOcrPages'],
              properties: { apiCalls: { type: 'integer' }, apiErrors: { type: 'integer' }, assessments: { type: 'integer' }, estateReports: { type: 'integer' }, llmTokens: { type: 'integer' }, vendorCalls: { type: 'integer' }, vendorCostPaise: { type: 'integer' }, statements: { type: 'integer' }, statementPages: { type: 'integer' }, statementOcrPages: { type: 'integer' } },
            },
            remaining: {
              type: 'object', required: ['apiCalls', 'assessments', 'estateReports', 'llmTokens', 'statements', 'statementPages', 'statementOcrPages'],
              description: 'null = no allowance (unlimited)', properties: { apiCalls: nInt, assessments: nInt, estateReports: nInt, llmTokens: nInt, statements: nInt, statementPages: nInt, statementOcrPages: nInt },
            },
          },
        }),
      },
    },
  }, async (req) => ({ success: true, data: await withTenant(req.tenant!, c => planSummary(c, req.tenant!)) }))

  app.get('/billing/statement', {
    config: {
      openapiResponses: {
        200: {
          description: 'The statement: JSON by default, or CSV / PDF with ?format=',
          content: {
            'application/json': { schema: successOf(Statement) },
            'text/csv': { schema: { type: 'string' } },
            'application/pdf': { schema: { type: 'string', contentMediaType: 'application/pdf' } },
          },
        },
      },
    },
    schema: {
      operationId: 'getUsageStatement', summary: 'Monthly usage statement', tags: ['Billing'],
      description: 'Usage and charges for an IST calendar month (default: the current, provisional month). Amounts in paise, before GST. Any scope.',
      querystring: { type: 'object', properties: { month: { type: 'string', maxLength: 7, description: 'YYYY-MM' }, format: { enum: ['json', 'csv', 'pdf'], default: 'json' } } },
    },
  }, async (req, reply) => {
    const ctx = req.tenant!
    const q = req.query as { month?: string; format?: string }
    const { statement, org } = await withTenant(ctx, async c => ({
      statement: await buildStatement(c, ctx, q.month ?? istMonth()),
      org: (await tenantRows(c, ctx, `SELECT id AS org_id, legal_name FROM b2b.organizations WHERE id = $1`, [ctx.orgId]))[0],
    }))
    const name = `statement-${statement.month}-${ctx.environment}`
    if (q.format === 'csv') return reply.type('text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}.csv"`).send(statementCsv(statement))
    if (q.format === 'pdf') return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${name}.pdf"`).send(statementPdf(statement, String(org?.legal_name ?? '')))
    return reply.send({ success: true, data: statement })
  })
}
