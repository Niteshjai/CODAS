import { randomUUID } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import type pg from 'pg'
import { ApiError } from '../../http/errors.js'
import { appendAuditEvent } from '../../audit/auditLog.js'
import { decryptField, encryptField, keyedHash } from '../../crypto/fieldCrypto.js'
import { auditActor, type ApiActor } from '../../customers/customers.js'
import { auditDataAccess, requireConsent, type ConsentGrant } from '../../consent/enforcement.js'
import { enqueueJob, registerProcessor, type JobProcessor } from '../../packs/jobs.js'
import { tenantContext, tenantRows, withTenant, type TenantContext } from '../../tenancy/context.js'
import { analyseStatement, type StatementAnalysis } from '../analysis/engine.js'
import { STATEMENT_ANALYSIS_METHODOLOGY } from '../analysis/methodology.js'
import { referenceAad, setAad } from '../crypto.js'
import { emitStatementSetCompleted } from '../events.js'
import type { IntegrityResult } from '../integrity/types.js'
import { INTEGRITY_METHODOLOGY_LABEL } from '../integrity/methodology.js'
import { STATEMENT_DISCLAIMER } from '../report/disclaimer.js'
import { notEvaluatedItems, publicQualityReport } from '../report/build.js'
import { STATEMENT_PURPOSE, STATEMENT_SCOPES } from '../service.js'
import { getStatementSettings, readIntegrity } from '../store.js'
import { loadEffectiveClassified } from '../review/effective.js'
import { aggregateIntegrity, combineStatements, type AggregatedIntegrity, type CombineResult, type MemberStats, type SetMember, type SetRow } from './combine.js'
import { SET_METHODOLOGY_LABEL, STATEMENT_SET_METHODOLOGY as M } from './methodology.js'


// Statement sets (ADR 0014, Phase 4): POST /v1/customers/{id}/statement-sets queues the combined analysis of a
// customer's analysed statements; the job (statement_set_analyse, on the fair Postgres queue) computes it with the
// existing engine over the de-duplicated rows and stores it encrypted. GET /v1/statement-sets/{id} reads it back.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type MemberExtra = { bankDetected: string | null; accountMasked: string | null; period: { start: string | null; end: string | null }; inputKind: string; pagesParsed: number | null; pagesTotal: number | null; ocrPages: number; rowsUnreadable: number }

export interface StoredSetResult {
  methodology: { id: string; version: string }
  analysisMethodology: { id: string; version: string }
  members: (MemberStats & MemberExtra)[]
  dedupe: CombineResult['dedupe']
  ownTransfers: CombineResult['ownTransfers']
  accounts: CombineResult['accounts']
  period: { start: string | null; end: string | null }
  analysis: StatementAnalysis
  dataCompleteness: Record<string, unknown>
  integrity: AggregatedIntegrity
}

// ---- create ---------------------------------------------------------------------------------------------

export async function createStatementSet(ctx: TenantContext, customerId: string, statementIds: string[], actor: ApiActor, opts: { consentId?: string } = {}): Promise<{ statementSetId: string; status: 'queued' }> {
  const ids = [...new Set(statementIds.map(i => String(i).toLowerCase()))]
  if (ids.length !== statementIds.length) throw new ApiError(400, 'VALIDATION_ERROR', 'statement_ids must not repeat a statement', { fields: [{ field: 'statement_ids', rule: 'uniqueItems' }] })
  if (ids.length < M.minMembers || ids.length > M.maxMembers) throw new ApiError(400, 'VALIDATION_ERROR', `statement_ids needs ${M.minMembers} to ${M.maxMembers} statements`, { fields: [{ field: 'statement_ids', rule: 'range' }] })
  if (!ids.every(i => UUID_RE.test(i))) throw new ApiError(400, 'VALIDATION_ERROR', 'statement_ids must be statement ids', { fields: [{ field: 'statement_ids', rule: 'format' }] })

  return withTenant(ctx, async c => {
    const grant = await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId, lock: true })
    const found = await tenantRows(c, ctx, `SELECT id, org_id, environment, customer_id, status FROM b2b.statements WHERE id = ANY($1::uuid[]) AND org_id = $2 AND environment = $3 ORDER BY id FOR SHARE`, [ids, ctx.orgId, ctx.environment])
    // Anything that is not this organisation's statement in this environment (another org's, another environment's, deleted) is simply not found
    if (found.length !== ids.length) throw new ApiError(404, 'STATEMENT_NOT_FOUND', 'One or more statements were not found')
    if (found.some(r => r.customer_id !== customerId)) {
      throw new ApiError(422, 'STATEMENT_SET_MIXED_CUSTOMERS', 'Every statement of a set must belong to the customer in the path', { statements: found.filter(r => r.customer_id !== customerId).length })
    }
    const pending = found.filter(r => r.status !== 'analysed')
    if (pending.length) throw new ApiError(409, 'STATEMENT_NOT_ANALYSED', 'Every statement of a set must be analysed first', { statementsNotAnalysed: pending.length })

    const id = randomUUID()
    await c.query(`
      INSERT INTO b2b.statement_sets (id, org_id, environment, customer_id, consent_id, status, member_count, api_key_id, request_id)
      VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8)`, [id, ctx.orgId, ctx.environment, customerId, grant.consent.id, ids.length, actor.apiKeyId, actor.requestId ?? null])
    for (let i = 0; i < ids.length; i++) {
      await c.query(`INSERT INTO b2b.statement_set_members (org_id, environment, set_id, statement_id, position) VALUES ($1, $2, $3, $4, $5)`, [ctx.orgId, ctx.environment, id, ids[i], i])
    }
    await enqueueJob(c, ctx, 'statement_set_analyse', id)
    await appendAuditEvent(c, ctx.orgId, {
      action: 'statement_set.created', ...auditActor(actor), environment: ctx.environment, resourceType: 'statement_set', resourceId: id, consentId: grant.consent.id,
      requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null, metadata: { statements: ids.length },
    })
    return { statementSetId: id, status: 'queued' as const }
  })
}

// ---- read -----------------------------------------------------------------------------------------------

export async function readStatementSet(ctx: TenantContext, setId: string, actor: ApiActor, opts: { consentId?: string } = {}) {
  return withTenant(ctx, async c => {
    if (!UUID_RE.test(setId)) throw new ApiError(404, 'STATEMENT_SET_NOT_FOUND', 'Statement set not found')
    const s = (await tenantRows(c, ctx, `SELECT * FROM b2b.statement_sets WHERE id = $1 AND org_id = $2 AND environment = $3`, [setId, ctx.orgId, ctx.environment]))[0]
    if (!s) throw new ApiError(404, 'STATEMENT_SET_NOT_FOUND', 'Statement set not found')
    const customerId = s.customer_id as string
    const grant: ConsentGrant = await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: opts.consentId })
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)
    const stored = s.result_enc ? (JSON.parse(gunzipSync(Buffer.from(decryptField(s.result_enc as string, setAad(ctx, setId)), 'base64')).toString('utf8')) as StoredSetResult) : null
    const memberRows = await tenantRows(c, ctx, `
      SELECT m.position, m.org_id, m.environment, m.statement_id, st.bank_detected, st.account_masked, st.period_start::text AS ps, st.period_end::text AS pe, st.input_kind
        FROM b2b.statement_set_members m JOIN b2b.statements st ON st.id = m.statement_id AND st.org_id = m.org_id AND st.environment = m.environment
       WHERE m.set_id = $1 AND m.org_id = $2 AND m.environment = $3 ORDER BY m.position`, [setId, ctx.orgId, ctx.environment])
    await auditDataAccess(c, ctx, grant, actor, { endpoint: 'GET /v1/statement-sets/{id}' })
    const members = stored
      ? stored.members.map(m => ({ statementId: m.statementId, position: m.position, bankDetected: m.bankDetected, accountMasked: m.accountMasked, inputKind: m.inputKind, period: m.period, rowsRead: m.rowsRead, duplicatesRemoved: m.duplicatesRemoved, rowsKept: m.rowsKept }))
      : memberRows.map(m => ({ statementId: m.statement_id as string, position: m.position as number, bankDetected: (m.bank_detected as string | null) ?? null, accountMasked: (m.account_masked as string | null) ?? null, inputKind: m.input_kind as string,
        period: { start: (m.ps as string | null) ?? null, end: (m.pe as string | null) ?? null }, rowsRead: null, duplicatesRemoved: null, rowsKept: null }))
    const grantInfo = { id: grant.consent.id, purpose: grant.consent.purpose, expiresAt: grant.consent.expiresAt }
    return {
      statementSetId: setId, customerId, consent: grantInfo, status: s.status as string, failureCode: (s.failure_code as string | null) ?? null,
      createdAt: iso(s.created_at)!, completedAt: iso(s.completed_at), members,
      methodology: stored ? stored.methodology : null,
      dedupe: stored ? { rowsBefore: stored.dedupe.rowsBefore, rowsAfter: stored.dedupe.rowsAfter, duplicatesRemoved: stored.dedupe.duplicatesRemoved, overlaps: stored.dedupe.overlaps } : null,
      ownTransfers: stored ? { pairs: stored.ownTransfers.pairs, windowDays: stored.ownTransfers.windowDays } : null,
      accounts: stored ? stored.accounts : null,
      freshness: stored ? { analysedAt: iso(s.completed_at), statementPeriod: stored.period, methodology: stored.analysisMethodology, setMethodology: stored.methodology } : null,
      dataCompleteness: stored ? stored.dataCompleteness : null,
      analysis: stored ? { ...stored.analysis, completeness: undefined, methodology: undefined } : null,
      integrity: stored ? stored.integrity : null,
      disclaimer: STATEMENT_DISCLAIMER,
    }
  })
}

// ---- the job --------------------------------------------------------------------------------------------

/** Rows of one statement for the combination: classified rows, chronological, each with a keyed hash of its payment reference. */
async function loadMember(c: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<{ member: SetMember; integrity: IntegrityResult | null; extra: MemberExtra }> {
  const s = (await tenantRows(c, ctx, `SELECT *, period_start::text AS ps, period_end::text AS pe FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!s || s.status !== 'analysed') throw new ApiError(409, 'MEMBER_NOT_ANALYSED', 'A statement of the set is not analysed')
  const quality = publicQualityReport(s.quality_report)
  const classified = (await loadEffectiveClassified(c, ctx, statementId)).rows        // reviewer overrides are inputs of the combined analysis too
  const refs = await tenantRows(c, ctx, `SELECT id, org_id, environment, reference_enc FROM b2b.statement_transactions WHERE statement_id = $1 AND org_id = $2 AND environment = $3 AND reference_enc IS NOT NULL`, [statementId, ctx.orgId, ctx.environment])
  const refHash = new Map(refs.map(r => [r.id as string, keyedHash(decryptField(r.reference_enc as string, referenceAad(ctx, r.id as string)).trim().toUpperCase(), `statement_ref:${ctx.orgId}:${ctx.environment}`)]))
  const chronological = quality.order === 'newest_first' ? [...classified].reverse() : classified
  const rows: SetRow[] = chronological.map(r => ({ ...r, referenceHash: refHash.get(r.id) ?? null }))
  const integrity = (await readIntegrity(c, ctx, statementId))?.result ?? null
  const pageCount = (s.page_count as number | null) ?? null
  return {
    member: {
      statementId, accountHash: (s.account_ref_hash as string | null) ?? null, accountMasked: (s.account_masked as string | null) ?? null, bankDetected: (s.bank_detected as string | null) ?? null,
      periodStart: (s.ps as string | null) ?? null, periodEnd: (s.pe as string | null) ?? null,
      openingBalancePaise: s.opening_balance_paise === null ? null : Number(s.opening_balance_paise), closingBalancePaise: s.closing_balance_paise === null ? null : Number(s.closing_balance_paise),
      parseConfidence: s.parse_confidence === null ? null : Number(s.parse_confidence), rows,
    },
    integrity,
    extra: {
      bankDetected: (s.bank_detected as string | null) ?? null, accountMasked: (s.account_masked as string | null) ?? null, period: { start: (s.ps as string | null) ?? null, end: (s.pe as string | null) ?? null },
      inputKind: s.input_kind as string, pagesParsed: typeof quality.pagesParsed === 'number' ? quality.pagesParsed : null, pagesTotal: pageCount,
      ocrPages: s.input_kind === 'scanned_pdf' ? (pageCount ?? 0) : 0, rowsUnreadable: typeof quality.rowsUnreadable === 'number' ? quality.rowsUnreadable : 0,
    },
  }
}

const failSet = async (c: pg.PoolClient, ctx: TenantContext, setId: string, customerId: string, code: string) => {
  const failure = /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : 'PROCESSING_ERROR'
  await c.query(`UPDATE b2b.statement_sets SET status = 'failed', failure_code = $4, updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3 AND status IN ('queued', 'processing')`, [setId, ctx.orgId, ctx.environment, failure])
  await emitStatementSetCompleted(c, ctx, { statementSetId: setId, customerId, status: 'failed', integrityLevel: 'not_computed', failureCode: failure })
}

export const processStatementSet: JobProcessor = async (c, ctx, setId) => {
  const s = (await tenantRows(c, ctx, `SELECT * FROM b2b.statement_sets WHERE id = $1 AND org_id = $2 AND environment = $3 FOR UPDATE`, [setId, ctx.orgId, ctx.environment]))[0]
  if (!s || !['queued', 'processing'].includes(s.status as string)) return           // deleted meanwhile (a member statement was deleted), or already done
  const customerId = s.customer_id as string

  try {
    await requireConsent(c, ctx, customerId, { purpose: STATEMENT_PURPOSE, scopes: STATEMENT_SCOPES, mustCover: STATEMENT_SCOPES, consentId: s.consent_id as string })
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'CONSENT_REQUIRED' || err.code === 'CONSENT_EXPIRED')) {
      // Consent ended while queued: nothing is computed, and the set (which holds no result yet) is deleted
      await c.query(`DELETE FROM b2b.statement_sets WHERE id = $1 AND org_id = $2 AND environment = $3`, [setId, ctx.orgId, ctx.environment])
      return
    }
    throw err
  }
  await c.query(`UPDATE b2b.statement_sets SET status = 'processing', updated_at = NOW() WHERE id = $1 AND org_id = $2 AND environment = $3`, [setId, ctx.orgId, ctx.environment])

  const ids = (await tenantRows(c, ctx, `SELECT statement_id FROM b2b.statement_set_members WHERE set_id = $1 AND org_id = $2 AND environment = $3 ORDER BY position`, [setId, ctx.orgId, ctx.environment])).map(r => r.statement_id as string)
  const loaded = []
  try {
    for (const id of ids) loaded.push(await loadMember(c, ctx, id))
  } catch (err) {
    if (err instanceof ApiError && err.code === 'MEMBER_NOT_ANALYSED') { await failSet(c, ctx, setId, customerId, 'MEMBER_NOT_ANALYSED'); return }
    throw err
  }

  const settings = await getStatementSettings(c, ctx)
  const combined = combineStatements(loaded.map(l => l.member))
  const multiAccount = !combined.accounts.allSameAccount
  // Printed balances belong to one account: across several (or unreadable) accounts they cannot be combined, so they are left out
  const rows = multiAccount ? combined.rows.map(r => ({ ...r, balancePaise: null })) : combined.rows
  const analysis = analyseStatement({
    rows, periodStart: combined.periodStart, periodEnd: combined.periodEnd, openingBalancePaise: combined.openingBalancePaise, closingBalancePaise: combined.closingBalancePaise,
    order: 'oldest_first', parseConfidence: combined.parseConfidence,
    settings: { largeTxnThresholdPaise: settings.largeTxnThresholdPaise, lowBalanceThresholdPaise: settings.lowBalanceThresholdPaise, countPossibleOwnTransfersAsIncome: settings.countPossibleOwnTransfersAsIncome },
  })
  analysis.assumptions.push(
    { code: 'SET_MEMBERS', text: `Combined from ${ids.length} statements (${combined.accounts.distinct} account${combined.accounts.distinct === 1 ? '' : 's'}). ${combined.dedupe.duplicatesRemoved} duplicate row(s) of overlapping periods were removed: same account, same date, direction, amount and printed balance, and the same payment reference when both rows have one.` },
    { code: 'SET_OWN_TRANSFERS', text: `${combined.ownTransfers.pairs} pair(s) of a debit and a credit of the same amount within ${combined.ownTransfers.windowDays} days in different accounts of the customer were treated as own-account transfers and left out of income and spending.` },
  )
  if (multiAccount) analysis.assumptions.push({ code: 'SET_BALANCES_NOT_COMBINED', text: 'The statements belong to more than one account, or an account number could not be read, so printed balances are not combined and balance behaviour is not computed.' })
  if (combined.accounts.unknown) analysis.assumptions.push({ code: 'SET_ACCOUNT_UNKNOWN', text: `${combined.accounts.unknown} statement(s) have no readable account number, so their rows were not compared with other statements for duplicates.` })

  const integrity = aggregateIntegrity(loaded.map(l => ({ statementId: l.member.statementId, result: l.integrity })))
  const stats = new Map(combined.members.map(m => [m.statementId, m]))
  const result: StoredSetResult = {
    methodology: { id: M.id, version: M.version }, analysisMethodology: { id: STATEMENT_ANALYSIS_METHODOLOGY.id, version: STATEMENT_ANALYSIS_METHODOLOGY.version },
    members: loaded.map(l => ({ ...stats.get(l.member.statementId)!, ...l.extra })),
    dedupe: combined.dedupe, ownTransfers: combined.ownTransfers, accounts: combined.accounts, period: analysis.period, analysis,
    dataCompleteness: {
      monthsCovered: analysis.completeness.monthsCovered, fullMonths: analysis.completeness.fullMonths, partialMonths: analysis.completeness.partialMonths,
      rowsParsed: rows.length, rowsUnreadable: loaded.reduce((n, l) => n + l.extra.rowsUnreadable, 0),
      pagesParsed: loaded.reduce((n, l) => n + (l.extra.pagesParsed ?? 0), 0), pagesTotal: loaded.reduce((n, l) => n + (l.extra.pagesTotal ?? 0), 0), ocrPages: loaded.reduce((n, l) => n + l.extra.ocrPages, 0),
      unclassifiedShare: analysis.completeness.unclassifiedShare, needsReviewShare: analysis.completeness.needsReviewShare, aiLabelledShare: analysis.completeness.aiLabelledShare, balanceRowsShare: analysis.completeness.balanceRowsShare,
      parseConfidence: analysis.completeness.parseConfidence, notEvaluated: notEvaluatedItems(analysis, null).filter(n => n.item !== 'integrity'),
    },
    integrity,
  }
  await c.query(`
    UPDATE b2b.statement_sets SET status = 'completed', methodology_id = $4, methodology_version = $5, duplicates_removed = $6, own_transfer_pairs = $7, overall_integrity_level = $8,
           failure_code = NULL, result_enc = $9, completed_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND org_id = $2 AND environment = $3`,
  [setId, ctx.orgId, ctx.environment, M.id, M.version, combined.dedupe.duplicatesRemoved, combined.ownTransfers.pairs, integrity.overallLevel,
    encryptField(gzipSync(Buffer.from(JSON.stringify(result), 'utf8')).toString('base64'), setAad(ctx, setId))])
  await appendAuditEvent(c, ctx.orgId, {
    action: 'statement_set.analysed', actorType: 'system', actorId: 'statement-set-analyser', environment: ctx.environment, resourceType: 'statement_set', resourceId: setId,
    metadata: { statements: ids.length, rows: rows.length, duplicatesRemoved: combined.dedupe.duplicatesRemoved, ownTransferPairs: combined.ownTransfers.pairs, accounts: combined.accounts.distinct, integrityLevel: integrity.overallLevel,
      methodology: SET_METHODOLOGY_LABEL, analysisMethodology: `${STATEMENT_ANALYSIS_METHODOLOGY.id}@${STATEMENT_ANALYSIS_METHODOLOGY.version}`, integrityMethodology: INTEGRITY_METHODOLOGY_LABEL },
  })
  await emitStatementSetCompleted(c, ctx, { statementSetId: setId, customerId, status: 'completed', integrityLevel: integrity.overallLevel })
}

registerProcessor('statement_set_analyse', processStatementSet, async (c, setId, code) => {
  const row = (await c.query(`SELECT org_id, environment, customer_id FROM b2b.statement_sets WHERE id = $1`, [setId])).rows[0]
  if (row) await failSet(c, tenantContext(row.org_id as string, row.environment as 'sandbox' | 'production'), setId, row.customer_id as string, code)
})
