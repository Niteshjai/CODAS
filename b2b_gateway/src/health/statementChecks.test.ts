// The statement health checks (ADR 0014, Phase 6): thresholds as pure functions, then each check against the real
// database and queue, including a deliberately damaged statement for the storage-encryption check.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { multipartBody } from '../testing/multipart.js'
import { useClassifier } from '../testing/statementClassifier.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool, tenantPool } from '../db/tenantPool.js'
import { runNextJob, enqueueJob } from '../packs/jobs.js'
import { withTenant } from '../tenancy/context.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { salariedPersona } from '../sandbox/statementPersonas.js'
import { redis } from '../db/redis.js'
import { sweepRetention } from '../privacy/retention.js'
import { probeOcr, runWorker, SandboxError } from '../statements/sandbox/run.js'
import { RETENTION_SWEEP_KEY, lastRetentionSweep, recordRetentionSweep } from '../statements/retentionStatus.js'
import {
  STATEMENT_JOB_KINDS, countOverdueStatements, judgeEncryption, judgeRetention, judgeStatementQueue, ocrAvailabilityCheck, sampleStatementEncryption,
  statementEncryptionCheck, statementQueueCheck, statementRetentionCheck,
} from './statementChecks.js'
import { runHealthChecks } from './checks.js'
import { COMPONENTS } from './status.js'
import { registerBuiltinChecks } from './builtinChecks.js'
import { pool } from '../db/connection.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
const salaried = salariedPersona()
const sys = { type: 'system', id: 'test-suite' } as const
let A: TestOrg
let key = ''
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('HealthStmt')
  await setRateLimitPolicy(A.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  key = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, sys)).apiKey
  useClassifier(salaried)
})

async function uploadedStatement(): Promise<string> {
  const h = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  const cid = (await app.inject({ method: 'POST', url: '/v1/customers', headers: h, payload: '{}' })).json().data.id as string
  const c = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/consents`, headers: h, payload: JSON.stringify({ purpose: 'bank_statement_analysis', dataScopes: ['statements'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital' }) })
  assert.equal(c.statusCode, 201, c.body)
  const g = await generateStatement({ seed: 'health', layout: 'zenith', kind: 'pdf', rows: 12 })
  const { body, contentType } = multipartBody({ file: { bytes: g.bytes, filename: g.filename, contentType: g.contentType } })
  const r = await app.inject({ method: 'POST', url: `/v1/customers/${cid}/statements`, headers: { authorization: `Bearer ${key}`, 'content-type': contentType }, payload: body })
  assert.equal(r.statusCode, 202, r.body)
  while (await runNextJob('t', log)) { /* drain */ }
  return r.json().data.statementId as string
}

// ---- queue -----------------------------------------------------------------------------------------------------

test('statement_queue: thresholds (wait, depth, stale, failures) and the check is advisory', () => {
  const ok = { ready: 0, oldestWaitSeconds: 0, running: 1, staleRunning: 0, failedLastHour: 0 }
  assert.equal(judgeStatementQueue(ok).status, 'pass')
  assert.equal(judgeStatementQueue({ ...ok, ready: 3, oldestWaitSeconds: 299 }).status, 'pass')
  assert.equal(judgeStatementQueue({ ...ok, ready: 3, oldestWaitSeconds: 300 }).status, 'warn')
  assert.equal(judgeStatementQueue({ ...ok, ready: 5000 }).status, 'warn')
  assert.equal(judgeStatementQueue({ ...ok, staleRunning: 1 }).status, 'warn')
  assert.equal(judgeStatementQueue({ ...ok, failedLastHour: 9 }).status, 'pass')
  assert.equal(judgeStatementQueue({ ...ok, failedLastHour: 10 }).status, 'warn')
  assert.equal(judgeStatementQueue({ ...ok, oldestWaitSeconds: 1800 }).status, 'fail')
  assert.match(judgeStatementQueue(ok).detail, /0 ready.*1 running.*0 stale.*0 failed/)
  assert.equal(statementQueueCheck(platformPool()).critical, false)
})

test('statement_queue: reads the real queue for the three statement job kinds only (ready, running, stale, failed)', async () => {
  const baseline = await statementQueueCheck(platformPool()).run()
  const ctx = A.ctx()
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  const created: string[] = []
  await withTenant(ctx, async c => {
    created.push(await enqueueJob(c, ctx, 'statement_process', ids[0]))
    created.push(await enqueueJob(c, ctx, 'statement_analyse', ids[1]))
    created.push(await enqueueJob(c, ctx, 'statement_set_analyse', ids[2]))
    created.push(await enqueueJob(c, ctx, 'assessment', ids[3]))     // not a statement job
  })
  try {
    const { queueStats } = await import('./queueChecks.js')
    const before = await queueStats(platformPool(), STATEMENT_JOB_KINDS)
    // one stale running job, one recently failed
    await platformPool().query(`UPDATE b2b.job_queue SET state = 'running', started_at = NOW() - interval '1 hour' WHERE id = $1`, [created[0]])
    await platformPool().query(`UPDATE b2b.job_queue SET state = 'failed', finished_at = NOW() WHERE id = $1`, [created[1]])
    const after = await queueStats(platformPool(), STATEMENT_JOB_KINDS)
    assert.equal(after.ready, before.ready - 2)
    assert.equal(after.running, before.running + 1)
    assert.equal(after.staleRunning, before.staleRunning + 1)
    assert.equal(after.failedLastHour, before.failedLastHour + 1)
    const r = await statementQueueCheck(platformPool()).run()
    assert.equal(r.status, 'warn', 'a stale running job warns')
    assert.ok(baseline.detail)
  } finally {
    await platformPool().query(`DELETE FROM b2b.job_queue WHERE id = ANY($1)`, [created])
  }
})

// ---- OCR -------------------------------------------------------------------------------------------------------

test('statement_ocr: pass when the engine loads, warn (never fail) when data is missing, slow or broken; the result is cached', async () => {
  let calls = 0
  let clock = 0
  let outcome: () => Promise<'ready' | 'unavailable'> = async () => 'ready'
  const check = ocrAvailabilityCheck({ probe: () => { calls++; return outcome() }, now: () => clock })
  assert.equal(check.critical, false)
  assert.equal((await check.run()).status, 'pass')
  assert.equal((await check.run()).status, 'pass')
  assert.equal(calls, 1, 'a healthy result is cached')
  clock += 5 * 60_000 + 1
  outcome = async () => 'unavailable'
  const miss = await check.run()
  assert.equal(miss.status, 'warn'); assert.match(miss.detail!, /OCR_UNAVAILABLE/)
  clock += 61_000
  outcome = async () => { throw new SandboxError('PARSE_TIMEOUT') }
  const slow = await check.run()
  assert.equal(slow.status, 'warn'); assert.match(slow.detail!, /did not load within/)
  clock += 61_000
  outcome = async () => { throw new SandboxError('PARSE_FAILED') }
  assert.equal((await check.run()).status, 'warn')
})

test('statement_ocr: the real probe loads the local tesseract data inside the sandbox, and reports missing data without downloading', async () => {
  assert.equal(await probeOcr(30_000), 'ready')
  assert.equal(await runWorker<string>({ op: 'probe_ocr', ocrLangPath: 'C:/definitely/not/here' }, { timeoutMs: 20_000 }), 'unavailable')
})

// ---- retention -------------------------------------------------------------------------------------------------

test('statement_retention: sweep age and overdue statements judged against thresholds, and the check is advisory', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const MIN = 60_000
  assert.equal(judgeRetention(ago(20 * MIN), { count: 0, oldestOverdueMs: 0 }, now).status, 'pass')
  assert.equal(judgeRetention(null, null, now).status, 'warn')
  assert.equal(judgeRetention(ago(61 * MIN), null, now).status, 'warn')
  assert.equal(judgeRetention(ago(25 * 3600_000), null, now).status, 'fail')
  assert.equal(judgeRetention(ago(5 * MIN), { count: 2, oldestOverdueMs: 2 * 3600_000 }, now).status, 'warn')
  assert.equal(judgeRetention(ago(5 * MIN), { count: 1, oldestOverdueMs: 26 * 3600_000 }, now).status, 'fail')
  assert.match(judgeRetention(ago(5 * MIN), { count: 2, oldestOverdueMs: 1 }, now).detail, /2 statements past retention_until/)
  assert.equal(statementRetentionCheck({ lastSweep: async () => null }).critical, false)
})

test('statement_retention: a completed sweep records its time, and overdue statements are counted across tenants without reading content', async () => {
  await redis.del(RETENTION_SWEEP_KEY)
  assert.equal(await lastRetentionSweep(redis), null)
  assert.equal((await statementRetentionCheck({ lastSweep: () => lastRetentionSweep(redis) }).run()).status, 'warn')
  await sweepRetention()
  const at = await lastRetentionSweep(redis)
  assert.ok(at && Date.now() - at.getTime() < 120_000, 'the sweep recorded its completion')
  assert.equal((await statementRetentionCheck({ lastSweep: () => lastRetentionSweep(redis) }).run()).status, 'pass')
  await recordRetentionSweep(new Date(Date.now() - 3 * 3600_000))
  assert.equal((await statementRetentionCheck({ lastSweep: () => lastRetentionSweep(redis) }).run()).status, 'warn')
  await recordRetentionSweep()

  const id = await uploadedStatement()
  const none = await countOverdueStatements()
  await platformPool().query(`UPDATE b2b.statements SET retention_until = NOW() - interval '30 hours' WHERE id = $1`, [id])
  const one = await countOverdueStatements()
  assert.equal(one.count, none.count + 1)
  assert.ok(one.oldestOverdueMs >= 29 * 3600_000)
  const r = await statementRetentionCheck({ lastSweep: () => lastRetentionSweep(redis), overdue: () => countOverdueStatements() }).run()
  assert.equal(r.status, 'fail', 'a statement a day late fails the (advisory) check')
  assert.ok(!JSON.stringify(r).includes(id), 'no identifier in the detail')
  await sweepRetention()        // the sweep deletes it, so the next count is back to the baseline
  assert.equal((await countOverdueStatements()).count, none.count)
})

// ---- storage encryption ----------------------------------------------------------------------------------------

test('statement_encryption: critical; a stored statement passes (files and columns are ciphertext the keyring decrypts)', async () => {
  const id = await uploadedStatement()
  const s = await sampleStatementEncryption(50)
  assert.ok(s.statements >= 1 && s.blobsChecked >= 3 && s.columnsChecked >= 2, JSON.stringify(s))
  assert.equal(s.undecryptable, 0); assert.equal(s.plaintext, 0)
  const check = statementEncryptionCheck()
  assert.equal(check.critical, true)
  const r = await check.run()
  assert.equal(r.status, 'pass', String(r.detail))
  assert.ok(!JSON.stringify(r).includes(id), 'no identifier in the detail')
})

test('statement_encryption: a plaintext column, a damaged file chunk and a wrong-key data key are each caught, and the output stays counts only', async () => {
  const id = await uploadedStatement()
  const q = (sql: string, p: unknown[]) => platformPool().query(sql, p)
  const tx = (await q(`SELECT id, narration_enc FROM b2b.statement_transactions WHERE statement_id = $1 ORDER BY id LIMIT 1`, [id])).rows[0]
  // 1. plaintext in an encrypted column
  await q(`UPDATE b2b.statement_transactions SET narration_enc = 'plain text narration' WHERE id = $1`, [tx.id])
  let s = await sampleStatementEncryption(50)
  assert.ok(s.plaintext >= 1, JSON.stringify(s))
  assert.equal(statementEncryptionCheck(async () => s).critical, true)
  assert.equal((await statementEncryptionCheck(async () => s).run()).status, 'fail')
  await q(`UPDATE b2b.statement_transactions SET narration_enc = $2 WHERE id = $1`, [tx.id, tx.narration_enc])
  // 2. a file chunk that no longer authenticates
  const blob = (await q(`SELECT id, ciphertext FROM b2b.statement_blobs WHERE statement_id = $1 AND chunk_no = 0 LIMIT 1`, [id])).rows[0]
  const bad = Buffer.from(blob.ciphertext); bad[0] ^= 0xff
  await q(`UPDATE b2b.statement_blobs SET ciphertext = $2 WHERE id = $1`, [blob.id, bad])
  s = await sampleStatementEncryption(50)
  assert.ok(s.undecryptable >= 1, JSON.stringify(s))
  const failing = await statementEncryptionCheck(async () => s).run()
  assert.equal(failing.status, 'fail')
  assert.match(String(failing.detail), /^\d+ statements sampled/)
  await q(`UPDATE b2b.statement_blobs SET ciphertext = $2 WHERE id = $1`, [blob.id, blob.ciphertext])
  // 3. a data key wrapped with a key the keyring does not have
  const dek = (await q(`SELECT dek_enc FROM b2b.statements WHERE id = $1`, [id])).rows[0].dek_enc as string
  await q(`UPDATE b2b.statements SET dek_enc = $2 WHERE id = $1`, [id, dek.replace(/^v1\.[^.]+\./, 'v1.k-gone.')])
  s = await sampleStatementEncryption(50)
  assert.ok(s.undecryptable >= 1, JSON.stringify(s))
  await q(`UPDATE b2b.statements SET dek_enc = $2 WHERE id = $1`, [id, dek])
  s = await sampleStatementEncryption(50)
  assert.equal(s.undecryptable + s.plaintext, 0, 'restored')
})

test('statement_encryption: pure judgement (undecryptable or plaintext fail, an old key warns, nothing stored passes)', () => {
  const base = { statements: 3, blobsChecked: 6, columnsChecked: 6, undecryptable: 0, plaintext: 0, onOldKey: 0 }
  assert.equal(judgeEncryption(base).status, 'pass')
  assert.equal(judgeEncryption({ ...base, statements: 0, blobsChecked: 0, columnsChecked: 0 }).status, 'pass')
  assert.equal(judgeEncryption({ ...base, onOldKey: 1 }).status, 'warn')
  assert.equal(judgeEncryption({ ...base, undecryptable: 1 }).status, 'fail')
  assert.equal(judgeEncryption({ ...base, plaintext: 1 }).status, 'fail')
})

// ---- registration ----------------------------------------------------------------------------------------------

test('the checks are registered (platform ones only for the CLI) and the status page has a statements component without exposing check names', async () => {
  const { listHealthChecks } = await import('./checks.js')
  registerBuiltinChecks({ pool, redis })
  const names = listHealthChecks().map(c => c.name)
  for (const n of ['statement_queue', 'statement_ocr', 'statement_retention']) assert.ok(names.includes(n), n)
  assert.ok(!names.includes('statement_encryption'), 'platform checks are CLI-only')
  registerBuiltinChecks({ pool, redis, includePlatformChecks: true })
  assert.ok(listHealthChecks().map(c => c.name).includes('statement_encryption'))
  const comp = COMPONENTS.find(c => c.id === 'statements')!
  assert.ok(comp.checks.includes('statement_queue') && comp.checks.includes('statement_ocr'))
  const report = await runHealthChecks({ checks: listHealthChecks().filter(c => c.name.startsWith('statement_')), timeoutMs: 30_000 })
  assert.ok(report.checks.every(c => c.status !== 'fail' || c.name === 'statement_retention'), JSON.stringify(report.checks.map(c => [c.name, c.status])))
  void tenantPool
})
