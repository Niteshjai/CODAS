import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { encryptField } from '../crypto/fieldCrypto.js'
import { tenantContext, tenantRows, withPlatformTenant, type Environment, type TenantContext } from '../tenancy/context.js'
import { narrationAad, openBlob, referenceAad, sealBlob, type BlobKind, type SealedChunk } from './crypto.js'
import type { ParsedRow } from './types.js'

// Database access for statements: settings, encrypted blobs, parsed rows, deletion with a record.
// Everything runs on a tenant client (row-level security); nothing here logs a value.

// ---- settings ------------------------------------------------------------------------------

export interface StatementSettings {
  retentionDays: number
  allowRawNarration: boolean
  parseConfidenceThreshold: number
  aiClassificationEnabled: boolean
  largeTxnThresholdPaise: number | null
  isDefault: boolean
  updatedAt: string | null
}
export const DEFAULT_STATEMENT_SETTINGS = { retentionDays: 30, allowRawNarration: false, parseConfidenceThreshold: 0.8, aiClassificationEnabled: false, largeTxnThresholdPaise: null }

export async function getStatementSettings(client: pg.PoolClient, ctx: TenantContext): Promise<StatementSettings> {
  const r = (await client.query(`SELECT * FROM b2b.statement_settings WHERE org_id = $1 AND environment = $2`, [ctx.orgId, ctx.environment])).rows[0]
  if (!r) return { ...DEFAULT_STATEMENT_SETTINGS, isDefault: true, updatedAt: null }
  return {
    retentionDays: r.retention_days, allowRawNarration: r.allow_raw_narration, parseConfidenceThreshold: Number(r.parse_confidence_threshold),
    aiClassificationEnabled: r.ai_classification_enabled, largeTxnThresholdPaise: r.large_txn_threshold_paise === null ? null : Number(r.large_txn_threshold_paise),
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
        INSERT INTO b2b.statement_settings (org_id, environment, retention_days, allow_raw_narration, parse_confidence_threshold, ai_classification_enabled, large_txn_threshold_paise, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        ON CONFLICT (org_id, environment) DO UPDATE SET retention_days = EXCLUDED.retention_days, allow_raw_narration = EXCLUDED.allow_raw_narration,
          parse_confidence_threshold = EXCLUDED.parse_confidence_threshold, ai_classification_enabled = EXCLUDED.ai_classification_enabled,
          large_txn_threshold_paise = EXCLUDED.large_txn_threshold_paise, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [orgId, environment, next.retentionDays, next.allowRawNarration, next.parseConfidenceThreshold, next.aiClassificationEnabled, next.largeTxnThresholdPaise, opts.operator])
    } catch (err) {
      if ((err as { code?: string }).code === '23514') throw new ApiError(400, 'VALIDATION_ERROR', 'Statement settings are out of range (retention 1-365 days, confidence threshold 0.5-1, large transaction threshold above zero)')
      throw err
    }
    await appendAuditEvent(client, orgId, {
      action: 'statement_settings.updated', actorType: 'platform_operator', actorId: opts.operator, environment, resourceType: 'statement_settings', resourceId: orgId,
      metadata: { retentionDays: next.retentionDays, allowRawNarration: next.allowRawNarration, parseConfidenceThreshold: next.parseConfidenceThreshold, aiClassificationEnabled: next.aiClassificationEnabled, largeTxnThresholdPaise: next.largeTxnThresholdPaise },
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
        (id, org_id, environment, statement_id, page_no, row_no, transaction_date, value_date, narration_enc, debit_paise, credit_paise, balance_paise, mode, reference_enc, row_confidence, warnings)
      SELECT t.id, $2, $3, $4, t.page_no, t.row_no, t.txn_date, t.value_date, t.narration_enc, t.debit, t.credit, t.balance, t.mode, t.reference_enc, t.conf,
             COALESCE(string_to_array(NULLIF(t.warnings, ''), ','), '{}')
        FROM unnest($1::uuid[], $5::int[], $6::int[], $7::date[], $8::date[], $9::text[], $10::bigint[], $11::bigint[], $12::bigint[], $13::text[], $14::text[], $15::numeric[], $16::text[])
          AS t(id, page_no, row_no, txn_date, value_date, narration_enc, debit, credit, balance, mode, reference_enc, conf, warnings)`,
    [ids, ctx.orgId, ctx.environment, statementId,
      part.map(r => r.pageNo), part.map(r => r.rowNo), part.map(r => r.transactionDate), part.map(r => r.valueDate),
      part.map((r, k) => encryptField(r.narration, narrationAad(ctx, ids[k]))),
      part.map(r => r.debitPaise), part.map(r => r.creditPaise), part.map(r => r.balancePaise), part.map(r => r.mode),
      part.map((r, k) => (r.reference ? encryptField(r.reference, referenceAad(ctx, ids[k])) : null)),
      part.map(r => r.rowConfidence), part.map(r => r.warnings.join(','))])
  }
}

// ---- deletion with a record ----------------------------------------------------------------

export type DeletionReason = 'retention' | 'consent_revoked' | 'customer_erasure' | 'org_request'
export interface DeletionCounts { statements: number; rows: number; blobs: number; bytes: number }

/** Delete statements (blobs and rows go with them) and write a deletion record for each. No personal data in the record. */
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
  const total: DeletionCounts = { statements: 0, rows: 0, blobs: 0, bytes: 0 }
  for (const s of found) {
    await client.query(`DELETE FROM b2b.statements WHERE id = $1 AND org_id = $2 AND environment = $3`, [s.id, ctx.orgId, ctx.environment])
    await client.query(`
      INSERT INTO b2b.statement_deletions (org_id, environment, statement_id, customer_id, reason, rows_deleted, blobs_deleted, bytes_deleted)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (org_id, environment, statement_id) DO NOTHING`,
    [ctx.orgId, ctx.environment, s.id, s.customer_id, reason, s.rows, s.blobs, s.bytes])
    total.statements++; total.rows += s.rows as number; total.blobs += s.blobs as number; total.bytes += Number(s.bytes)
  }
  if (total.statements) {
    await appendAuditEvent(client, ctx.orgId, {
      action: 'statement.deleted', actorType: 'system', actorId: `statement-deletion-${reason}`, environment: ctx.environment,
      resourceType: 'statement', resourceId: found.length === 1 ? (found[0].id as string) : undefined,
      metadata: { reason, statements: total.statements, rows: total.rows, blobs: total.blobs, kilobytes: Math.round(total.bytes / 1024) },
    })
  }
  return total
}
