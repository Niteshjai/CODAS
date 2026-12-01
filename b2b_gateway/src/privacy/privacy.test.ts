// Phase 8: retention (grace, anonymise, time-based), verified erasure with certificates, the
// auditor export, key rotation / re-encryption, the envelope key provider, and the secret scanner.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { createApiKey } from '../auth/apiKeys.js'
import { SCOPES } from '../auth/apiKeyFormat.js'
import { withTenant } from '../tenancy/context.js'
import { setRateLimitPolicy } from '../tenancy/platformOps.js'
import { platformPool } from '../db/tenantPool.js'
import { resetB2BConfigForTests } from '../config/b2bConfig.js'
import { canonicalJson } from '../audit/auditLog.js'
import { processDeletionRequest, setDeletionDispatcher } from '../consent/deletion.js'
import { runNextJob } from '../packs/jobs.js'
import '../packs/results.js'
import { setRetentionPolicy, applyRetention } from './retention.js'
import { ENCRYPTED_COLUMNS } from '../crypto/encryptedColumns.js'
import { keyUsage, reencryptAll } from '../crypto/reencrypt.js'
import { envelopeKeyProvider, initKeyProvider, parseWrappedKeyring, createUnwrapper } from '../crypto/keyProviders.js'
import { encryptField, decryptField } from '../crypto/fieldCrypto.js'
import { encryptionKeysCheck } from '../health/tenancyChecks.js'
import { setWebhookTransportForTests } from '../webhooks/transport.js'

const app: FastifyInstance = await testApp()
const log = { info: () => {}, warn: () => {}, error: () => {} }
let A: TestOrg
let B: TestOrg
const keys: Record<string, string> = {}
const dispatched: string[] = []
const REPO_ROOT = join(process.cwd(), '..')

before(async () => {
  await requireEnforcedRls()
  A = await createTestOrg('PrivA')
  B = await createTestOrg('PrivB')
  for (const o of [A, B]) await setRateLimitPolicy(o.orgId, 'sandbox', { perKeyPerMinute: 100_000, perOrgPerMinute: 100_000, dailyQuota: 1_000_000 }, { operator: 'test-suite' })
  keys.A = (await createApiKey(A.ctx(), { name: 'a', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.B = (await createApiKey(B.ctx(), { name: 'b', scopes: [...SCOPES] }, { type: 'system', id: 'test-suite' })).apiKey
  keys.noAudit = (await createApiKey(A.ctx(), { name: 'n', scopes: ['consent:write'] }, { type: 'system', id: 'test-suite' })).apiKey
  setDeletionDispatcher(async (_c, id) => { dispatched.push(id) })
  setWebhookTransportForTests({ validateUrl: async () => {}, send: async () => ({ statusCode: 200, errorCode: null, durationMs: 1 }) })
})
after(() => { setDeletionDispatcher(null); setWebhookTransportForTests(null) })

const call = (k: string, method: 'GET' | 'POST', url: string, body?: unknown) =>
  app.inject({ method, url: `/v1${url}`, headers: { authorization: `Bearer ${keys[k]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined })
const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString()
async function drain() { while (await runNextJob('t', log)) { /* run every ready job */ } }

async function customerWithData(k = 'A', externalRef?: string) {
  const cid = (await call(k, 'POST', '/customers', externalRef ? { externalRef } : {})).json().data.id as string
  const consent = (await call(k, 'POST', `/customers/${cid}/consents`, {
    purpose: 'credit_assessment', dataScopes: ['accounts', 'investments', 'transactions'], grantedAt: iso(-1), expiresAt: iso(60), collectedBy: 'institution_digital',
  })).json().data
  const push = await call(k, 'POST', `/customers/${cid}/data`, {
    consentId: consent.id, source: 'institution_records',
    accounts: [
      { type: 'savings', institution: 'Konkan Bank', accountRef: `SB${randomBytes(4).toString('hex')}`, currentValue: 50000,
        transactions: { items: [{ date: '2026-10-01', amount: 40000, type: 'CR', narration: 'SALARY OCT' }, { date: '2026-10-05', amount: 9000, type: 'DR', narration: 'NACH LOAN EMI' }] } },
      { type: 'mutual_fund', institution: 'Bluehill', accountRef: `F${randomBytes(4).toString('hex')}`, currentValue: 80000 },
    ],
  })
  assert.equal(push.statusCode, 201, push.body)
  return { cid, consentId: consent.id as string }
}

// ---- retention -----------------------------------------------------------------------------------

test('retention policy: defaults, validation, and visible to the institution', async () => {
  const def = (await call('A', 'GET', '/retention-policy')).json().data
  assert.deepEqual([def.isDefault, def.postConsentGraceDays, def.onConsentEnd, def.resultRetentionDays], [true, 0, 'delete', 365])
  await assert.rejects(setRetentionPolicy(A.orgId, 'sandbox', { postConsentGraceDays: 400 }, { operator: 'test-suite' }), /out of range/)
  await setRetentionPolicy(A.orgId, 'sandbox', { postConsentGraceDays: 3 }, { operator: 'test-suite' })
  const now = (await call('A', 'GET', '/retention-policy')).json().data
  assert.deepEqual([now.isDefault, now.postConsentGraceDays, now.onConsentEnd], [false, 3, 'delete'])
  assert.equal((await call('B', 'GET', '/retention-policy')).json().data.isDefault, true, 'per organisation')
})

test('a grace period delays deletion, never access', async () => {
  const { cid, consentId } = await customerWithData()
  dispatched.length = 0
  const rv = (await call('A', 'POST', `/consents/${consentId}/revoke`, {})).json().data
  assert.equal(dispatched.length, 0, 'not dispatched while within the grace period')
  assert.equal((await call('A', 'GET', `/customers/${cid}/assets?purpose=credit_assessment`)).json().error.code, 'CONSENT_REQUIRED', 'access stops at once')
  const req = (await withTenant(A.ctx(), c => c.query(`SELECT not_before, action FROM b2b.data_deletion_requests WHERE id = $1`, [rv.deletion.requestId]))).rows[0]
  assert.ok(Math.abs(new Date(req.not_before).getTime() - (Date.now() + 3 * 86_400_000)) < 120_000)
  assert.equal(await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId)), null, 'not yet')
  const still = await withTenant(A.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.customer_accounts WHERE customer_id = $1`, [cid]))
  assert.equal(still.rows[0].n, 2)
  await platformPool().query(`UPDATE b2b.data_deletion_requests SET not_before = NOW() - interval '1 minute' WHERE id = $1`, [rv.deletion.requestId])
  const done = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId))
  assert.equal(done!.counts.accounts, 2)
})

test('anonymise on consent end: holdings leave the customer, stripped of every reference', async () => {
  await setRetentionPolicy(A.orgId, 'sandbox', { postConsentGraceDays: 0, onConsentEnd: 'anonymise' }, { operator: 'test-suite' })
  const { cid, consentId } = await customerWithData()
  const rv = (await call('A', 'POST', `/consents/${consentId}/revoke`, {})).json().data
  const done = await withTenant(A.ctx(), c => processDeletionRequest(c, A.ctx(), rv.deletion.requestId))
  assert.equal(done!.counts.accounts, 0)
  assert.equal(done!.counts.anonymised, 2 + 2, '2 holdings and their 2 transactions')
  const left = await withTenant(A.ctx(), c => c.query(`SELECT count(*)::int AS n FROM b2b.customer_accounts WHERE customer_id = $1`, [cid]))
  assert.equal(left.rows[0].n, 0)
  const pool = (await withTenant(A.ctx(), c => c.query(`
    SELECT a.institution_name, a.masked_ref, a.attributes::text, a.customer_id, (SELECT count(*)::int FROM b2b.customer_transactions t WHERE t.account_id = a.id AND t.counterparty_hash IS NOT NULL) AS linked
      FROM b2b.customer_accounts a JOIN b2b.end_customers c ON c.id = a.customer_id WHERE c.status = 'anonymised_pool'`))).rows
  assert.ok(pool.length >= 2)
  assert.ok(pool.every(p => p.institution_name === null && p.masked_ref === null && p.attributes === '{}' && p.linked === 0))
  assert.equal((await call('A', 'GET', `/customers/${pool[0].customer_id}`)).json().error.code, 'CUSTOMER_NOT_FOUND', 'the pool is not a customer')
  assert.ok(!(await call('A', 'GET', '/customers?limit=200')).json().data.some((c: any) => c.id === pool[0].customer_id))
  await setRetentionPolicy(A.orgId, 'sandbox', { onConsentEnd: 'delete' }, { operator: 'test-suite' })
})

test('time-based retention withdraws old results and deletes old webhook logs', async () => {
  const { cid } = await customerWithData()
  const a = (await call('A', 'POST', `/customers/${cid}/assessments`, {})).json().data
  const hook = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/r', eventTypes: ['data.refreshed'] })).json().data
  await customerWithData()                                         // emits data.refreshed to the hook
  await drain()
  await platformPool().query(`UPDATE b2b.assessments SET completed_at = NOW() - interval '400 days' WHERE id = $1`, [a.id])
  await platformPool().query(`UPDATE b2b.webhook_events SET created_at = NOW() - interval '100 days' WHERE org_id = $1`, [A.orgId])
  const r = await withTenant(A.ctx(), c => applyRetention(c, A.ctx()))
  assert.equal(r.resultsWithdrawn, 1)
  assert.ok(r.webhookEventsDeleted >= 1)
  assert.equal((await call('A', 'GET', `/assessments/${a.id}`)).json().data.status, 'withdrawn')
  assert.equal((await call('A', 'GET', `/webhook-deliveries?endpointId=${hook.id}`)).json().data.length, 0)
})

// ---- erasure -------------------------------------------------------------------------------------

test('erasure: everything goes, it is verified, and the certificate is anchored in the audit chain', async () => {
  const ref = `CRM-ERASE-${randomBytes(3).toString('hex')}`
  const { cid } = await customerWithData('A', ref)
  const a = (await call('A', 'POST', `/customers/${cid}/assessments`, {})).json().data
  await drain()
  await call('A', 'POST', `/assessments/${a.id}/feedback`, { kind: 'dispute', reasonCode: 'other', comment: 'Income looks understated.' })
  await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/e', eventTypes: ['data.refreshed', 'consent.revoked'] })

  assert.equal((await call('B', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })).json().error.code, 'CUSTOMER_NOT_FOUND')
  const res = await call('A', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(res.statusCode, 200, res.body)
  const cert = res.json().data
  assert.equal(cert.verification.passed, true)
  assert.ok(cert.verification.checks.every((c: any) => c.remaining === 0))
  assert.deepEqual([cert.actions.holdingsDeleted, cert.actions.transactionsDeleted, cert.actions.consentsRevoked, cert.actions.assessmentResultsDeleted, cert.actions.feedbackCommentsDeleted], [2, 2, 1, 1, 1])
  assert.ok(cert.actions.webhookEventsDeleted >= 1)

  // Independently: nothing about the customer remains
  const residue = await withTenant(A.ctx(), async c => (await c.query(`
    SELECT (SELECT count(*) FROM b2b.customer_accounts WHERE customer_id = $1)::int AS accounts,
           (SELECT count(*) FROM b2b.customer_transactions WHERE customer_id = $1)::int AS txns,
           (SELECT count(*) FROM b2b.ingest_batches WHERE customer_id = $1)::int AS batches,
           (SELECT count(*) FROM b2b.assessments WHERE customer_id = $1 AND result_enc IS NOT NULL)::int AS results,
           (SELECT count(*) FROM b2b.webhook_events WHERE payload->>'customerId' = $1::text)::int AS events,
           (SELECT external_ref_hash FROM b2b.end_customers WHERE id = $1) AS ref`, [cid])).rows[0])
  assert.deepEqual(residue, { accounts: 0, txns: 0, batches: 0, results: 0, events: 0, ref: null })
  assert.equal((await call('A', 'GET', `/customers/${cid}`)).json().error.code, 'CUSTOMER_NOT_FOUND')
  const again = await call('A', 'POST', `/customers/${cid}/erasure`, { reason: 'data_principal_request' })
  assert.equal(again.statusCode, 409)
  assert.equal(again.json().error.details.certificateId, cert.certificateId)
  // The institution's reference is free again and points to nobody
  const fresh = (await call('A', 'POST', '/customers', { externalRef: ref })).json().data
  assert.equal(fresh.created, true)
  assert.notEqual(fresh.id, cid)

  // The certificate's hash is recomputable and recorded in the hash-chained audit log
  const { sha256, auditEvent, ...body } = (await call('A', 'GET', `/erasure-certificates/${cert.certificateId}`)).json().data
  assert.equal(createHash('sha256').update(canonicalJson(body)).digest('hex'), sha256)
  const ev = (await withTenant(A.ctx(), c => c.query(`SELECT action, metadata, hash FROM b2b.audit_events WHERE org_id = $1 AND seq = $2`, [A.orgId, auditEvent.seq]))).rows[0]
  assert.deepEqual([ev.action, ev.metadata.certificateSha256, ev.hash], ['customer.erased', sha256, auditEvent.hash])
  const pdf = await call('A', 'GET', `/erasure-certificates/${cert.certificateId}?format=pdf`)
  assert.equal(pdf.headers['content-type'], 'application/pdf')
  assert.ok(pdf.rawPayload.toString('latin1').includes(cert.certificateId))
  assert.equal((await call('B', 'GET', `/erasure-certificates/${cert.certificateId}`)).json().error.code, 'CERTIFICATE_NOT_FOUND')
})

// ---- auditor export ------------------------------------------------------------------------------

test('auditors list and export the audit log; the export verifies the chain and detects tampering', async () => {
  assert.equal((await call('noAudit', 'GET', '/audit-events')).json().error.code, 'INSUFFICIENT_SCOPE')
  const page1 = (await call('A', 'GET', '/audit-events?limit=5')).json()
  assert.equal(page1.data.length, 5)
  assert.equal(page1.data[0].seq, 1)
  const page2 = (await call('A', 'GET', `/audit-events?limit=5&cursor=${page1.pagination.nextCursor}`)).json()
  assert.equal(page2.data[0].seq, 6)
  const erased = (await call('A', 'GET', '/audit-events?action=customer.erased')).json().data
  assert.equal(erased.length, 1)

  const exp = await call('A', 'GET', '/audit-events/export')
  assert.match(String(exp.headers['content-type']), /^application\/x-ndjson/)
  const lines = exp.body.trim().split('\n').map(l => JSON.parse(l))
  const summary = lines[lines.length - 1]
  assert.equal(summary.type, 'summary')
  assert.equal(summary.chainVerified, true)
  assert.equal(summary.events, lines.length - 1)
  assert.equal(summary.chainHead.seq, summary.lastSeq)
  // B sees only its own chain
  const bLines = (await call('B', 'GET', '/audit-events/export')).body.trim().split('\n').map(l => JSON.parse(l))
  assert.ok(bLines.filter(l => l.type === 'event').every(l => !l.resourceId || !lines.some(x => x.type === 'event' && x.hash === l.hash)))

  // Tamper with one event as the database owner (bypassing the immutability trigger): detected
  const client = await platformPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.org_id', $1, true)`, [A.orgId])
    await client.query(`ALTER TABLE b2b.audit_events DISABLE TRIGGER USER`)
    await client.query(`UPDATE b2b.audit_events SET metadata = '{"tampered": true}'::jsonb WHERE org_id = $1 AND seq = 3`, [A.orgId])
    await client.query(`ALTER TABLE b2b.audit_events ENABLE TRIGGER USER`)
    await client.query('COMMIT')
  } finally { client.release() }
  const bad = (await call('A', 'GET', '/audit-events/export')).body.trim().split('\n').map(l => JSON.parse(l)).pop()
  assert.deepEqual([bad.chainVerified, bad.brokenAtSeq, bad.reason], [false, 3, 'event content does not match its hash'])
})

// ---- keys ----------------------------------------------------------------------------------------

test('every encrypted column is registered for rotation', async () => {
  const cols = (await platformPool().query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'b2b' AND column_name LIKE '%\\_enc' ESCAPE '\\'`)).rows
  const registered = new Set(ENCRYPTED_COLUMNS.map(c => `${c.table}.${c.column}`))
  assert.deepEqual(cols.map(c => `${c.table_name}.${c.column_name}`).filter(c => !registered.has(c)), [])
})

test('envelope key provider: unwraps data keys through a KMS interface; no KMS is wired in yet', async () => {
  const kek = randomBytes(32)
  const dek = randomBytes(32)
  const wrapped = Buffer.from(dek.map((b, i) => b ^ kek[i]))           // stand-in for a KMS wrap
  const ring = parseWrappedKeyring(`k9:${wrapped.toString('base64')}`)
  const unwrapper = { name: 'fake', unwrap: async (_kid: string, w: Buffer) => Buffer.from(w.map((b, i) => b ^ kek[i])) }
  const keys = new Map([['k9', await unwrapper.unwrap('k9', ring.get('k9')!)]])
  const p = envelopeKeyProvider(keys, 'k9')
  assert.deepEqual(p.getKey('k9'), dek)
  assert.throws(() => envelopeKeyProvider(keys, 'k1'), /not in the unwrapped keyring/)
  assert.throws(() => parseWrappedKeyring('bad'), /B2B_DATA_KEYS_WRAPPED/)
  assert.throws(() => createUnwrapper('azure-key-vault'), /No KMS unwrapper/)
})

test('key rotation: a new active key, re-encryption moves every ciphertext, health check follows', async () => {
  // Some ciphertexts on the current key (k1): a webhook secret and an assessment result
  const { cid } = await customerWithData()
  await call('A', 'POST', `/customers/${cid}/assessments`, {})
  await drain()
  const original = { ...process.env }
  const k2 = randomBytes(32).toString('hex')
  try {
    process.env.B2B_DATA_KEYS = `${original.B2B_DATA_KEYS},k2:${k2}`
    process.env.B2B_DATA_ACTIVE_KEY = 'k2'
    resetB2BConfigForTests()
    await initKeyProvider()
    assert.equal((await encryptionKeysCheck().run()).status, 'warn', 'old ciphertexts remain on k1')
    // Only this file's orgs: other data in the database must never move to a throwaway key
    const mine = { orgIds: [A.orgId, B.orgId] }
    const dry = await reencryptAll({ operator: 'test-suite', dryRun: true, ...mine })
    assert.ok(Object.values(dry.reencrypted).reduce((a, b) => a + b, 0) > 0)
    const r = await reencryptAll({ operator: 'test-suite', ...mine })
    assert.equal(r.target, 'k2')
    for (const perKey of Object.values(r.remaining)) assert.deepEqual(Object.keys(perKey).filter(k => k !== 'k2'), [], JSON.stringify(r.remaining))
    for (const perKey of Object.values(await keyUsage(mine))) assert.deepEqual(Object.keys(perKey).filter(k => k !== 'k2'), [])
    // Data still reads back through the API
    const list = (await call('A', 'GET', `/customers/${cid}/assessments`)).json().data
    assert.equal((await call('A', 'GET', `/assessments/${list[0].id}`)).json().data.status, 'completed')
    assert.ok((await call('A', 'GET', `/assessments/${list[0].id}`)).json().data.result)
    const runs = (await platformPool().query(`SELECT dry_run, target_key_id FROM b2b.key_rotation_runs WHERE operator = 'test-suite' ORDER BY started_at DESC LIMIT 2`)).rows
    assert.deepEqual(runs.map(x => [x.dry_run, x.target_key_id]), [[false, 'k2'], [true, 'k2']])
    // A ciphertext on a key that is not in the keyring is a critical failure
    const token = encryptField('x', 'aad')
    assert.equal(decryptField(token, 'aad'), 'x')
    const hook = (await call('A', 'POST', '/webhooks', { url: 'https://hooks.example/k', eventTypes: ['key.expiring'] })).json().data
    await platformPool().query(`UPDATE b2b.webhook_endpoints SET previous_secret_enc = 'v1.zz.a.b.c' WHERE id = $1`, [hook.id])
    assert.equal((await encryptionKeysCheck().run()).status, 'fail')
    await platformPool().query(`UPDATE b2b.webhook_endpoints SET previous_secret_enc = NULL WHERE id = $1`, [hook.id])
  } finally {
    // The rotation log is platform-level (not removed with the test orgs)
    await platformPool().query(`DELETE FROM b2b.key_rotation_runs WHERE operator = 'test-suite'`)
    process.env.B2B_DATA_KEYS = original.B2B_DATA_KEYS
    process.env.B2B_DATA_ACTIVE_KEY = original.B2B_DATA_ACTIVE_KEY
    // Keep k2 in the ring (data is on it now) until the orgs are cleaned up at the end of the file
    process.env.B2B_DATA_KEYS = `${original.B2B_DATA_KEYS},k2:${k2}`
    resetB2BConfigForTests()
    await initKeyProvider()
  }
})

// ---- secret scanner ------------------------------------------------------------------------------

test('the secret scanner finds planted secrets, allows clean files, and never prints the secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-'))
  const leaky = join(dir, 'leak.ts')
  const secret = `am_live_${'A'.repeat(12)}_${'b'.repeat(40)}`
  writeFileSync(leaky, `const key = "${secret}"\nconst pem = "-----BEGIN PRIVATE KEY-----"\n`)   // secret-scan: allow (planted fixture)
  const clean = join(dir, 'clean.ts')
  writeFileSync(clean, `const n = 1\nconst url = process.env.DATABASE_URL\n`)
  const run = (f: string) => {
    try { return { code: 0, out: execFileSync('node', ['scripts/secret-scan.mjs', f], { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' }) } } catch (e: any) { return { code: e.status as number, out: `${e.stdout}${e.stderr}` } }
  }
  const bad = run(leaky)
  assert.equal(bad.code, 1)
  assert.match(bad.out, /assetmap-api-key/)
  assert.match(bad.out, /private-key/)
  assert.ok(!bad.out.includes(secret), 'the secret itself is not printed')
  assert.equal(run(clean).code, 0)
})
