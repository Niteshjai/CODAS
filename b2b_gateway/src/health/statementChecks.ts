import type { Pool } from 'pg'
import { registerHealthCheck, type CheckStatus, type HealthCheck } from './checks.js'
import { lastRetentionSweep } from '../statements/retentionStatus.js'
import { probeOcr } from '../statements/sandbox/run.js'
import { QUEUE_THRESHOLDS, judgeQueue, queueStats, type QueueStats, type QueueThresholds } from './queueChecks.js'

// Health checks for the bank statement analyser (ADR 0014, Phase 6). Each says whether it is critical and why.
// None prints a value from a document: counts, ages and yes/no only.
//
//   statement_queue      advisory   a backlog delays results; the synchronous API (upload, reads) keeps working
//   statement_ocr        advisory   only scanned PDFs need OCR; without it they go to manual review with a code
//   statement_retention  advisory (not on the status page: an operations concern, and it reads "no sweep yet" for the first minutes after a deploy)   a late sweep keeps data longer than promised (a compliance duty, so it escalates to
//                                   FAIL after a day), but stopping the whole API for it would not help anyone
//   statement_encryption CRITICAL   (platform checks: the CLI) a stored file or encrypted column that is plaintext, or that the
//                                   keyring cannot decrypt, breaks the central promise of ADR 0014; a deploy must not go on past it
// The status page folds statement_queue and statement_ocr into one "Bank statement analysis" component.

export const STATEMENT_JOB_KINDS = ['statement_process', 'statement_analyse', 'statement_set_analyse']

export const STATEMENT_QUEUE_THRESHOLDS: QueueThresholds & { warnFailedLastHour: number } = { ...QUEUE_THRESHOLDS, warnFailedLastHour: 10 }

export function judgeStatementQueue(s: QueueStats, t = STATEMENT_QUEUE_THRESHOLDS): { status: CheckStatus; detail: string } {
  const j = judgeQueue(s, t)
  if (j.status === 'pass' && s.failedLastHour >= t.warnFailedLastHour) return { status: 'warn', detail: j.detail }
  return j
}

export function statementQueueCheck(pool: Pool): HealthCheck {
  return {
    name: 'statement_queue', critical: false,
    description: 'Statement parse, analysis and set jobs start promptly: ready, running, stale and failed counts (warn from 5 minutes of waiting, 5000 ready, a stale job or 10 failures in an hour; fail from 30 minutes)',
    run: async () => judgeStatementQueue(await queueStats(pool, STATEMENT_JOB_KINDS)),
  }
}

// ---- OCR ---------------------------------------------------------------------------------------------------------

export const OCR_PROBE_TIMEOUT_MS = 2500

export interface OcrCheckDeps { probe: (timeoutMs: number) => Promise<'ready' | 'unavailable'>; now?: () => number }

/** The OCR engine and its local language data load inside the sandbox within a timeout. The result is cached (loading is not free). */
export function ocrAvailabilityCheck(deps: OcrCheckDeps): HealthCheck {
  const now = deps.now ?? Date.now
  let cached: { at: number; ttl: number; result: { status: CheckStatus; detail: string } } | null = null
  return {
    name: 'statement_ocr', critical: false,
    description: `The OCR engine loads its local language data inside the parsing sandbox within ${OCR_PROBE_TIMEOUT_MS} ms (cached 5 minutes when healthy)`,
    run: async () => {
      if (cached && now() - cached.at < cached.ttl) return cached.result
      const t0 = now()
      let result: { status: CheckStatus; detail: string }
      try {
        const r = await deps.probe(OCR_PROBE_TIMEOUT_MS)
        result = r === 'ready'
          ? { status: 'pass', detail: `engine and local language data loaded in ${now() - t0} ms` }
          : { status: 'warn', detail: 'language data not found: scanned statements will go to manual review (OCR_UNAVAILABLE)' }
      } catch (err) {
        const code = (err as { code?: string }).code
        result = { status: 'warn', detail: code === 'PARSE_TIMEOUT' ? `engine did not load within ${OCR_PROBE_TIMEOUT_MS} ms` : `engine failed to load (${code ?? 'error'})` }
      }
      cached = { at: now(), ttl: result.status === 'pass' ? 5 * 60_000 : 60_000, result }
      return result
    },
  }
}

// ---- retention ---------------------------------------------------------------------------------------------------

export const RETENTION_THRESHOLDS = { warnSweepAgeMs: 60 * 60_000, failSweepAgeMs: 24 * 3_600_000, overdueGraceMs: 3_600_000, failOverdueAgeMs: 24 * 3_600_000 }

export interface OverdueStatements { count: number; oldestOverdueMs: number }
export interface RetentionDeps {
  lastSweep: () => Promise<Date | null>
  /** Needs every tenant: only given where platform checks run (the CLI). */
  overdue?: () => Promise<OverdueStatements>
  now?: () => Date
}

const human = (ms: number) => ms >= 3_600_000 ? `${Math.round(ms / 360_000) / 10} h` : `${Math.round(ms / 60_000)} min`

export function judgeRetention(last: Date | null, overdue: OverdueStatements | null, now: Date, t = RETENTION_THRESHOLDS): { status: CheckStatus; detail: string } {
  const parts: string[] = []
  let status: CheckStatus = 'pass'
  const raise = (s: CheckStatus) => { if (s === 'fail' || (s === 'warn' && status === 'pass')) status = s }
  if (!last) { parts.push('no completed sweep recorded yet (the worker role runs one every 15 minutes)'); raise('warn') }
  else {
    const age = now.getTime() - last.getTime()
    parts.push(`last sweep ${human(Math.max(0, age))} ago`)
    if (age >= t.failSweepAgeMs) raise('fail'); else if (age >= t.warnSweepAgeMs) raise('warn')
  }
  if (overdue) {
    parts.push(`${overdue.count} statement${overdue.count === 1 ? '' : 's'} past retention_until`)
    if (overdue.count > 0) raise(overdue.oldestOverdueMs >= t.failOverdueAgeMs ? 'fail' : 'warn')
  }
  return { status, detail: parts.join('; ') }
}

export function statementRetentionCheck(deps: RetentionDeps): HealthCheck {
  return {
    name: 'statement_retention', critical: false,
    description: 'The retention sweep finished recently (warn after 1 hour, fail after 24) and no statement is more than an hour past retention_until (any is a warning; fail when one is a day late)',
    run: async () => judgeRetention(await deps.lastSweep(), deps.overdue ? await deps.overdue() : null, (deps.now ?? (() => new Date()))()),
  }
}

/** Every tenant, counts only. Platform checks only: it visits each organisation. */
export async function countOverdueStatements(now = new Date(), graceMs = RETENTION_THRESHOLDS.overdueGraceMs): Promise<OverdueStatements> {
  const { platformPool } = await import('../db/tenantPool.js')
  const { ENVIRONMENTS, tenantContext, withPlatformTenant } = await import('../tenancy/context.js')
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations ORDER BY id`)).rows.map(r => r.id as string)
  let count = 0
  let oldest = 0
  const cutoff = new Date(now.getTime() - graceMs)
  for (const orgId of orgs) for (const env of ENVIRONMENTS) {
    await withPlatformTenant(tenantContext(orgId, env), async client => {
      const r = (await client.query(`SELECT count(*)::int AS n, min(retention_until) AS oldest FROM b2b.statements WHERE org_id = $1 AND environment = $2 AND retention_until < $3`, [orgId, env, cutoff])).rows[0]
      count += r.n
      if (r.oldest) oldest = Math.max(oldest, now.getTime() - new Date(r.oldest).getTime())
    })
  }
  return { count, oldestOverdueMs: oldest }
}

// ---- storage encryption ------------------------------------------------------------------------------------------

export interface EncryptionSample { statements: number; blobsChecked: number; columnsChecked: number; undecryptable: number; plaintext: number; onOldKey: number }

export function judgeEncryption(s: EncryptionSample): { status: CheckStatus; detail: string } {
  const detail = `${s.statements} statements sampled: ${s.blobsChecked} stored file chunks and ${s.columnsChecked} encrypted columns checked, ${s.undecryptable} undecryptable, ${s.plaintext} plaintext, ${s.onOldKey} not on the active key`
  if (s.undecryptable > 0 || s.plaintext > 0) return { status: 'fail', detail }
  if (s.onOldKey > 0) return { status: 'warn', detail }
  return { status: 'pass', detail: s.statements ? detail : 'no statements stored yet: nothing to sample' }
}

const MAGIC = [Buffer.from('%PDF'), Buffer.from([0x50, 0x4b, 0x03, 0x04])]

/**
 * Sample the newest stored statements (at most `limit`, across tenants): the wrapped data key must unwrap, a stored file chunk must
 * authenticate under it and must not be the plaintext (nor start with a PDF / ZIP signature), and an encrypted column must decrypt and
 * differ from its plaintext. Counts only: no value, identifier or byte is ever returned or logged.
 */
export async function sampleStatementEncryption(limit = 12): Promise<EncryptionSample> {
  const { platformPool } = await import('../db/tenantPool.js')
  const { ENVIRONMENTS, tenantContext, withPlatformTenant } = await import('../tenancy/context.js')
  const { unwrapDataKey, openBlob } = await import('../statements/crypto.js')
  const { decryptField, keyIdOf } = await import('../crypto/fieldCrypto.js')
  const { activeKeyProvider } = await import('../crypto/keyProviders.js')
  const { narrationAad } = await import('../statements/crypto.js')
  const active = activeKeyProvider().activeKeyId()
  const out: EncryptionSample = { statements: 0, blobsChecked: 0, columnsChecked: 0, undecryptable: 0, plaintext: 0, onOldKey: 0 }
  const orgs = (await platformPool().query(`SELECT id FROM b2b.organizations ORDER BY created_at DESC LIMIT 200`)).rows.map(r => r.id as string)
  for (const orgId of orgs) for (const env of ENVIRONMENTS) {
    if (out.statements >= limit) return out
    const ctx = tenantContext(orgId, env)
    await withPlatformTenant(ctx, async client => {
      const stmts = (await client.query(`SELECT id, dek_enc FROM b2b.statements WHERE org_id = $1 AND environment = $2 ORDER BY created_at DESC LIMIT $3`, [orgId, env, limit - out.statements])).rows
      for (const s of stmts) {
        out.statements++
        let dek: Buffer
        try {
          dek = unwrapDataKey(s.dek_enc as string, ctx, s.id as string)
          out.columnsChecked++
          if (keyIdOf(s.dek_enc as string) !== active) out.onOldKey++
        } catch { out.undecryptable++; continue }
        const blobs = (await client.query(`SELECT DISTINCT ON (kind) kind, page_no, chunk_no, iv, tag, ciphertext FROM b2b.statement_blobs WHERE org_id = $1 AND environment = $2 AND statement_id = $3 AND chunk_no = 0 ORDER BY kind, page_no`, [orgId, env, s.id])).rows
        for (const b of blobs) {
          out.blobsChecked++
          try {
            const chunk = { chunkNo: 0, iv: b.iv as Buffer, tag: b.tag as Buffer, ciphertext: b.ciphertext as Buffer }
            const plain = openBlob(dek, ctx, s.id as string, b.kind, b.page_no as number, [chunk])
            const probe = plain.subarray(0, 16)
            if (MAGIC.some(m => chunk.ciphertext.subarray(0, m.length).equals(m)) || (probe.length >= 8 && chunk.ciphertext.subarray(0, probe.length).equals(probe))) out.plaintext++
          } catch { out.undecryptable++ }
        }
        const t = (await client.query(`SELECT id, narration_enc FROM b2b.statement_transactions WHERE org_id = $1 AND environment = $2 AND statement_id = $3 ORDER BY id LIMIT 1`, [orgId, env, s.id])).rows[0]
        if (t) {
          out.columnsChecked++
          const token = t.narration_enc as string
          if (!/^v1\.[^.]+\.[^.]+\.[^.]+\.[^.]+$/.test(token)) out.plaintext++
          else {
            try { if (decryptField(token, narrationAad(ctx, t.id as string)) === token) out.plaintext++ } catch { out.undecryptable++ }
            if (keyIdOf(token) !== active) out.onOldKey++
          }
        }
      }
    })
  }
  return out
}

export function statementEncryptionCheck(sample: () => Promise<EncryptionSample> = sampleStatementEncryption): HealthCheck {
  return {
    name: 'statement_encryption', critical: true,
    description: 'Sampled stored statement files and encrypted columns are ciphertext that the keyring decrypts, never plaintext (counts only; no data is read out)',
    run: async () => judgeEncryption(await sample()),
  }
}

// ---- registration ------------------------------------------------------------------------------------------------

export function registerStatementChecks(deps: { pool: Pool; redis: { get(key: string): Promise<string | null> }; includePlatformChecks: boolean }): void {
  registerHealthCheck(statementQueueCheck(deps.pool))
  registerHealthCheck(ocrAvailabilityCheck({ probe: probeOcr }))
  registerHealthCheck(statementRetentionCheck({ lastSweep: () => lastRetentionSweep(deps.redis), overdue: deps.includePlatformChecks ? () => countOverdueStatements() : undefined }))
  if (deps.includePlatformChecks) registerHealthCheck(statementEncryptionCheck())
}
