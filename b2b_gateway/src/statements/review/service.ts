import { randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type pg from 'pg'
import { ApiError } from '../../http/errors.js'
import { appendAuditEvent } from '../../audit/auditLog.js'
import { decryptField, encryptField } from '../../crypto/fieldCrypto.js'
import { auditActor, type ApiActor } from '../../customers/customers.js'
import { auditDataAccess, requireConsent } from '../../consent/enforcement.js'
import { InternalCallError } from '../../internal/backendClient.js'
import { orgMemoryRecorder } from '../classify.js'
import { enqueueJob } from '../../packs/jobs.js'
import { tenantRows, withTenant, type TenantContext } from '../../tenancy/context.js'
import { analyseStatement, type StatementAnalysis } from '../analysis/engine.js'
import { STATEMENT_ANALYSIS_METHODOLOGY } from '../analysis/methodology.js'
import { unwrapDataKey, merchantAad, narrationAad } from '../crypto.js'
import { computeAndStoreIntegrity } from '../analyse.js'
import { STATEMENT_PURPOSE, STATEMENT_SCOPES, statementCustomer } from '../service.js'
import { getBlob, getStatementSettings, loadTransactions, readAnalysis, readIntegrity, replaceAnalysis } from '../store.js'
import { INTEGRITY_DISCLAIMER, STATEMENT_DISCLAIMER } from '../report/disclaimer.js'
import { loadStatementRow, withStatementRead } from '../views.js'
import type { IntegrityResult } from '../integrity/types.js'
import type { PdfExtract, QualityReport } from '../types.js'
import { INCOME_CATEGORIES, taxonomyById } from './taxonomy.js'
import { activeOverrides, OVERRIDE_KINDS, type OverrideKind } from './overrides.js'
import { loadEffectiveClassified, loadOverrideHistory } from './effective.js'
import { signalKeys } from './signalKey.js'
import { REVIEW_OUTCOMES, OUTCOME_LABELS, latestReviews, type ReviewOutcome } from './read.js'

// The reviewer workflow (ADR 0014, Phase 5): outcomes per integrity signal, overrides of a row's
// classification with recalculation, the source view of the rows, and detector review statistics.
//
// DECISION SUPPORT: the outcomes are "Reviewed: benign", "Reviewed: concern" and "Escalated". Nothing here
// decides anything about a customer. Every function runs in the caller's tenant, checks the customer's consent
// (purpose bank_statement_analysis, scope statements) and writes the data-access audit; reviewer notes are
// field-encrypted and never reach an audit event, a log or a webhook.

export { REVIEW_OUTCOMES, OUTCOME_LABELS, type ReviewOutcome, type SignalReviewLatest, latestReviews, activeOverrideInfo } from './read.js'
export const MAX_NOTE_LENGTH = 2000

const reviewNoteAad = (ctx: TenantContext, id: string) => `statement_signal_reviews.note:${ctx.orgId}:${ctx.environment}:${id}`
const overrideNoteAad = (ctx: TenantContext, id: string) => `statement_overrides.note:${ctx.orgId}:${ctx.environment}:${id}`
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))

const cleanNote = (note: unknown): string | null => {
  if (note === undefined || note === null || note === '') return null
  if (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH) throw new ApiError(400, 'VALIDATION_ERROR', `note must be text of at most ${MAX_NOTE_LENGTH} characters`, { fields: [{ field: 'note', rule: 'maxLength' }] })
  return note.trim() || null
}

// ---- console reads -----------------------------------------------------------------------------------

async function pageGeometry(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<{ pageNo: number; width: number; height: number; hasImage: boolean }[]> {
  const s = (await tenantRows(c, ctx, `SELECT org_id, environment, dek_enc, source_format FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!s || s.source_format !== 'pdf') return []
  const dek = unwrapDataKey(s.dek_enc as string, ctx, statementId)
  const raw = await getBlob(c, ctx, statementId, dek, 'extract', 0)
  if (!raw) return []
  const extract = JSON.parse(gunzipSync(raw).toString('utf8')) as PdfExtract
  const rendered = new Set(extract.renderedPages ?? [])
  return extract.pages.map(p => ({ pageNo: p.pageNo, width: p.width, height: p.height, hasImage: rendered.has(p.pageNo) }))
}

export async function readConsoleDetail(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { includeNotes: boolean }) {
  return withStatementRead(ctx, statementId, actor, 'console.statementDetail', {}, async (c, { row }) => {
    const analysed = await readAnalysis<StatementAnalysis>(c, ctx, row.id)
    const stored = analysed ? await readIntegrity(c, ctx, row.id) : null
    const integ: IntegrityResult | null = stored?.result ?? null
    const reviews = await latestReviews(c, ctx, row.id)
    const keys = integ ? signalKeys(integ.signals) : []
    const history = opts.includeNotes ? await reviewHistory(c, ctx, row.id) : new Map<string, ReviewHistoryItem[]>()
    const a = analysed?.result
    return {
      statement: {
        statementId: row.id, customerId: row.customerId, status: row.status, sourceFormat: row.sourceFormat, inputKind: row.inputKind, bankDetected: row.bankDetected,
        accountMasked: row.accountMasked, period: { start: row.periodStart, end: row.periodEnd }, pageCount: row.pageCount, parseConfidence: row.parseConfidence,
        applicationDate: row.applicationDate, failureCode: row.failureCode, receivedAt: row.createdAt, updatedAt: row.updatedAt,
      },
      quality: row.quality,
      pages: await pageGeometry(c, ctx, row.id),
      analysis: analysed && a ? {
        analysedAt: analysed.createdAt, revision: analysed.revision, overrideCount: analysed.includedOverrideIds.length, methodology: a.methodology,
        monthsCovered: a.completeness.monthsCovered, fullMonths: a.completeness.fullMonths, verifiedIncomeMonthlyPaise: a.income.verifiedMonthlyPaise,
        salaryDetected: a.salary.detected, salaryMonthlyPaise: a.salary.verifiedMonthlyPaise, foir: a.foir.value, obligationsMonthlyPaise: a.foir.obligationsMonthlyPaise,
        averageMonthEndBalancePaise: a.averages.averageMonthEndBalancePaise, unverifiedCandidates: a.income.unverifiedCandidates.count,
        unclassifiedShare: a.completeness.unclassifiedShare, needsReviewShare: a.completeness.needsReviewShare, aiLabelledShare: a.completeness.aiLabelledShare,
      } : null,
      integrity: integ ? {
        computedAt: stored!.createdAt, methodology: integ.methodology, summary: integ.integrity_summary,
        signals: integ.signals.map((s, i) => ({
          signalKey: keys[i], detector: s.detector, signalCode: s.signal_code, severity: s.severity, evidence: s.evidence, explanation: s.explanation,
          possibleBenignCauses: s.possible_benign_causes,
          rows: evidenceRowIds(s.evidence),
          pages: evidencePages(s.evidence),
          review: reviews.get(keys[i]) ?? null,
          history: history.get(keys[i]) ?? [],
        })),
      } : null,
      disclaimer: `${STATEMENT_DISCLAIMER} ${INTEGRITY_DISCLAIMER}`,
    }
  })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function evidenceRowIds(v: unknown, out = new Set<string>(), depth = 0): string[] {
  if (depth > 6) return [...out]
  if (typeof v === 'string') { if (UUID.test(v)) out.add(v.toLowerCase()) } else if (Array.isArray(v)) v.forEach(x => evidenceRowIds(x, out, depth + 1))
  else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(x => evidenceRowIds(x, out, depth + 1))
  return [...out]
}
/** Page numbers named by page-level evidence (keys that end in page_no or are lists of pages) */
function evidencePages(e: Record<string, unknown>): number[] {
  const out = new Set<number>()
  for (const [k, v] of Object.entries(e)) {
    if (k.endsWith('page_no') && typeof v === 'number') out.add(v)
    else if (/^(pages|pages_without_rows|differing_pages)$/.test(k) && Array.isArray(v)) v.forEach(x => { if (typeof x === 'number') out.add(x) })
    else if (k === 'differing' && Array.isArray(v)) v.forEach(x => { const p = (x as { page_no?: unknown }).page_no; if (typeof p === 'number') out.add(p) })
  }
  return [...out].sort((a, b) => a - b)
}

export interface ReviewHistoryItem { outcome: ReviewOutcome; label: string; note: string | null; memberId: string; at: string }

async function reviewHistory(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<Map<string, ReviewHistoryItem[]>> {
  const rows = await tenantRows(c, ctx, `
    SELECT id, org_id, environment, signal_key, outcome, note_enc, member_id, created_at FROM b2b.statement_signal_reviews
     WHERE statement_id = $1 AND org_id = $2 AND environment = $3 ORDER BY created_at DESC, id DESC LIMIT 500`, [statementId, ctx.orgId, ctx.environment])
  const out = new Map<string, ReviewHistoryItem[]>()
  for (const r of rows) {
    const list = out.get(r.signal_key as string) ?? []
    list.push({ outcome: r.outcome as ReviewOutcome, label: OUTCOME_LABELS[r.outcome as ReviewOutcome], note: r.note_enc ? decryptField(r.note_enc as string, reviewNoteAad(ctx, r.id as string)) : null, memberId: r.member_id as string, at: iso(r.created_at)! })
    out.set(r.signal_key as string, list)
  }
  return out
}

export interface ConsoleRow {
  id: string; pageNo: number; rowNo: number; date: string; valueDate: string | null
  debitPaise: number | null; creditPaise: number | null; balancePaise: number | null; mode: string
  category: string | null; subcategory: string | null; categoryGroup: string | null; classifiedBy: string | null; confidence: number | null; needsReview: boolean; flags: string[]
  merchant: string | null; narration?: string
  yTop: number | null; yBottom: number | null
  override: { overrideId: string; kind: OverrideKind; category: string | null; subcategory: string | null; categoryGroup: string | null; createdAt: string } | null
}

/** The rows of one page (or all rows, page 0 = all), merchant and category; the raw narration only when the organisation's setting allows it. */
export async function listConsoleRows(ctx: TenantContext, statementId: string, actor: ApiActor, opts: { pageNo?: number }) {
  return withStatementRead(ctx, statementId, actor, 'console.statementRows', {}, async (c, { row, settings }) => {
    const params: unknown[] = [row.id, ctx.orgId, ctx.environment]
    let pageSql = ''
    if (opts.pageNo !== undefined) { params.push(opts.pageNo); pageSql = ' AND page_no = $4' }
    const rows = await tenantRows(c, ctx, `
      SELECT id, org_id, environment, page_no, row_no, transaction_date::text AS d, value_date::text AS vd, debit_paise, credit_paise, balance_paise, mode, category, subcategory, category_group,
             classified_by, confidence, needs_review, flags, merchant_enc, narration_enc, y_top, y_bottom
        FROM b2b.statement_transactions WHERE statement_id = $1 AND org_id = $2 AND environment = $3${pageSql} ORDER BY page_no, row_no LIMIT 2000`, params)
    const active = activeOverrides(await loadOverrideHistory(c, ctx, row.id))
    const items: ConsoleRow[] = rows.map(r => {
      const o = active.get(r.id as string)
      return {
        id: r.id as string, pageNo: r.page_no as number, rowNo: r.row_no as number, date: r.d as string, valueDate: (r.vd as string | null) ?? null,
        debitPaise: n(r.debit_paise), creditPaise: n(r.credit_paise), balancePaise: n(r.balance_paise), mode: r.mode as string,
        category: (r.category as string | null) ?? null, subcategory: (r.subcategory as string | null) ?? null, categoryGroup: (r.category_group as string | null) ?? null,
        classifiedBy: (r.classified_by as string | null) ?? null, confidence: n(r.confidence), needsReview: r.needs_review as boolean, flags: (r.flags as string[]) ?? [],
        merchant: r.merchant_enc ? decryptField(r.merchant_enc as string, merchantAad(ctx, r.id as string)) : null,
        ...(settings.allowRawNarration ? { narration: decryptField(r.narration_enc as string, narrationAad(ctx, r.id as string)) } : {}),
        yTop: n(r.y_top), yBottom: n(r.y_bottom),
        override: o ? { overrideId: o.id, kind: o.kind, category: o.category, subcategory: o.subcategory, categoryGroup: o.categoryGroup, createdAt: o.createdAt } : null,
      }
    })
    return { items, rawNarrationAllowed: settings.allowRawNarration }
  })
}

/** The rendered page image (PNG). Audited as data.accessed with the page number. */
export async function readPageImage(ctx: TenantContext, statementId: string, pageNo: number, actor: ApiActor): Promise<Buffer> {
  if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > 1000) throw new ApiError(400, 'VALIDATION_ERROR', 'pageNo must be a page number', { fields: [{ field: 'pageNo', rule: 'range' }] })
  const { result } = await withStatementRead(ctx, statementId, actor, `console.pageImage:${pageNo}`, {}, async (c, { row }) => {
    const s = (await tenantRows(c, ctx, `SELECT org_id, environment, dek_enc FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [row.id, ctx.orgId, ctx.environment]))[0]
    const png = await getBlob(c, ctx, row.id, unwrapDataKey(s.dek_enc as string, ctx, row.id), 'page_render', pageNo)
    if (!png) throw new ApiError(404, 'PAGE_IMAGE_NOT_AVAILABLE', 'There is no page image for this page (CSV and XLSX have none; statements uploaded before page images were kept for text PDFs show the parsed table only)')
    return png
  })
  return result
}

// ---- consented, audited writes -----------------------------------------------------------------------

async function withStatementWrite<T>(ctx: TenantContext, statementId: string, actor: ApiActor, endpoint: string, fn: (c: pg.PoolClient, row: Awaited<ReturnType<typeof loadStatementRow>>) => Promise<T>): Promise<T> {
  return withTenant(ctx, async c => {
    const row = await loadStatementRow(c, ctx, statementId)
    const grant = await requireConsent(c, ctx, row.customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, lock: true })
    if (row.status !== 'analysed') throw new ApiError(409, 'STATEMENT_NOT_ANALYSED', 'Only an analysed statement can be reviewed', { status: row.status })
    const result = await fn(c, row)
    await auditDataAccess(c, ctx, grant, actor, { endpoint })
    return result
  })
}

export async function recordSignalReview(ctx: TenantContext, statementId: string, actor: ApiActor, input: { signalKey: string; outcome: string; note?: unknown }): Promise<{ reviewId: string; outcome: ReviewOutcome; label: string; signalKey: string }> {
  if (!(REVIEW_OUTCOMES as readonly string[]).includes(input.outcome)) throw new ApiError(400, 'VALIDATION_ERROR', `outcome must be one of ${REVIEW_OUTCOMES.join(', ')}`, { fields: [{ field: 'outcome', rule: 'enum' }] })
  if (!actor.memberId) throw new ApiError(403, 'FORBIDDEN_ROLE', 'Only a signed-in member can record a review')
  const note = cleanNote(input.note)
  return withStatementWrite(ctx, statementId, actor, 'console.recordSignalReview', async (c, row) => {
    const sig = (await tenantRows(c, ctx, `SELECT org_id, environment, detector, signal_code FROM b2b.statement_signals WHERE statement_id = $1 AND org_id = $2 AND environment = $3 AND signal_key = $4 AND active`,
      [row.id, ctx.orgId, ctx.environment, input.signalKey]))[0]
    if (!sig) throw new ApiError(404, 'SIGNAL_NOT_FOUND', 'This statement has no such signal')
    const id = randomUUID()
    await c.query(`
      INSERT INTO b2b.statement_signal_reviews (id, org_id, environment, statement_id, signal_key, detector, signal_code, outcome, note_enc, member_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, ctx.orgId, ctx.environment, row.id, input.signalKey, sig.detector, sig.signal_code, input.outcome, note ? encryptField(note, reviewNoteAad(ctx, id)) : null, actor.memberId])
    await appendAuditEvent(c, ctx.orgId, {
      action: 'statement.signal_reviewed', ...auditActor(actor), environment: ctx.environment, resourceType: 'statement', resourceId: row.id, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      // Ids, codes and the outcome only: never the note's text
      metadata: { signalKey: input.signalKey, detector: sig.detector as string, signalCode: sig.signal_code as string, outcome: input.outcome, noteGiven: note !== null },
    })
    return { reviewId: id, outcome: input.outcome as ReviewOutcome, label: OUTCOME_LABELS[input.outcome as ReviewOutcome], signalKey: input.signalKey }
  })
}

// ---- overrides and recalculation ---------------------------------------------------------------------

export interface OverrideInput { transactionId: string; kind: string; category?: string; subcategory?: string; note?: unknown }

export interface OverrideResult { overrideId: string; kind: OverrideKind; transactionId: string; revision: number; overrideCount: number; integrityLevel: string | null; setsRequeued: number; orgMemory: 'recorded' | 'not_recorded' | 'not_applicable' }

export async function applyStatementOverride(ctx: TenantContext, statementId: string, actor: ApiActor, input: OverrideInput, log: { warn: (o: object, m: string) => void }): Promise<OverrideResult> {
  if (!(OVERRIDE_KINDS as readonly string[]).includes(input.kind)) throw new ApiError(400, 'VALIDATION_ERROR', `kind must be one of ${OVERRIDE_KINDS.join(', ')}`, { fields: [{ field: 'kind', rule: 'enum' }] })
  if (!UUID.test(input.transactionId)) throw new ApiError(400, 'VALIDATION_ERROR', 'transactionId must be a row id', { fields: [{ field: 'transactionId', rule: 'format' }] })
  if (!actor.memberId) throw new ApiError(403, 'FORBIDDEN_ROLE', 'Only a signed-in member can override a classification')
  const kind = input.kind as OverrideKind
  const note = cleanNote(input.note)
  let learn: { narration: string; type: 'debit' | 'credit'; category: string; subcategory: string } | null = null

  const out = await withStatementWrite(ctx, statementId, actor, 'console.applyOverride', async (c, row) => {
    const t = (await tenantRows(c, ctx, `SELECT org_id, environment, id, debit_paise, credit_paise, category, narration_enc FROM b2b.statement_transactions WHERE id = $1 AND statement_id = $2 AND org_id = $3 AND environment = $4`,
      [input.transactionId.toLowerCase(), row.id, ctx.orgId, ctx.environment]))[0]
    if (!t) throw new ApiError(404, 'TRANSACTION_NOT_FOUND', 'This statement has no such row')
    const type = t.credit_paise ? 'credit' : 'debit'
    const history = await loadOverrideHistory(c, ctx, row.id)
    const current = activeOverrides(history).get(t.id as string)

    let category: string | null = null, subcategory: string | null = null, group: string | null = null
    if (kind === 'revert') {
      if (!current) throw new ApiError(409, 'NO_ACTIVE_OVERRIDE', 'This row has no override to revert')
    } else if (kind === 'reclassify' || kind === 'confirm_income') {
      const wanted = input.category ?? (kind === 'confirm_income' ? (INCOME_CATEGORIES.includes(t.category as string) ? (t.category as string) : 'OTHER_INCOME') : undefined)
      const cat = wanted ? taxonomyById(wanted) : undefined
      if (!cat) throw new ApiError(400, 'VALIDATION_ERROR', 'category must be one of the classifier categories', { fields: [{ field: 'category', rule: 'enum' }] })
      if (kind === 'confirm_income' && (type !== 'credit' || cat.group !== 'revenue')) throw new ApiError(422, 'OVERRIDE_NOT_APPLICABLE', 'Only a credit can be confirmed as income, with an income category')
      if ((type === 'credit' && cat.group === 'expense') || (type === 'debit' && cat.group === 'revenue')) throw new ApiError(422, 'OVERRIDE_NOT_APPLICABLE', `${cat.label} is not a ${type} category`)
      category = cat.id; group = cat.group
      subcategory = input.subcategory ? String(input.subcategory).trim().slice(0, 60) : (cat.subcategories[0] ?? '')
    } else if (kind === 'non_income' && type !== 'credit') {
      throw new ApiError(422, 'OVERRIDE_NOT_APPLICABLE', 'Only a credit can be marked as not income')
    }
    const id = randomUUID()
    await c.query(`
      INSERT INTO b2b.statement_overrides (id, org_id, environment, statement_id, transaction_id, kind, category, subcategory, category_group, note_enc, member_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, ctx.orgId, ctx.environment, row.id, t.id, kind, category, subcategory, group, note ? encryptField(note, overrideNoteAad(ctx, id)) : null, actor.memberId])

    const recalculated = await recalculateStatement(c, ctx, row.id, log)
    await appendAuditEvent(c, ctx.orgId, {
      action: kind === 'revert' ? 'statement.override_reverted' : 'statement.override_applied', ...auditActor(actor), environment: ctx.environment, resourceType: 'statement', resourceId: row.id,
      requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      // Ids, the kind and the category only: never the note's text, a narration or a merchant
      metadata: { overrideId: id, transactionId: t.id as string, kind, category, categoryGroup: group, revision: recalculated.revision, overrideCount: recalculated.overrideCount, noteGiven: note !== null },
    })
    // A reclassification also teaches this organisation's merchant memory (after commit, best effort)
    if (kind === 'reclassify' && category) {
      learn = { narration: decryptField(t.narration_enc as string, narrationAad(ctx, t.id as string)), type, category, subcategory: subcategory ?? '' }
    }
    return { overrideId: id, kind, transactionId: t.id as string, ...recalculated }
  })

  let orgMemory: OverrideResult['orgMemory'] = 'not_applicable'
  const l = learn as { narration: string; type: 'debit' | 'credit'; category: string; subcategory: string } | null
  if (l) {
    try {
      orgMemory = (await orgMemoryRecorder().recordOrgMerchantMemory({ orgId: ctx.orgId, environment: ctx.environment }, l)).recorded ? 'recorded' : 'not_recorded'
    } catch (err) {
      orgMemory = 'not_recorded'
      log.warn({ statementId, status: err instanceof InternalCallError ? err.status : 0 }, 'org merchant memory not recorded; the override itself is saved')
    }
  }
  return { ...out, orgMemory }
}

/**
 * Recompute the analysis (and, because detectors read classification, the integrity signals) of an analysed
 * statement from its rows with every ACTIVE override applied, using the existing engine and methodology.
 * The stored row classification is untouched. A new revision replaces the analysis; it records which
 * overrides it includes. Statement sets that include the statement are recomputed (re-queued): their stored
 * result would otherwise be stale.
 */
export async function recalculateStatement(c: pg.PoolClient, ctx: TenantContext, statementId: string, log: { warn: (o: object, m: string) => void }): Promise<{ revision: number; overrideCount: number; integrityLevel: string | null; setsRequeued: number }> {
  const s = (await tenantRows(c, ctx, `SELECT *, period_start::text AS ps, period_end::text AS pe, application_date::text AS app_date FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [statementId, ctx.orgId, ctx.environment]))[0]
  const previous = await readAnalysis(c, ctx, statementId)
  if (!s || !previous) throw new ApiError(409, 'STATEMENT_NOT_ANALYSED', 'Only an analysed statement can be recalculated')
  const settings = await getStatementSettings(c, ctx)
  const { rows, overrideIds } = await loadEffectiveClassified(c, ctx, statementId)
  const report = (s.quality_report ?? {}) as { order?: 'oldest_first' | 'newest_first' }
  const analysis = analyseStatement({
    rows, periodStart: (s.ps as string | null) ?? null, periodEnd: (s.pe as string | null) ?? null,
    openingBalancePaise: n(s.opening_balance_paise), closingBalancePaise: n(s.closing_balance_paise),
    order: report.order === 'newest_first' ? 'newest_first' : 'oldest_first', parseConfidence: n(s.parse_confidence),
    settings: { largeTxnThresholdPaise: settings.largeTxnThresholdPaise, lowBalanceThresholdPaise: settings.lowBalanceThresholdPaise, countPossibleOwnTransfersAsIncome: settings.countPossibleOwnTransfersAsIncome },
  })
  const revision = previous.revision + 1
  await replaceAnalysis(c, ctx, statementId, {
    methodologyId: STATEMENT_ANALYSIS_METHODOLOGY.id, methodologyVersion: STATEMENT_ANALYSIS_METHODOLOGY.version,
    result: analysis, completeness: analysis.completeness, aiUsed: previous.aiUsed, revision, includedOverrideIds: overrideIds,
  })
  const txns = await loadTransactions(c, ctx, statementId)
  const integrity = await computeAndStoreIntegrity(c, ctx, s, statementId, { rows, txns, analysis, report: report as Partial<QualityReport> }, log)
  const sets = await tenantRows(c, ctx, `
    SELECT s.org_id, s.environment, s.id FROM b2b.statement_sets s
     WHERE s.org_id = $1 AND s.environment = $2 AND s.status IN ('completed', 'failed')
       AND s.id IN (SELECT set_id FROM b2b.statement_set_members WHERE org_id = $1 AND environment = $2 AND statement_id = $3) FOR UPDATE`, [ctx.orgId, ctx.environment, statementId])
  for (const set of sets) {
    await c.query(`UPDATE b2b.statement_sets SET status = 'queued', updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3`, [set.id, ctx.orgId, ctx.environment])
    await enqueueJob(c, ctx, 'statement_set_analyse', set.id as string)
  }
  return { revision, overrideCount: overrideIds.length, integrityLevel: integrity ? integrity.integrity_summary.overall_level : null, setsRequeued: sets.length }
}

// ---- detector review statistics ----------------------------------------------------------------------

export interface DetectorStat { month: string; detector: string; signalCode: string; reviewedBenign: number; reviewedConcern: number; escalated: number; unreviewed: number; total: number; benignShare: number | null }

/**
 * Per detector, signal code and month: how reviewers resolved the signals (latest outcome per signal) and how many are
 * still unreviewed. These are OBSERVED REVIEW OUTCOMES, not accuracy: a reviewer's "benign" is a judgement, not ground truth.
 * Only statements still held (retention) are counted.
 */
export async function detectorReviewStats(ctx: TenantContext, actor: ApiActor, opts: { from?: string; to?: string }): Promise<{ items: DetectorStat[]; note: string }> {
  return withTenant(ctx, async c => {
    const rows = await tenantRows(c, ctx, `
      SELECT s.org_id, s.environment, to_char(date_trunc('month', s.first_seen_at), 'YYYY-MM') AS month, s.detector, s.signal_code,
             count(*) FILTER (WHERE r.outcome = 'reviewed_benign')::int AS benign,
             count(*) FILTER (WHERE r.outcome = 'reviewed_concern')::int AS concern,
             count(*) FILTER (WHERE r.outcome = 'escalated')::int AS escalated,
             count(*) FILTER (WHERE r.outcome IS NULL AND s.active)::int AS unreviewed
        FROM b2b.statement_signals s
        LEFT JOIN LATERAL (SELECT outcome FROM b2b.statement_signal_reviews r
                            WHERE r.org_id = s.org_id AND r.environment = s.environment AND r.statement_id = s.statement_id AND r.signal_key = s.signal_key
                            ORDER BY r.created_at DESC, r.id DESC LIMIT 1) r ON TRUE
       WHERE s.org_id = $1 AND s.environment = $2 AND ($3::date IS NULL OR s.first_seen_at >= $3::date) AND ($4::date IS NULL OR s.first_seen_at < $4::date + 1)
       GROUP BY s.org_id, s.environment, 3, s.detector, s.signal_code ORDER BY 3 DESC, s.detector, s.signal_code`, [ctx.orgId, ctx.environment, opts.from ?? null, opts.to ?? null])
    const items = rows.map(r => {
      const benign = r.benign as number, concern = r.concern as number, esc = r.escalated as number, unrev = r.unreviewed as number
      const reviewed = benign + concern + esc
      return { month: r.month as string, detector: r.detector as string, signalCode: r.signal_code as string, reviewedBenign: benign, reviewedConcern: concern, escalated: esc, unreviewed: unrev, total: reviewed + unrev, benignShare: reviewed ? Math.round((benign / reviewed) * 1000) / 1000 : null }
    })
    await appendAuditEvent(c, ctx.orgId, {
      action: 'statement.review_stats_read', ...auditActor(actor), environment: ctx.environment, resourceType: 'organization', resourceId: ctx.orgId, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      metadata: { endpoint: 'console.detectorReviewStats', rows: items.length },
    })
    return { items, note: 'Observed review outcomes: how your reviewers resolved each signal. A "benign" outcome is a reviewer\'s judgement, not ground truth, so these shares are not detector accuracy.' }
  })
}

export { statementCustomer }
