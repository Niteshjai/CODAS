import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { textPdf, type PdfLine } from '../consent/pdf.js'
import type { TenantContext } from '../tenancy/context.js'
import { getEffectivePlan, type EffectivePlan } from './plans.js'
import { istMonth } from './meter.js'

// Monthly usage statement for one org and environment (IST calendar month), from the meter.
// Amounts are integer paise. The statement is pre-tax: GST is computed on the invoice (invoice.ts).
// It uses the org's CURRENT plan: a mid-month plan change is not prorated (documented gap).

export interface StatementLine {
  code: string
  description: string
  unit: string
  used: number | null
  included: number | null
  billable: number | null
  unitPricePaise: number | null
  amountPaise: number
}

export interface Statement {
  organizationId: string
  environment: string
  month: string
  status: 'provisional' | 'final'
  plan: { code: string; name: string; overageRule: string }
  currency: 'INR'
  lines: StatementLine[]
  subtotalPaise: number
  taxNote: string
  usage: {
    apiCallsByOperation: { operation: string; calls: number; errors: number }[]
    llmTokensByModel: { model: string; tokens: number }[]
    statementsByInputKind: { inputKind: string; statements: number; pages: number; ocrPages: number }[]
    vendorCallsByVendor: { vendor: string; calls: number; costPaise: number }[]
    daily: { day: string; meter: string; dimension: string; quantity: number; amountPaise: number }[]
  }
  generatedAt: string
}

function monthBounds(month: string): { from: string; to: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ApiError(400, 'VALIDATION_ERROR', 'month must be YYYY-MM', { fields: [{ field: 'month', rule: 'format' }] })
  if (month > istMonth()) throw new ApiError(400, 'VALIDATION_ERROR', 'month is in the future', { fields: [{ field: 'month', rule: 'maximum' }] })
  const [y, m] = month.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  return { from: `${month}-01`, to: `${next}-01` }
}

function overageLine(code: string, description: string, unit: string, used: number, included: number | null, plan: EffectivePlan, pricePaise: number, perUnits: number): StatementLine {
  const billable = plan.overageRule === 'bill' && included !== null ? Math.max(0, used - included) : 0
  return {
    code, description, unit, used, included, billable,
    unitPricePaise: plan.overageRule === 'bill' ? pricePaise : null,
    amountPaise: Math.round((billable * pricePaise) / perUnits),
  }
}

export async function buildStatement(client: pg.PoolClient, ctx: TenantContext, month: string): Promise<Statement> {
  const { from, to } = monthBounds(month)
  const plan = await getEffectivePlan(client, ctx)
  const rows = (await client.query(`
    SELECT day::text AS day, meter, dimension, quantity::bigint AS quantity, amount_paise::bigint AS amount_paise FROM b2b.usage_daily
     WHERE org_id = $1 AND environment = $2 AND day >= $3::date AND day < $4::date ORDER BY day, meter, dimension`,
    [ctx.orgId, ctx.environment, from, to])).rows.map(r => ({ day: r.day as string, meter: r.meter as string, dimension: r.dimension as string, quantity: Number(r.quantity), amountPaise: Number(r.amount_paise) }))
  const sum = (meter: string) => rows.filter(r => r.meter === meter).reduce((s, r) => s + r.quantity, 0)
  const group = (meter: string) => {
    const m = new Map<string, { q: number; a: number }>()
    for (const r of rows.filter(x => x.meter === meter)) { const v = m.get(r.dimension) ?? { q: 0, a: 0 }; v.q += r.quantity; v.a += r.amountPaise; m.set(r.dimension, v) }
    return m
  }

  const calls = group('api_calls')
  const errors = group('api_errors')
  const vendors = group('vendor_calls')
  const vendorCost = [...vendors.values()].reduce((s, v) => s + v.a, 0)
  const lines: StatementLine[] = [
    { code: 'base_fee', description: `${plan.name} plan, monthly fee`, unit: 'month', used: null, included: null, billable: 1, unitPricePaise: plan.monthlyFeePaise, amountPaise: plan.monthlyFeePaise },
    overageLine('api_calls', 'API calls (successful)', 'per 1,000 calls', sum('api_calls'), plan.monthlyApiCalls, plan, plan.overage.per1000CallsPaise, 1000),
    overageLine('assessments', 'Lending assessments', 'per assessment', sum('assessments'), plan.monthlyAssessments, plan, plan.overage.perAssessmentPaise, 1),
    overageLine('estate_reports', 'Estate reports', 'per report', sum('estate_reports'), plan.monthlyEstateReports, plan, plan.overage.perEstateReportPaise, 1),
    overageLine('llm_tokens', 'AI narrative tokens', 'per 1,000 tokens', sum('llm_tokens'), plan.monthlyLlmTokens, plan, plan.overage.per1000TokensPaise, 1000),
    overageLine('statements', 'Bank statements analysed', 'per statement', sum('statements'), plan.monthlyStatements, plan, plan.overage.perStatementPaise, 1),
    overageLine('statement_pages', 'Bank statement pages parsed', 'per 100 pages', sum('statement_pages'), plan.monthlyStatementPages, plan, plan.overage.per100StatementPagesPaise, 100),
    overageLine('statement_ocr_pages', 'Bank statement pages read with OCR', 'per page', sum('statement_ocr_pages'), plan.monthlyStatementOcrPages, plan, plan.overage.perStatementOcrPagePaise, 1),
    { code: 'vendor_pass_through', description: 'Third-party data costs, at cost', unit: 'at cost', used: sum('vendor_calls'), included: null, billable: null, unitPricePaise: null, amountPaise: vendorCost },
  ]
  return {
    organizationId: ctx.orgId, environment: ctx.environment, month, status: month === istMonth() ? 'provisional' : 'final',
    plan: { code: plan.code, name: plan.name, overageRule: plan.overageRule }, currency: 'INR',
    lines, subtotalPaise: lines.reduce((s, l) => s + l.amountPaise, 0),
    taxNote: 'Amounts exclude GST, which is added on the invoice.',
    usage: {
      apiCallsByOperation: [...new Set([...calls.keys(), ...errors.keys()])].sort()
        .map(operation => ({ operation, calls: calls.get(operation)?.q ?? 0, errors: errors.get(operation)?.q ?? 0 })),
      llmTokensByModel: [...group('llm_tokens')].map(([model, v]) => ({ model, tokens: v.q })),
      statementsByInputKind: [...new Set([...group('statements').keys(), ...group('statement_pages').keys(), ...group('statement_ocr_pages').keys()])].sort()
        .map(inputKind => ({ inputKind, statements: group('statements').get(inputKind)?.q ?? 0, pages: group('statement_pages').get(inputKind)?.q ?? 0, ocrPages: group('statement_ocr_pages').get(inputKind)?.q ?? 0 })),
      vendorCallsByVendor: [...vendors].map(([vendor, v]) => ({ vendor, calls: v.q, costPaise: v.a })),
      daily: rows,
    },
    generatedAt: new Date().toISOString(),
  }
}

const rupees = (paise: number) => (paise / 100).toFixed(2)
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v)
  // Quote, and neutralise spreadsheet formula injection
  return /[",\n\r]|^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s
}

export function statementCsv(s: Statement): string {
  const out: unknown[][] = [
    ['AssetMap usage statement', s.month, s.status], ['Organisation', s.organizationId], ['Environment', s.environment], ['Plan', s.plan.name], [],
    ['Line', 'Description', 'Unit', 'Used', 'Included', 'Billable', 'Unit price (INR)', 'Amount (INR)'],
    ...s.lines.map(l => [l.code, l.description, l.unit, l.used, l.included, l.billable, l.unitPricePaise === null ? null : rupees(l.unitPricePaise), rupees(l.amountPaise)]),
    ['subtotal', s.taxNote, '', '', '', '', '', rupees(s.subtotalPaise)], [],
    ['Day', 'Meter', 'Dimension', 'Quantity', 'Amount (INR)'],
    ...s.usage.daily.map(d => [d.day, d.meter, d.dimension, d.quantity, rupees(d.amountPaise)]),
  ]
  return out.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

export function statementPdf(s: Statement, organisation: string): Buffer {
  const lines: PdfLine[] = [
    { text: 'Usage statement', size: 18, bold: true, gap: 4 },
    { text: `${organisation}  ·  ${s.environment}  ·  ${s.month}  ·  ${s.status}`, bold: true },
    { text: `Plan: ${s.plan.name} (${s.plan.overageRule === 'bill' ? 'overage billed' : 'hard limits'}). Organisation ${s.organizationId}.`, size: 9, gap: 10 },
    { text: 'Charges', size: 12, bold: true },
    ...s.lines.map(l => ({ text: `${l.description}: ${l.used === null ? '' : `used ${l.used.toLocaleString('en-IN')}${l.included !== null ? ` of ${l.included.toLocaleString('en-IN')} included` : ''}, `}Rs ${rupees(l.amountPaise)}` })),
    { text: `Subtotal: Rs ${rupees(s.subtotalPaise)}`, bold: true, gap: 2 },
    { text: s.taxNote, size: 8, gap: 10 },
    { text: 'API calls by operation', size: 12, bold: true },
    ...(s.usage.apiCallsByOperation.length ? s.usage.apiCallsByOperation.map(o => ({ text: `${o.operation}: ${o.calls} calls, ${o.errors} errors`, size: 9 })) : [{ text: 'No API calls.', size: 9 }]),
    { text: '', gap: 6 },
    { text: `Generated ${s.generatedAt}. A provisional statement changes until the month ends.`, size: 8 },
  ]
  return textPdf(lines, { title: `Statement ${s.month}`, creationDate: new Date(s.generatedAt) })
}
