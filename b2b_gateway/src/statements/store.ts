import { randomUUID } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { decryptField, encryptField } from '../crypto/fieldCrypto.js'
import { tenantContext, tenantRows, withPlatformTenant, type Environment, type TenantContext } from '../tenancy/context.js'
import { analysisAad, integrityAad, merchantAad, narrationAad, openBlob, referenceAad, sealBlob, type BlobKind, type SealedChunk } from './crypto.js'
import type { ParsedRow } from './types.js'
import type { IntegrityResult } from './integrity/types.js'

// Database access for statements: settings, encrypted blobs, parsed rows, deletion with a record.
// Everything runs on a tenant client (row-level security); nothing here logs a value.

// ---- settings ------------------------------------------------------------------------------

export interface StatementSettings {
  retentionDays: number
  allowRawNarration: boolean
  parseConfidenceThreshold: number
  aiClassificationEnabled: boolean
  largeTxnThresholdPaise: number | null
  /** Balance below which a day counts as a low-balance day; null = the methodology default */
  lowBalanceThresholdPaise: number | null
  /** Count transfers that only MIGHT be between the holder's own accounts as income (default false) */
  countPossibleOwnTransfersAsIncome: boolean
  isDefault: boolean
  updatedAt: string | null
}
export const DEFAULT_STATEMENT_SETTINGS = { retentionDays: 30, allowRawNarration: false, parseConfidenceThreshold: 0.8, aiClassificationEnabled: false, largeTxnThresholdPaise: null, lowBalanceThresholdPaise: null, countPossibleOwnTransfersAsIncome: false }

export async function getStatementSettings(client: pg.PoolClient, ctx: TenantContext): Promise<StatementSettings> {
  const r = (await client.query(`SELECT * FROM b2b.statement_settings WHERE org_id = $1 AND environment = $2`, [ctx.orgId, ctx.environment])).rows[0]
  if (!r) return { ...DEFAULT_STATEMENT_SETTINGS, isDefault: true, updatedAt: null }
  return {
    retentionDays: r.retention_days, allowRawNarration: r.allow_raw_narration, parseConfidenceThreshold: Number(r.parse_confidence_threshold),
    aiClassificationEnabled: r.ai_classification_enabled, largeTxnThresholdPaise: r.large_txn_threshold_paise === null ? null : Number(r.large_txn_threshold_paise),
    lowBalanceThresholdPaise: r.low_balance_threshold_paise === null ? null : Number(r.low_balance_threshold_paise),
    countPossibleOwnTransfersAsIncome: r.count_possible_own_transfers_as_income,
    isDefault: false, updatedAt: new Date(r.updated_at).toISOString(),
  }
}

export type StatementSettingsInput = Partial<Omit<StatementSettings, 'isDefault' | 'updatedAt'>>

/** Platform operation (operator CLI): the institution decides, AssetMap sets it on its instruction. */
export async function setStatementSettings(orgId: string, environment: Environment, input: StatementSettingsInput, opts: { operator: string }): Promise<StatementSettings> {
  if (!opts.operator?.trim()) throw new ApiError(400, 'VALIDATION_ERROR', 'Operator is required')
  const ctx = tenantContext(orgId, environment)
  return withPlatformTenant(ctx, async client => {
    const current = await getStatementSettings(client, ctx)
    const next = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as StatementSettings
    try {
      await client.query(`
        INSERT INTO b2b.statement_settings (org_id, environment, retention_days, allow_raw_narration, parse_confidence_threshold, ai_classification_enabled, large_txn_threshold_paise,
          low_balance_threshold_paise, count_possible_own_transfers_as_income, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT (org_id, environment) DO UPDATE SET retention_days = EXCLUDED.retention_days, allow_raw_narration = EXCLUDED.allow_raw_narration,
          parse_confidence_threshold = EXCLUDED.parse_confidence_threshold, ai_classification_enabled = EXCLUDED.ai_classification_enabled,
          large_txn_threshold_paise = EXCLUDED.large_txn_threshold_paise, low_balance_threshold_paise = EXCLUDED.low_balance_threshold_paise,
          count_possible_own_transfers_as_income = EXCLUDED.count_possible_own_transfers_as_income, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [orgId, environment, next.retentionDays, next.allowRawNarration, next.parseConfidenceThreshold, next.aiClassificationEnabled, next.largeTxnThresholdPaise,
        next.lowBalanceThresholdPaise, next.countPossibleOwnTransfersAsIncome, opts.operator])
    } catch (err) {
      if ((err as { code?: string }).code === '23514') throw new ApiError(400, 'VALIDATION_ERROR', 'Statement settings are out of range (retention 1-365 days, confidence threshold 0.5-1, large and low-balance thresholds above zero)')
      throw err
    }
    await appendAuditEvent(client, orgId, {
      action: 'statement_settings.updated', actorType: 'platform_operator', actorId: opts.operator, environment, resourceType: 'statement_settings', resourceId: orgId,
      metadata: { retentionDays: next.retentionDays, allowRawNarration: next.allowRawNarration, parseConfidenceThreshold: next.parseConfidenceThreshold, aiClassificationEnabled: next.aiClassificationEnabled, largeTxnThresholdPaise: next.largeTxnThresholdPaise,
      lowBalanceThresholdPaise: next.lowBalanceThresholdPaise, countPossibleOwnTransfersAsIncome: next.countPossibleOwnTransfersAsIncome },
    })
    return getStatementSettings(client, ctx)
  })
}

// ---- blobs ---------------------------------------------------------------------------------

export async function putBlob(client: pg.PoolClient, ctx: TenantContext, statementId: string, dek: Buffer, kind: BlobKind, page: number, data: Buffer): Promise<void> {
  const chunks = sealBlob(dek, ctx, statementId, kind, page, data)
  for (const c of chunks) {
    await client.query(`
      INSERT INTO b2b.statement_blobs (org_id, environment, statement_id, kind, page_no, chunk_no, iv, tag, ciphertext)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [ctx.orgId, ctx.environment, statementId, kind, page, c.chunkNo, c.iv, c.tag, c.ciphertext])
  }
}

export async function getBlob(client: pg.PoolClient, ctx: TenantContext, statementId: string, dek: Buffer, kind: BlobKind, page: number): Promise<Buffer | null> {
  const rows = await tenantRows(client, ctx, `
    SELECT org_id, environment, chunk_no, iv, tag, ciphertext FROM b2b.statement_blobs
     WHERE statement_id = $1 AND org_id = $2 AND environment = $3 AND kind = $4 AND page_no = $5 ORDER BY chunk_no`,
  [statementId, ctx.orgId, ctx.environment, kind, page])
  if (!rows.length) return null
  return openBlob(dek, ctx, statementId, kind, page, rows.map(r => ({ chunkNo: r.chunk_no as number, iv: r.iv as Buffer, tag: r.tag as Buffer, ciphertext: r.ciphertext as Buffer }) satisfies SealedChunk))
}

export async function renderedPageNumbers(client: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<number[]> {
  const r = await client.query(`SELECT DISTINCT page_no FROM b2b.statement_blobs WHERE statement_id = $1 AND org_id = $2 AND environment = $3 AND kind = 'page_render' ORDER BY page_no`,
    [statementId, ctx.orgId, ctx.environment])
  return r.rows.map(x => x.page_no as number)
}

// ---- rows ----------------------------------------------------------------------------------

const BATCH = 500

/** Replace the statement's rows (a retried job starts clean). Narrations and references are field-encrypted. */
export async function replaceTransactions(client: pg.PoolClient, ctx: TenantContext, statementId: string, rows: ParsedRow[]): Promise<void> {
  await client.query(`DELETE FROM b2b.statement_transactions WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH)
    const ids = part.map(() => randomUUID())
    await client.query(`
      INSERT INTO b2b.statement_transactions
        (id, org_id, environment, statement_id, page_no, row_no, transaction_date, value_date, narration_enc, debit_paise, credit_paise, balance_paise, mode, reference_enc, row_confidence, warnings, y_top, y_bottom)
      SELECT t.id, $2, $3, $4, t.page_no, t.row_no, t.txn_date, t.value_date, t.narration_enc, t.debit, t.credit, t.balance, t.mode, t.reference_enc, t.conf,
             COALESCE(string_to_array(NULLIF(t.warnings, ''), ','), '{}'), t.y_top, t.y_bottom
        FROM unnest($1::uuid[], $5::int[], $6::int[], $7::date[], $8::date[], $9::text[], $10::bigint[], $11::bigint[], $12::bigint[], $13::text[], $14::text[], $15::numeric[], $16::text[], $17::numeric[], $18::numeric[])
          AS t(id, page_no, row_no, txn_date, value_date, narration_enc, debit, credit, balance, mode, reference_enc, conf, warnings, y_top, y_bottom)`,
    [ids, ctx.orgId, ctx.environment, statementId,
      part.map(r => r.pageNo), part.map(r => r.rowNo), part.map(r => r.transactionDate), part.map(r => r.valueDate),
      part.map((r, k) => encryptField(r.narration, narrationAad(ctx, ids[k]))),
      part.map(r => r.debitPaise), part.map(r => r.creditPaise), part.map(r => r.balancePaise), part.map(r => r.mode),
      part.map((r, k) => (r.reference ? encryptField(r.reference, referenceAad(ctx, ids[k])) : null)),
      part.map(r => r.rowConfidence), part.map(r => r.warnings.join(',')), part.map(r => r.yTop ?? null), part.map(r => r.yBottom ?? null)])
  }
}

// ---- classification and analysis (Phase 2) -------------------------------------------------

export interface StoredTransaction {
  id: string; pageNo: number; rowNo: number
  date: string; valueDate: string | null
  /** Decrypted: never log or return this */
  narration: string
  debitPaise: number | null; creditPaise: number | null; balancePaise: number | null
  mode: string
  rowConfidence: number
}

/** The statement's rows in source order, narrations decrypted (for classification only). */
export async function loadTransactions(client: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<StoredTransaction[]> {
  const rows = await tenantRows(client, ctx, `
    SELECT id, org_id, environment, page_no, row_no, transaction_date::text AS d, value_date::text AS vd, narration_enc, debit_paise, credit_paise, balance_paise, mode, row_confidence
      FROM b2b.statement_transactions WHERE statement_id = $1 AND org_id = $2 AND environment = $3 ORDER BY page_no, row_no`,
  [statementId, ctx.orgId, ctx.environment])
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return rows.map(r => ({
    id: r.id as string, pageNo: r.page_no as number, rowNo: r.row_no as number, date: r.d as string, valueDate: (r.vd as string | null) ?? null,
    narration: decryptField(r.narration_enc as string, narrationAad(ctx, r.id as string)),
    debitPaise: n(r.debit_paise), creditPaise: n(r.credit_paise), balancePaise: n(r.balance_paise), mode: r.mode as string, rowConfidence: Number(r.row_confidence),
  }))
}

export type ClassifiedBy = 'rules' | 'global_map' | 'ai' | 'fallback' | 'reviewer'
export interface ClassificationUpdate {
  id: string
  category: string; subcategory: string; categoryGroup: string; confidence: number
  classifiedBy: ClassifiedBy; needsReview: boolean
  flags: string[]
  counterpartyHash: string | null
  /** Encrypted before it is stored: it can be a person's name */
  merchant: string | null
}

export async function saveClassification(client: pg.PoolClient, ctx: TenantContext, updates: ClassificationUpdate[]): Promise<void> {
  for (let i = 0; i < updates.length; i += BATCH) {
    const part = updates.slice(i, i + BATCH)
    await client.query(`
      UPDATE b2b.statement_transactions t SET category = u.category, subcategory = u.subcategory, category_group = u.category_group, confidence = u.confidence,
             classified_by = u.classified_by, needs_review = u.needs_review, flags = COALESCE(string_to_array(NULLIF(u.flags, ''), ','), '{}'),
             counterparty_hash = u.counterparty_hash, merchant_enc = u.merchant_enc
        FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::boolean[], $8::text[], $9::text[], $10::text[])
          AS u(id, category, subcategory, category_group, confidence, classified_by, needs_review, flags, counterparty_hash, merchant_enc)
       WHERE t.id = u.id AND t.org_id = $11 AND t.environment = $12`,
    [part.map(u => u.id), part.map(u => u.category), part.map(u => u.subcategory), part.map(u => u.categoryGroup), part.map(u => u.confidence),
      part.map(u => u.classifiedBy), part.map(u => u.needsReview), part.map(u => u.flags.join(',')), part.map(u => u.counterpartyHash),
      part.map(u => (u.merchant ? encryptField(u.merchant, merchantAad(ctx, u.id)) : null)), ctx.orgId, ctx.environment])
  }
}

export interface ClassifiedTransaction {
  id: string; date: string
  debitPaise: number | null; creditPaise: number | null; balancePaise: number | null
  mode: string; pageNo: number; rowNo: number
  category: string | null; subcategory: string | null; categoryGroup: string | null; confidence: number | null
  classifiedBy: ClassifiedBy | null; needsReview: boolean; flags: string[]; counterpartyHash: string | null
}

/** Classified rows WITHOUT narration or merchant: what the analysis works from. */
export async function loadClassified(client: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<ClassifiedTransaction[]> {
  const rows = await tenantRows(client, ctx, `
    SELECT id, org_id, environment, transaction_date::text AS d, debit_paise, credit_paise, balance_paise, mode, page_no, row_no, category, subcategory, category_group, confidence,
           classified_by, needs_review, flags, counterparty_hash
      FROM b2b.statement_transactions WHERE statement_id = $1 AND org_id = $2 AND environment = $3 ORDER BY page_no, row_no`, [statementId, ctx.orgId, ctx.environment])
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return rows.map(r => ({
    id: r.id as string, date: r.d as string, debitPaise: n(r.debit_paise), creditPaise: n(r.credit_paise), balancePaise: n(r.balance_paise), mode: r.mode as string,
    pageNo: r.page_no as number, rowNo: r.row_no as number,
    category: (r.category as string | null) ?? null, subcategory: (r.subcategory as string | null) ?? null, categoryGroup: (r.category_group as string | null) ?? null,
    confidence: n(r.confidence), classifiedBy: (r.classified_by as ClassifiedBy | null) ?? null, needsReview: r.needs_review as boolean,
    flags: (r.flags as string[]) ?? [], counterpartyHash: (r.counterparty_hash as string | null) ?? null,
  }))
}

/** One analysis per statement: a re-run replaces it. The result is gzip-compressed JSON, field-encrypted. */
export async function replaceAnalysis(client: pg.PoolClient, ctx: TenantContext, statementId: string, a: { methodologyId: string; methodologyVersion: string; result: unknown; completeness: unknown; aiUsed: boolean; revision?: number; includedOverrideIds?: string[] }): Promise<string> {
  await client.query(`DELETE FROM b2b.statement_analyses WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])
  const id = randomUUID()
  await client.query(`
    INSERT INTO b2b.statement_analyses (id, org_id, environment, statement_id, methodology_id, methodology_version, status, result_enc, completeness, ai_used, revision, included_override_ids)
    VALUES ($1, $2, $3, $4, $5, $6, 'completed', $7, $8, $9, $10, $11::uuid[])`,
  [id, ctx.orgId, ctx.environment, statementId, a.methodologyId, a.methodologyVersion,
    encryptField(gzipSync(Buffer.from(JSON.stringify(a.result), 'utf8')).toString('base64'), analysisAad(ctx, id)), JSON.stringify(a.completeness), a.aiUsed, a.revision ?? 1, a.includedOverrideIds ?? []])
  return id
}

export async function readAnalysis<T = unknown>(client: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<{ id: string; methodologyId: string; methodologyVersion: string; result: T; completeness: unknown; aiUsed: boolean; revision: number; includedOverrideIds: string[]; createdAt: string } | null> {
  const r = (await tenantRows(client, ctx, `SELECT * FROM b2b.statement_analyses WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!r) return null
  const raw = gunzipSync(Buffer.from(decryptField(r.result_enc as string, analysisAad(ctx, r.id as string)), 'base64')).toString('utf8')
  return { id: r.id as string, methodologyId: r.methodology_id as string, methodologyVersion: r.methodology_version as string, result: JSON.parse(raw) as T, completeness: r.completeness, aiUsed: r.ai_used as boolean, revision: Number(r.revision ?? 1), includedOverrideIds: (r.included_override_ids as string[] | null) ?? [], createdAt: new Date(r.created_at as string).toISOString() }
}

/** One integrity result per statement (Phase 3): a re-run replaces it. Same envelope as the analysis; the clear columns hold the level, counts and methodology only. */
export async function replaceIntegrity(client: pg.PoolClient, ctx: TenantContext, statementId: string, r: IntegrityResult): Promise<string> {
  await client.query(`DELETE FROM b2b.statement_integrity WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])
  const id = randomUUID()
  const s = r.integrity_summary
  await client.query(`
    INSERT INTO b2b.statement_integrity (id, org_id, environment, statement_id, methodology_id, methodology_version, overall_level, signal_counts, detectors_evaluated, detectors_not_evaluated, result_enc)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
  [id, ctx.orgId, ctx.environment, statementId, r.methodology.id, r.methodology.version, s.overall_level, JSON.stringify(s.counts_by_severity), s.detectors_evaluated, s.detectors_not_evaluated,
    encryptField(gzipSync(Buffer.from(JSON.stringify(r), 'utf8')).toString('base64'), integrityAad(ctx, id))])
  return id
}

/** Keep the clear-column index of the current signals (one row per instance) in step with the stored integrity result: new keys are added, keys no longer present go inactive (their reviews stay in the history). */
export async function syncSignals(client: pg.PoolClient, ctx: TenantContext, statementId: string, entries: { key: string; detector: string; code: string; severity: string }[]): Promise<void> {
  await client.query(`UPDATE b2b.statement_signals SET active = FALSE WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment])
  if (!entries.length) return
  await client.query(`
    INSERT INTO b2b.statement_signals (org_id, environment, statement_id, signal_key, detector, signal_code, severity, active)
    SELECT $1, $2, $3, u.k, u.d, u.c, u.s, TRUE FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS u(k, d, c, s)
    ON CONFLICT (org_id, environment, statement_id, signal_key) DO UPDATE SET active = TRUE, severity = EXCLUDED.severity`,
  [ctx.orgId, ctx.environment, statementId, entries.map(e => e.key), entries.map(e => e.detector), entries.map(e => e.code), entries.map(e => e.severity)])
}

export async function readIntegrity(client: pg.PoolClient, ctx: TenantContext, statementId: string): Promise<{ id: string; overallLevel: string; signalCounts: Record<string, number>; methodologyVersion: string; result: IntegrityResult; createdAt: string } | null> {
  const r = (await tenantRows(client, ctx, `SELECT * FROM b2b.statement_integrity WHERE statement_id = $1 AND org_id = $2 AND environment = $3`, [statementId, ctx.orgId, ctx.environment]))[0]
  if (!r) return null
  const raw = gunzipSync(Buffer.from(decryptField(r.result_enc as string, integrityAad(ctx, r.id as string)), 'base64')).toString('utf8')
  return { id: r.id as string, overallLevel: r.overall_level as string, signalCounts: r.signal_counts as Record<string, number>, methodologyVersion: r.methodology_version as string, result: JSON.parse(raw) as IntegrityResult, createdAt: new Date(r.created_at as string).toISOString() }
}

// ---- deletion with a record ----------------------------------------------------------------

export type DeletionReason = 'retention' | 'consent_revoked' | 'customer_erasure' | 'org_request'
export interface DeletionCounts { statements: number; rows: number; blobs: number; bytes: number; sets: number }

/** Delete statements (blobs and rows go with them, and every statement set that includes one of them) and write a deletion record for each. No personal data in the record. */
export async function deleteStatements(client: pg.PoolClient, ctx: TenantContext, where: { statementIds?: string[]; customerId?: string; expired?: boolean }, reason: DeletionReason): Promise<DeletionCounts> {
  const found = await tenantRows(client, ctx, `
    SELECT s.id, s.org_id, s.environment, s.customer_id,
           (SELECT count(*)::int FROM b2b.statement_transactions t WHERE t.statement_id = s.id) AS rows,
           (SELECT count(*)::int FROM b2b.statement_blobs b WHERE b.statement_id = s.id) AS blobs,
           (SELECT COALESCE(sum(octet_length(b.ciphertext)), 0)::bigint FROM b2b.statement_blobs b WHERE b.statement_id = s.id) AS bytes
      FROM b2b.statements s
     WHERE s.org_id = $1 AND s.environment = $2
       AND ($3::uuid[] IS NULL OR s.id = ANY($3::uuid[]))
       AND ($4::uuid IS NULL OR s.customer_id = $4::uuid)
       AND ($5::boolean IS NOT TRUE OR s.retention_until < NOW()
            OR s.created_at < NOW() - make_interval(days => COALESCE((SELECT retention_days FROM b2b.statement_settings p WHERE p.org_id = s.org_id AND p.environment = s.environment), 30)))
     ORDER BY s.created_at
     LIMIT 1000
     FOR UPDATE OF s`, [ctx.orgId, ctx.environment, where.statementIds ?? null, where.customerId ?? null, where.expired ?? false])
  const total: DeletionCounts = { statements: 0, rows: 0, blobs: 0, bytes: 0, sets: 0 }
  for (const s of found) {
    // A set is only as long-lived as its shortest-lived member: every set that includes this statement goes first
    // (the member's foreign key to the statement would refuse the delete otherwise), and is counted in the record
    const setsDeleted = (await client.query(`
      DELETE FROM b2b.statement_sets WHERE org_id = $1 AND environment = $2
         AND id IN (SELECT set_id FROM b2b.statement_set_members WHERE org_id = $1 AND environment = $2 AND statement_id = $3)`, [ctx.orgId, ctx.environment, s.id])).rowCount ?? 0
    await client.query(`DELETE FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [s.id, ctx.orgId, ctx.environment])
    await client.query(`
      INSERT INTO b2b.statement_deletions (org_id, environment, statement_id, customer_id, reason, rows_deleted, blobs_deleted, bytes_deleted, sets_deleted)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (org_id, environment, statement_id) DO NOTHING`,
    [ctx.orgId, ctx.environment, s.id, s.customer_id, reason, s.rows, s.blobs, s.bytes, setsDeleted])
    total.statements++; total.rows += s.rows as number; total.blobs += s.blobs as number; total.bytes += Number(s.bytes); total.sets += setsDeleted
  }
  if (total.statements) {
    await appendAuditEvent(client, ctx.orgId, {
      action: 'statement.deleted', actorType: 'system', actorId: `statement-deletion-${reason}`, environment: ctx.environment,
      resourceType: 'statement', resourceId: found.length === 1 ? (found[0].id as string) : undefined,
      metadata: { reason, statements: total.statements, rows: total.rows, blobs: total.blobs, kilobytes: Math.round(total.bytes / 1024), sets: total.sets },
    })
  }
  return total
}
