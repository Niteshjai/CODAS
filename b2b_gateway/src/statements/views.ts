import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { decodeCursor, encodeCursor } from '../http/pagination.js'
import { decryptField } from '../crypto/fieldCrypto.js'
import { auditDataAccess, requireConsent, type ConsentGrant } from '../consent/enforcement.js'
import type { ApiActor } from '../customers/customers.js'
import { tenantRows, withTenant, type TenantContext } from '../tenancy/context.js'
import type { StatementAnalysis } from './analysis/engine.js'
import type { IntegrityResult } from './integrity/types.js'
import { merchantAad, narrationAad } from './crypto.js'
import { getStatementSettings, readAnalysis, readIntegrity, type StatementSettings } from './store.js'
import { statementCustomer, STATEMENT_PURPOSE, STATEMENT_SCOPES } from './service.js'
import { buildReport, dataCompleteness, notEvaluatedItems, publicQualityReport, type PublicQuality, type ReportStatement } from './report/build.js'
import { activeOverrideInfo, latestReviews } from './review/read.js'
import { signalKeys } from './review/signalKey.js'
import { INTEGRITY_DISCLAIMER, STATEMENT_DISCLAIMER } from './report/disclaimer.js'

// The read side of the statement API (ADR 0014, Phase 4): analysis, integrity, report and transactions.
// Every read runs in the caller's tenant, checks the customer's consent (purpose bank_statement_analysis,
// scope statements) and is audited with the key and the consent, in the same transaction.

export const NOT_ANALYSED_STATUSES = ['received', 'processing', 'parsed', 'analysing'] as const

export interface StatementRow {
  id: string; customerId: string; consentId: string
  status: string; inputKind: string; sourceFormat: string
  bankDetected: string | null; templateVersion: string | null; accountMasked: string | null
  periodStart: string | null; periodEnd: string | null
  pageCount: number | null; parseConfidence: number | null
  applicationDate: string | null; failureCode: string | null
  quality: PublicQuality
  createdAt: string; updatedAt: string
}

export async function loadStatementRow(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<StatementRow> {
  await statementCustomer(c, ctx, statementId)                 // 404 for anything that is not this org's and environment's
  const r = (await tenantRows(c, ctx, `
    SELECT id, org_id, environment, customer_id, consent_id, status, input_kind, source_format, bank_detected, template_version, account_masked, period_start::text AS ps, period_end::text AS pe,
           page_count, parse_confidence, application_date::text AS app_date, failure_code, quality_report, created_at, updated_at
      FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  return {
    id: r.id as string, customerId: r.customer_id as string, consentId: r.consent_id as string, status: r.status as string, inputKind: r.input_kind as string, sourceFormat: r.source_format as string,
    bankDetected: (r.bank_detected as string | null) ?? null, templateVersion: (r.template_version as string | null) ?? null, accountMasked: (r.account_masked as string | null) ?? null,
    periodStart: (r.ps as string | null) ?? null, periodEnd: (r.pe as string | null) ?? null, pageCount: (r.page_count as number | null) ?? null,
    parseConfidence: r.parse_confidence === null ? null : Number(r.parse_confidence), applicationDate: (r.app_date as string | null) ?? null, failureCode: (r.failure_code as string | null) ?? null,
    quality: publicQualityReport(r.quality_report), createdAt: new Date(r.created_at as string).toISOString(), updatedAt: new Date(r.updated_at as string).toISOString(),
  }
}

export interface StatementReadContext { row: StatementRow; grant: ConsentGrant; settings: StatementSettings }

/** Tenant + consent + audit around a read. The audit event is written only when the read produced data. */
export async function withStatementRead<T>(ctx: TenantContext, statementId: string, actor: ApiActor, endpoint: string, opts: { consentId?: string },
  fn: (c: pg.PoolClient, r: StatementReadContext) => Promise<T>): Promise<{ result: T; grant: ConsentGrant }> {
  return withTenant(ctx, async c => {
    const row = await loadStatementRow(c, ctx, statementId)
    const grant = await requireConsent(c, ctx, row.customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId })
    const settings = await getStatementSettings(c, ctx)
    const result = await fn(c, { row, grant, settings })
    await auditDataAccess(c, ctx, grant, actor, { endpoint })
    return { result, grant }
  })
}

const notAnalysed = (row: StatementRow) => new ApiError(409, 'STATEMENT_NOT_ANALYSED', row.status === 'needs_manual_review'
  ? 'This statement was parsed below the confidence threshold and was not analysed automatically: it needs manual review.'
  : row.status === 'failed' ? 'Processing this statement failed, so there is no analysis.' : 'The statement has not been analysed yet. Poll GET /v1/statements/{statementId} or wait for the statement.analysis_completed webhook.',
{ status: row.status === 'analysing' || row.status === 'parsed' ? 'pending' : row.status, ...(row.failureCode ? { failureCode: row.failureCode } : {}) })

async function analysedOrThrow(c: pg.PoolClient, ctx: TenantContext, row: StatementRow) {
  const a = await readAnalysis<StatementAnalysis>(c, ctx, row.id)
  if (!a) throw notAnalysed(row)
  return a
}

const reportStatement = (row: StatementRow): ReportStatement => ({
  statementId: row.id, bankDetected: row.bankDetected, templateVersion: row.templateVersion, accountMasked: row.accountMasked, inputKind: row.inputKind,
  period: { start: row.periodStart, end: row.periodEnd }, pageCount: row.pageCount, parseConfidence: row.parseConfidence, applicationDate: row.applicationDate, quality: row.quality,
})

// ---- analysis -------------------------------------------------------------------------------------------

export async function readStatementAnalysis(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { consentId?: string } = {}) {
  return withStatementRead(ctx, statementId, actor, 'GET /v1/statements/{id}/analysis', opts, async (c, { row }) => {
    const a = await analysedOrThrow(c, ctx, row)
    const integrity = (await readIntegrity(c, ctx, row.id))?.result ?? null
    return {
      statementId: row.id, customerId: row.customerId,
      freshness: { analysedAt: a.createdAt, statementPeriod: a.result.period, methodology: a.result.methodology, applicationDate: row.applicationDate },
      dataCompleteness: dataCompleteness(reportStatement(row), a.result, integrity),
      analysis: { ...a.result, completeness: undefined, methodology: undefined },
      // Phase 5: which revision this is, and how many reviewer overrides it includes (the overrides themselves: GET .../transactions)
      revision: a.revision, overrideCount: a.includedOverrideIds.length,
      disclaimer: STATEMENT_DISCLAIMER,
    }
  })
}

// ---- integrity ------------------------------------------------------------------------------------------

export async function readStatementIntegrity(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { consentId?: string } = {}) {
  return withStatementRead(ctx, statementId, actor, 'GET /v1/statements/{id}/integrity', opts, async (c, { row }) => {
    const analysed = await readAnalysis(c, ctx, row.id)
    if (!analysed) throw notAnalysed(row)
    const stored = await readIntegrity(c, ctx, row.id)
    if (!stored) throw new ApiError(409, 'STATEMENT_NOT_ANALYSED', 'Integrity signals were not computed for this statement.', { status: 'not_computed' })
    const r: IntegrityResult = stored.result
    // Phase 5: a stable key per signal and the latest reviewer outcome (no note, no reviewer identity)
    const keys = signalKeys(r.signals)
    const reviews = await latestReviews(c, ctx, row.id)
    const signals = r.signals.map((sg, i) => {
      const rv = reviews.get(keys[i])
      return { ...sg, signal_key: keys[i], review: rv ? { outcome: rv.outcome, label: rv.label, reviewed_at: rv.reviewedAt } : null }
    })
    return {
      statementId: row.id, customerId: row.customerId, computedAt: stored.createdAt, methodology: r.methodology, reference: r.reference,
      integrity_summary: r.integrity_summary, signals, detector_runs: r.detector_runs,
      notEvaluated: notEvaluatedItems(analysed.result as StatementAnalysis, r).filter(n => n.item.startsWith('integrity.')),
      disclaimer: INTEGRITY_DISCLAIMER,
    }
  })
}

// ---- report ---------------------------------------------------------------------------------------------

export async function readStatementReport(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { consentId?: string; format: 'json' | 'pdf' }) {
  return withStatementRead(ctx, statementId, actor, `GET /v1/statements/{id}/report?format=${opts.format}`, opts, async (c, { row }) => {
    const a = await analysedOrThrow(c, ctx, row)
    const integrity = (await readIntegrity(c, ctx, row.id))?.result ?? null
    return buildReport({ statement: reportStatement(row), analysis: a.result, analysedAt: a.createdAt, integrity, generatedAt: new Date().toISOString() })
  })
}

// ---- transactions ---------------------------------------------------------------------------------------

export interface TransactionFilters {
  from?: string; to?: string; direction?: 'credit' | 'debit'; category?: string; flag?: string; needsReview?: boolean; minAmountPaise?: number; maxAmountPaise?: number
}

export interface TransactionItem {
  id: string; date: string; valueDate: string | null
  debitPaise: number | null; creditPaise: number | null; balancePaise: number | null
  mode: string; category: string | null; subcategory: string | null; categoryGroup: string | null
  confidence: number | null; classifiedBy: string | null; needsReview: boolean; flags: string[]
  merchant: string | null
  /** The reviewer's active override of this row (the classification above is the original); null when none */
  override: { overrideId: string; kind: string; category: string | null; subcategory: string | null; categoryGroup: string | null; createdAt: string } | null
  narration?: string
}

export async function listStatementTransactions(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { consentId?: string; cursor?: string; limit: number; filters: TransactionFilters }) {
  const key = decodeCursor('statement_transactions', opts.cursor, 3)
  return withStatementRead(ctx, statementId, actor, 'GET /v1/statements/{id}/transactions', opts, async (c, { row, settings }) => {
    const f = opts.filters
    const params: unknown[] = [row.id, ctx.orgId, ctx.environment]
    const where: string[] = ['statement_id = $1', 'org_id = $2', 'environment = $3']
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)) }
    if (f.from) add('transaction_date >= ?::date', f.from)
    if (f.to) add('transaction_date <= ?::date', f.to)
    if (f.direction === 'credit') where.push('credit_paise IS NOT NULL')
    if (f.direction === 'debit') where.push('debit_paise IS NOT NULL')
    if (f.category) add('category = ?', f.category)
    if (f.flag) add('? = ANY(flags)', f.flag)
    if (f.needsReview !== undefined) add('needs_review = ?', f.needsReview)
    if (f.minAmountPaise !== undefined) add('COALESCE(debit_paise, credit_paise) >= ?', f.minAmountPaise)
    if (f.maxAmountPaise !== undefined) add('COALESCE(debit_paise, credit_paise) <= ?', f.maxAmountPaise)
    if (key) {
      params.push(String(key[0]), Number(key[1]), Number(key[2]))
      where.push(`(transaction_date, page_no, row_no) > ($${params.length - 2}::date, $${params.length - 1}::int, $${params.length}::int)`)
    }
    params.push(opts.limit + 1)
    const rows = await tenantRows(c, ctx, `
      SELECT id, org_id, environment, page_no, row_no, transaction_date::text AS d, value_date::text AS vd, debit_paise, credit_paise, balance_paise, mode, category, subcategory, category_group,
             confidence, classified_by, needs_review, flags, merchant_enc, narration_enc
        FROM b2b.statement_transactions WHERE ${where.join(' AND ')} ORDER BY transaction_date, page_no, row_no LIMIT $${params.length}`, params)
    const overrides = await activeOverrideInfo(c, ctx, row.id)
    const hasMore = rows.length > opts.limit
    const kept = hasMore ? rows.slice(0, opts.limit) : rows
    const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
    const items: TransactionItem[] = kept.map(r => ({
      id: r.id as string, date: r.d as string, valueDate: (r.vd as string | null) ?? null, debitPaise: n(r.debit_paise), creditPaise: n(r.credit_paise), balancePaise: n(r.balance_paise),
      mode: r.mode as string, category: (r.category as string | null) ?? null, subcategory: (r.subcategory as string | null) ?? null, categoryGroup: (r.category_group as string | null) ?? null,
      confidence: n(r.confidence), classifiedBy: (r.classified_by as string | null) ?? null, needsReview: r.needs_review as boolean, flags: (r.flags as string[]) ?? [],
      merchant: r.merchant_enc ? decryptField(r.merchant_enc as string, merchantAad(ctx, r.id as string)) : null,
      override: (() => { const o = overrides.get(r.id as string); return o ? { overrideId: o.id, kind: o.kind, category: o.category, subcategory: o.subcategory, categoryGroup: o.categoryGroup, createdAt: o.createdAt } : null })(),
      // The raw narration only when the organisation's setting allows it (default off): merchant and category otherwise
      ...(settings.allowRawNarration ? { narration: decryptField(r.narration_enc as string, narrationAad(ctx, r.id as string)) } : {}),
    }))
    const last = kept[kept.length - 1]
    return { items, nextCursor: hasMore && last ? encodeCursor('statement_transactions', [last.d as string, last.page_no as number, last.row_no as number]) : null }
  })
}
