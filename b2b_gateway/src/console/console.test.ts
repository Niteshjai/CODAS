// Phase 10a: admin console API. Sign-in (invitation, password + authenticator), sessions, CSRF,
// step-up, the role matrix, organisation isolation, team management and white-label settings.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { testApp } from '../testing/harness.js'
import { createTestOrg, requireEnforcedRls, type TestOrg } from '../testing/tenants.js'
import { withPlatformTenant, withTenant, tenantContext } from '../tenancy/context.js'
import { inviteMember, listMembers, type OrgRole } from '../tenancy/organizations.js'
import { createApiKey } from '../auth/apiKeys.js'
import { redis } from '../db/redis.js'
import { platformPool } from '../db/tenantPool.js'
import { issueInvite } from './accounts.js'
import { base32Decode, base32Encode, hotp, totpAt, verifyTotp } from './totp.js'
import { assertPasswordPolicy, hashPassword, verifyPassword } from './passwords.js'
import { contrastRatio, sniffImage, validatePrimaryColor, validateSenderName } from './branding.js'
import { fromHeader, MemoryMailer, setMailerForTests } from './mailer.js'
import { SESSION_COOKIE } from './sessions.js'

const app: FastifyInstance = await testApp()
const mail = new MemoryMailer()
setMailerForTests(mail)
after(() => setMailerForTests(null))

const PASSWORD = 'correct horse battery staple'
const now = () => Date.now() / 1000

interface Member { orgId: string; memberId: string; email: string; role: OrgRole; secret: string; cookie: string; csrf: string }

let A: TestOrg, B: TestOrg
const m: Record<string, Member> = {}

/** Clears the sign-in throttles for the test client's address (repeated local runs share Redis). */
async function clearThrottles() {
  const keys = await redis.keys('b2b:console:login:*')
  if (keys.length) await redis.del(...keys)
}

/** A code the member has not used yet (tests sign in and step up faster than 30-second steps). */
async function freshCode(mem: Pick<Member, 'orgId' | 'memberId' | 'secret'>): Promise<string> {
  await withPlatformTenant(tenantContext(mem.orgId, 'sandbox'), c => c.query(`UPDATE b2b.org_members SET totp_last_step = NULL WHERE id = $1`, [mem.memberId]))
  return totpAt(mem.secret, now())
}

function cookieFrom(r: LightMyRequestResponse): string {
  const c = r.cookies.find(x => x.name === SESSION_COOKIE)
  assert.ok(c, 'session cookie set')
  assert.equal(c.httpOnly, true)
  assert.equal(c.sameSite, 'Strict')
  return c.value
}

type Opts = { as?: Member; body?: unknown; env?: 'sandbox' | 'production'; csrf?: string | null; consoleHeader?: boolean; raw?: Buffer; contentType?: string }
function call(method: string, url: string, o: Opts = {}) {
  const headers: Record<string, string> = {}
  if (o.consoleHeader !== false) headers['x-console-request'] = '1'
  if (o.as) headers.cookie = `${SESSION_COOKIE}=${o.as.cookie}`
  if (o.as && o.csrf !== null) headers['x-csrf-token'] = o.csrf ?? o.as.csrf
  if (o.env) headers['x-console-environment'] = o.env
  let payload: string | Buffer | undefined
  if (o.raw) { payload = o.raw; headers['content-type'] = o.contentType ?? 'image/png' }
  else if (o.body !== undefined) { payload = JSON.stringify(o.body); headers['content-type'] = 'application/json' }
  return app.inject({ method: method as 'GET', url: `/console${url}`, headers, payload })
}

/** Invite (or re-invite) and enrol through the HTTP flow. */
async function enrol(orgId: string, memberId: string, email: string, role: OrgRole): Promise<Member> {
  const inv = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => issueInvite(c, orgId, memberId, null, { actorType: 'platform_operator', actorId: 'test-suite' }))
  const token = inv.url.split('#')[1]
  const setupRes = await call('POST', '/invites/totp-setup', { body: { token } })
  assert.equal(setupRes.statusCode, 200, setupRes.body)
  const setup = setupRes.json().data
  const r =await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(setup.secret, now()) } })
  assert.equal(r.statusCode, 200, r.body)
  return { orgId, memberId, email, role, secret: setup.secret, cookie: cookieFrom(r), csrf: r.json().data.csrfToken }
}

async function addMember(org: TestOrg, role: OrgRole): Promise<Member> {
  const email = `${role}-${randomBytes(4).toString('hex')}@example.test`
  const id = await inviteMember(org.orgId, { email, role }, { type: 'system', id: 'test-suite' })
  return enrol(org.orgId, id, email, role)
}

async function stepUp(mem: Member) {
  const r = await call('POST', '/session/step-up', { as: mem, body: { code: await freshCode(mem) } })
  assert.equal(r.statusCode, 200, r.body)
}

before(async () => {
  await requireEnforcedRls()
  await clearThrottles()
  A = await createTestOrg('ConsoleA', { status: 'active', production: true })
  B = await createTestOrg('ConsoleB', { status: 'active', production: true })
  const ownerA = (await listMembers(A.orgId)).find(x => x.role === 'owner')!
  m.owner = await enrol(A.orgId, ownerA.id, ownerA.email, 'owner')
  for (const role of ['admin', 'developer', 'analyst', 'auditor'] as const) m[role] = await addMember(A, role)
  const ownerB = (await listMembers(B.orgId)).find(x => x.role === 'owner')!
  m.ownerB = await enrol(B.orgId, ownerB.id, ownerB.email, 'owner')
})

// ── Primitives ────────────────────────────────────────────────────────────────────────────────

test('TOTP matches the RFC 6238 SHA-1 test vectors; codes are single-use and drift is one step', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'))
  assert.equal(base32Decode(secret).toString(), '12345678901234567890')
  assert.equal(totpAt(secret, 59, 8), '94287082')
  assert.equal(totpAt(secret, 1111111109, 8), '07081804')
  assert.equal(totpAt(secret, 2000000000, 8), '69279037')
  assert.equal(hotp(Buffer.from('12345678901234567890'), 0), '755224')        // RFC 4226 appendix D
  const code = totpAt(secret, 1_000_000)
  const step = verifyTotp(secret, code, null, 1_000_000)
  assert.ok(step !== null)
  assert.equal(verifyTotp(secret, code, step, 1_000_000), null, 'same step again is refused')
  assert.ok(verifyTotp(secret, totpAt(secret, 1_000_000 - 30), null, 1_000_000) !== null, 'one step behind is accepted')
  assert.equal(verifyTotp(secret, totpAt(secret, 1_000_000 - 90), null, 1_000_000), null, 'three steps behind is not')
  assert.equal(verifyTotp(secret, '12345a', null), null)
})

test('passwords: scrypt hashes verify, the policy refuses short, repetitive and email-like passwords', async () => {
  const h = await hashPassword('a long enough passphrase')
  assert.match(h, /^scrypt\$32768\$8\$1\$/)
  assert.equal(await verifyPassword('a long enough passphrase', h), true)
  assert.equal(await verifyPassword('a long enough passphrasE', h), false)
  assert.throws(() => assertPasswordPolicy('short', 'x@example.test'), /12/)
  assert.throws(() => assertPasswordPolicy('aaaaaaaaaaaaaaaa', 'x@example.test'), /repetitive/)
  assert.throws(() => assertPasswordPolicy('ravi.kumar-2026-secure', 'ravi.kumar@example.test'), /email/)
  assertPasswordPolicy('correct horse battery staple', 'x@example.test')
})

test('branding validation: contrast in both themes, sender names, image signatures, safe From header', () => {
  assert.ok(contrastRatio('#000000', '#ffffff') > 20)
  assert.equal(validatePrimaryColor('#2563EB'), '#2563eb')
  assert.throws(() => validatePrimaryColor('#ffff00'), (e: { code?: string }) => e.code === 'LOW_CONTRAST')    // invisible on white
  assert.throws(() => validatePrimaryColor('#000080'), (e: { code?: string }) => e.code === 'LOW_CONTRAST')    // invisible on dark
  assert.throws(() => validatePrimaryColor('blue'))
  assert.equal(validateSenderName('  Acme   Finance Ltd. '), 'Acme Finance Ltd.')
  for (const bad of ['A', 'Acme <evil@x.com>', 'Acme\r\nBcc: x', 'x'.repeat(51), '"Quoted"']) assert.throws(() => validateSenderName(bad), bad)
  assert.equal(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png')
  assert.equal(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null)
  assert.equal(fromHeader('Acme" <x@evil.test>\r\nBcc: y', 'no-reply@assetmap.test'), '"Acme x@evil.testBcc: y via AssetMap" <no-reply@assetmap.test>')
})

// ── Enrolment and sign-in ─────────────────────────────────────────────────────────────────────

test('an invitation enrols once: masked email, authenticator setup first, wrong code refused, link single-use', async () => {
  const email = `newbie-${randomBytes(3).toString('hex')}@example.test`
  const id = await inviteMember(A.orgId, { email, role: 'analyst' }, { type: 'system', id: 'test-suite' })
  const inv = await withPlatformTenant(A.ctx(), c => issueInvite(c, A.orgId, id, null, { actorType: 'platform_operator', actorId: 'test-suite' }))
  assert.match(inv.url, /\/console\/accept-invite#ami_/, 'token travels in the URL fragment')
  const token = inv.url.split('#')[1]

  const info = (await call('POST', '/invites/inspect', { body: { token } })).json().data
  assert.equal(info.role, 'analyst')
  assert.match(info.email, /^n\*+@example\.test$/)
  assert.equal(info.resetsExistingSignIn, false)

  let r = await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: '123456' } })
  assert.equal(r.json().error.code, 'TOTP_SETUP_REQUIRED')
  const { secret, otpauthUri } = (await call('POST', '/invites/totp-setup', { body: { token } })).json().data
  assert.match(otpauthUri, /^otpauth:\/\/totp\/AssetMap%3A.*secret=/)
  r = await call('POST', '/invites/accept', { body: { token, password: 'short', code: totpAt(secret, now()) } })
  assert.equal(r.json().error.code, 'WEAK_PASSWORD')
  r = await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: '000000' } })
  assert.equal(r.json().error.code, 'INVALID_CODE')
  r = await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(secret, now()) } })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().data.recoveryCodes.length, 10)
  assert.equal(r.json().data.member.role, 'analyst')
  assert.equal((await listMembers(A.orgId)).find(x => x.id === id)!.status, 'active')

  r = await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(secret, now()) } })
  assert.equal(r.statusCode, 410)
  assert.equal((await call('POST', '/invites/inspect', { body: { token: 'ami_' + 'x'.repeat(43) } })).statusCode, 410)
})

test('sign-in needs password AND code; a code works once; recovery codes work once; errors never say which part failed', async () => {
  await clearThrottles()
  const mem = m.developer
  let r = await call('POST', '/login', { body: { email: mem.email, password: PASSWORD, code: await freshCode(mem) } })
  assert.equal(r.statusCode, 200, r.body)
  assert.ok(r.json().data.csrfToken)
  const used = totpAt(mem.secret, now())
  r = await call('POST', '/login', { body: { email: mem.email.toUpperCase(), password: PASSWORD, code: used } })
  assert.equal(r.statusCode, 401, 'replayed code')
  r = await call('POST', '/login', { body: { email: mem.email, password: 'wrong password here!', code: await freshCode(mem) } })
  assert.equal(r.json().error.code, 'INVALID_CREDENTIALS')
  r = await call('POST', '/login', { body: { email: 'nobody@example.test', password: PASSWORD, code: '123456' } })
  assert.equal(r.json().error.code, 'INVALID_CREDENTIALS')

  // Recovery codes: regenerate (needs step-up), then one works exactly once
  const nr = await call('POST', '/account/recovery-codes', { as: mem })
  assert.equal(nr.json().error.code, 'STEP_UP_REQUIRED')
  await stepUp(mem)
  const codes = (await call('POST', '/account/recovery-codes', { as: mem })).json().data.recoveryCodes as string[]
  r = await call('POST', '/login', { body: { email: mem.email, password: PASSWORD, code: codes[0].toUpperCase() } })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().data.recoveryCodesLeft, 9)
  r = await call('POST', '/login', { body: { email: mem.email, password: PASSWORD, code: codes[0] } })
  assert.equal(r.statusCode, 401)
  await clearThrottles()
})

test('five failures lock the member for 15 minutes, even with the right password and code', async () => {
  await clearThrottles()
  const mem = await addMember(A, 'analyst')
  for (let i = 0; i < 5; i++) await call('POST', '/login', { body: { email: mem.email, password: 'not the password!!', code: '000000' } })
  const r = await call('POST', '/login', { body: { email: mem.email, password: PASSWORD, code: await freshCode(mem) } })
  assert.equal(r.statusCode, 401)
  const events = (await withTenant(A.ctx(), c => c.query(`SELECT action FROM b2b.audit_events WHERE resource_id = $1 AND action = 'member.locked'`, [mem.memberId]))).rows
  assert.equal(events.length, 1)
  await clearThrottles()
})

test('the sign-in throttle answers 429 after too many attempts for one email', async () => {
  await clearThrottles()
  const email = `ghost-${randomBytes(3).toString('hex')}@example.test`
  let last = 0
  for (let i = 0; i < 11; i++) last = (await call('POST', '/login', { body: { email, password: PASSWORD, code: '123456' } })).statusCode
  assert.equal(last, 429)
  await clearThrottles()
})

// ── Sessions, CSRF, step-up ───────────────────────────────────────────────────────────────────

test('sessions: no cookie 401; state changes need X-Console-Request and the CSRF token; idle sessions end; sign-out ends it', async () => {
  assert.equal((await call('GET', '/session')).statusCode, 401)
  const mem = await addMember(A, 'auditor')
  const s = (await call('GET', '/session', { as: mem })).json().data
  assert.equal(s.member.email, mem.email)
  assert.deepEqual(s.organization.environments, { sandbox: true, production: true })
  assert.equal(s.csrfToken, mem.csrf)

  assert.equal((await call('POST', '/session/step-up', { as: mem, body: { code: '000000' }, consoleHeader: false })).json().error.code, 'CSRF_FAILED')
  assert.equal((await call('POST', '/session/step-up', { as: mem, body: { code: '000000' }, csrf: null })).json().error.code, 'CSRF_FAILED')
  assert.equal((await call('POST', '/session/step-up', { as: mem, body: { code: '000000' }, csrf: m.owner.csrf })).json().error.code, 'CSRF_FAILED', 'another session\'s token')
  assert.equal((await call('POST', '/session/step-up', { as: mem, body: { code: '000000' } })).json().error.code, 'INVALID_CODE')

  await withPlatformTenant(A.ctx(), c => c.query(`UPDATE b2b.console_sessions SET last_seen_at = NOW() - interval '31 minutes' WHERE member_id = $1`, [mem.memberId]))
  assert.equal((await call('GET', '/session', { as: mem })).statusCode, 401, 'idle for 31 minutes')

  await clearThrottles()
  const r = await call('POST', '/login', { body: { email: mem.email, password: PASSWORD, code: await freshCode(mem) } })
  const again = { ...mem, cookie: cookieFrom(r), csrf: r.json().data.csrfToken }
  assert.equal((await call('POST', '/logout', { as: again })).statusCode, 200)
  assert.equal((await call('GET', '/session', { as: again })).statusCode, 401)
})

test('step-up: production keys and webhook secrets need a fresh authenticator code; sandbox keys do not', async () => {
  const dev = await addMember(A, 'developer')     // a session that has not stepped up yet
  let r = await call('POST', '/keys', { as: dev, env: 'sandbox', body: { name: 'console sandbox', scopes: ['assets:read'] } })
  assert.equal(r.statusCode, 201, r.body)
  assert.match(r.json().data.apiKey, /^am_test_/)
  r = await call('POST', '/keys', { as: dev, env: 'production', body: { name: 'console prod', scopes: ['assets:read'] } })
  assert.equal(r.json().error.code, 'STEP_UP_REQUIRED')
  await stepUp(dev)
  r = await call('POST', '/keys', { as: dev, env: 'production', body: { name: 'console prod', scopes: ['assets:read'] } })
  assert.equal(r.statusCode, 201, r.body)
  assert.match(r.json().data.apiKey, /^am_live_/)
  const ev = (await withTenant(A.ctx('production'), c => c.query(`SELECT actor_type, actor_id FROM b2b.audit_events WHERE action = 'key.created' AND resource_id = $1`, [r.json().data.id]))).rows[0]
  assert.deepEqual(ev, { actor_type: 'member', actor_id: dev.memberId })
  const list = (await call('GET', '/keys', { as: dev, env: 'production' })).json().data.keys
  assert.ok(list.some((k: { name: string; prefix: string }) => k.name === 'console prod' && k.prefix.startsWith('am_live_')))
  assert.ok(!JSON.stringify(list).includes(r.json().data.apiKey), 'the key itself is never listed')

  // Webhook secret rotation needs step-up in any environment
  await withPlatformTenant(A.ctx(), c => c.query(`UPDATE b2b.console_sessions SET step_up_at = NULL WHERE member_id = $1`, [dev.memberId]))
  const ep = await withTenant(A.ctx(), c => c.query(`
    INSERT INTO b2b.webhook_endpoints (org_id, environment, url, event_types, secret_enc) VALUES ($1, 'sandbox', 'https://hooks.example.test/x', '{consent.revoked}', 'x') RETURNING id`, [A.orgId]))
  r = await call('POST', `/webhooks/${ep.rows[0].id}/rotate-secret`, { as: dev, env: 'sandbox', body: {} })
  assert.equal(r.json().error.code, 'STEP_UP_REQUIRED')
})

test('environment header: production is refused for an org without production; unknown values are 400', async () => {
  const P = await createTestOrg('ConsoleNoProd')
  const owner = (await listMembers(P.orgId)).find(x => x.role === 'owner')!
  const mem = await enrol(P.orgId, owner.id, owner.email, 'owner')
  assert.equal((await call('GET', '/keys', { as: mem, env: 'production' })).statusCode, 403)
  assert.equal((await call('GET', '/keys', { as: mem, env: 'sandbox' })).statusCode, 200)
  assert.equal((await call('GET', '/keys', { as: mem, env: 'staging' as 'sandbox' })).statusCode, 400)
  assert.equal((await call('GET', '/session', { as: mem })).json().data.organization.environments.production, false)
})

// ── Roles ─────────────────────────────────────────────────────────────────────────────────────

test('role matrix: each page is available exactly to the roles whose permissions cover it', async () => {
  const matrix: [string, string, Record<string, boolean>][] = [
    ['GET', '/keys', { owner: true, admin: true, developer: true, analyst: false, auditor: false }],
    ['GET', '/webhooks', { owner: true, admin: true, developer: true, analyst: false, auditor: false }],
    ['GET', '/webhook-deliveries', { owner: true, admin: true, developer: true, analyst: false, auditor: false }],
    ['GET', '/consents', { owner: true, admin: true, developer: false, analyst: true, auditor: true }],
    ['GET', '/customers', { owner: true, admin: true, developer: true, analyst: true, auditor: false }],
    ['GET', '/assessments', { owner: true, admin: true, developer: true, analyst: true, auditor: false }],
    ['GET', '/billing/plan', { owner: true, admin: true, developer: false, analyst: false, auditor: true }],
    ['GET', '/billing/statement?format=csv', { owner: true, admin: true, developer: false, analyst: false, auditor: true }],
    ['GET', '/audit-events', { owner: true, admin: true, developer: false, analyst: false, auditor: true }],
    ['GET', '/audit-events/verify', { owner: true, admin: true, developer: false, analyst: false, auditor: true }],
    ['GET', '/team', { owner: true, admin: true, developer: true, analyst: true, auditor: true }],
    ['GET', '/overview', { owner: true, admin: true, developer: true, analyst: true, auditor: true }],
    ['GET', '/branding', { owner: true, admin: true, developer: true, analyst: true, auditor: true }],
    ['PUT', '/branding', { owner: true, admin: false, developer: false, analyst: false, auditor: false }],
    ['POST', '/consents/00000000-0000-4000-8000-000000000000/revoke', { owner: true, admin: true, developer: false, analyst: false, auditor: false }],
  ]
  for (const [method, url, allowed] of matrix) {
    for (const role of ['owner', 'admin', 'developer', 'analyst', 'auditor']) {
      const body = method === 'PUT' ? { emailSenderName: 'Console Test' } : method === 'POST' ? { reason: 'institution_request' } : undefined
      const r = await call(method, url, { as: m[role], env: 'sandbox', body })
      if (allowed[role]) assert.notEqual(r.statusCode, 403, `${role} ${method} ${url}: ${r.body}`)
      else assert.equal(r.json().error?.code, 'FORBIDDEN_ROLE', `${role} ${method} ${url}`)
    }
  }
  const ov = (await call('GET', '/overview', { as: m.analyst, env: 'sandbox' })).json().data
  assert.equal(ov.keys, null)
  assert.equal(ov.usage, null)
  assert.ok(ov.customers && ov.consents && ov.assessments)
})

// ── Isolation ─────────────────────────────────────────────────────────────────────────────────

test('isolation: a member of A cannot see or touch B, whatever ids they send', async () => {
  const keyB = await createApiKey(B.ctx(), { name: 'b', scopes: ['assets:read'] }, { type: 'system', id: 'test-suite' })
  const ownerA = m.owner
  assert.equal((await call('POST', `/keys/${keyB.id}/revoke`, { as: ownerA, env: 'sandbox', body: {} })).statusCode, 404)
  assert.ok(!(await call('GET', '/keys', { as: ownerA, env: 'sandbox' })).json().data.keys.some((k: { id: string }) => k.id === keyB.id))
  await stepUp(ownerA)
  assert.equal((await call('PATCH', `/team/${m.ownerB.memberId}`, { as: ownerA, body: { role: 'analyst' } })).statusCode, 404)
  assert.equal((await call('POST', `/team/${m.ownerB.memberId}/invite`, { as: ownerA })).statusCode, 404)
  const team = (await call('GET', '/team', { as: ownerA })).json().data.members as { id: string }[]
  assert.ok(!team.some(t => t.id === m.ownerB.memberId))
  assert.ok(!JSON.stringify((await call('GET', '/audit-events', { as: ownerA })).json()).includes(B.orgId))

  // B's customer and consent through A's session
  const keyBFull = await createApiKey(B.ctx(), { name: 'b2', scopes: ['consent:write'] }, { type: 'system', id: 'test-suite' })
  const cid = (await app.inject({ method: 'POST', url: '/v1/customers', headers: { authorization: `Bearer ${keyBFull.apiKey}`, 'content-type': 'application/json' }, payload: '{}' })).json().data.id
  assert.equal((await call('GET', `/customers/${cid}`, { as: ownerA, env: 'sandbox' })).statusCode, 404)
  assert.equal((await call('GET', `/customers/${cid}`, { as: m.ownerB, env: 'sandbox' })).statusCode, 200)
  assert.equal((await call('GET', `/consents?customerId=${cid}`, { as: ownerA, env: 'sandbox' })).json().data.length, 0)
  assert.equal((await call('GET', `/assessments/${cid}`, { as: ownerA, env: 'sandbox' })).statusCode, 404)
  // A's session cookie with B's environment header still resolves to A
  assert.equal((await call('GET', '/session', { as: ownerA })).json().data.organization.id, A.orgId)
})

// ── Team ──────────────────────────────────────────────────────────────────────────────────────

test('team: invitations need step-up and email the link under the org sender name; admins cannot manage owners or themselves', async () => {
  const admin = m.admin
  let r = await call('POST', '/team', { as: admin, body: { email: `x-${randomBytes(3).toString('hex')}@example.test`, role: 'analyst' } })
  assert.equal(r.json().error.code, 'STEP_UP_REQUIRED')
  await stepUp(admin)

  await stepUp(m.owner)
  assert.equal((await call('PUT', '/branding', { as: m.owner, body: { emailSenderName: 'Acme Finance' } })).statusCode, 200)
  const email = `x-${randomBytes(3).toString('hex')}@example.test`
  mail.outbox.length = 0
  r = await call('POST', '/team', { as: admin, body: { email, role: 'analyst' } })
  assert.equal(r.statusCode, 201, r.body)
  assert.equal(r.json().data.emailed, true)
  assert.equal(mail.outbox.length, 1)
  assert.equal(mail.outbox[0].to, email)
  assert.match(mail.outbox[0].from, /^"Acme Finance via AssetMap" </)
  assert.ok(mail.outbox[0].text.includes(r.json().data.inviteUrl))

  assert.equal((await call('POST', '/team', { as: admin, body: { email: `o-${randomBytes(3).toString('hex')}@example.test`, role: 'owner' } })).json().error.code, 'FORBIDDEN_ROLE')
  assert.equal((await call('PATCH', `/team/${m.owner.memberId}`, { as: admin, body: { role: 'admin' } })).json().error.code, 'FORBIDDEN_ROLE')
  assert.equal((await call('PATCH', `/team/${admin.memberId}`, { as: admin, body: { role: 'owner' } })).json().error.code, 'SELF_CHANGE')
  assert.equal((await call('PATCH', `/team/${r.json().data.memberId}`, { as: admin, body: { status: 'active' } })).json().error.code, 'NOT_ENROLLED')
})

test('disabling a member signs them out everywhere; a reset invitation replaces their credentials', async () => {
  const target = await addMember(A, 'developer')
  assert.equal((await call('GET', '/session', { as: target })).statusCode, 200)
  await stepUp(m.owner)
  assert.equal((await call('PATCH', `/team/${target.memberId}`, { as: m.owner, body: { status: 'disabled' } })).statusCode, 200)
  assert.equal((await call('GET', '/session', { as: target })).statusCode, 401)
  assert.equal((await call('POST', `/team/${target.memberId}/invite`, { as: m.owner })).json().error.code, 'MEMBER_DISABLED')

  // Re-enable, then reset: the old authenticator stops working once the new one is enrolled
  assert.equal((await call('PATCH', `/team/${target.memberId}`, { as: m.owner, body: { status: 'active' } })).statusCode, 200)
  const reset = await call('POST', `/team/${target.memberId}/invite`, { as: m.owner })
  assert.equal(reset.statusCode, 200, reset.body)
  const token = reset.json().data.inviteUrl.split('#')[1]
  assert.equal((await call('POST', '/invites/inspect', { body: { token } })).json().data.resetsExistingSignIn, true)
  const { secret } = (await call('POST', '/invites/totp-setup', { body: { token } })).json().data
  assert.equal((await call('POST', '/invites/accept', { body: { token, password: PASSWORD, code: totpAt(secret, now()) } })).statusCode, 200)
  await clearThrottles()
  const old = await call('POST', '/login', { body: { email: target.email, password: PASSWORD, code: await freshCode(target) } })
  assert.equal(old.statusCode, 401, 'the old authenticator no longer works')
  await clearThrottles()
})

// ── White-label ───────────────────────────────────────────────────────────────────────────────

test('branding: colour contrast enforced; logo by signature only (no SVG), size-limited, served as a non-sniffable image', async () => {
  const owner = m.owner
  let r = await call('PUT', '/branding', { as: owner, body: { primaryColor: '#ffff00' } })
  assert.equal(r.json().error.code, 'LOW_CONTRAST')
  r = await call('PUT', '/branding', { as: owner, body: { primaryColor: '#2563eb' } })
  assert.equal(r.json().data.primaryColor, '#2563eb')
  assert.equal(r.json().data.primaryForeground, '#ffffff')

  r = await call('PUT', '/branding/logo', { as: owner, raw: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), contentType: 'image/svg+xml' })
  assert.equal(r.statusCode, 415)
  r = await call('PUT', '/branding/logo', { as: owner, raw: Buffer.from('<svg/>'), contentType: 'image/png' })
  assert.equal(r.statusCode, 415, 'declared type is ignored')
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(210 * 1024)])
  assert.equal((await call('PUT', '/branding/logo', { as: owner, raw: big })).statusCode, 413)
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
  r = await call('PUT', '/branding/logo', { as: owner, raw: png })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().data.logo.contentType, 'image/png')

  const logo = await call('GET', '/branding/logo', { as: m.analyst })
  assert.equal(logo.headers['content-type'], 'image/png')
  assert.equal(logo.headers['x-content-type-options'], 'nosniff')
  assert.match(String(logo.headers['content-security-policy']), /sandbox/)
  assert.deepEqual(logo.rawPayload, png)
  assert.equal((await call('GET', '/branding/logo', { as: m.ownerB })).statusCode, 404, 'B has no logo and cannot read A\'s')
  assert.equal((await call('DELETE', '/branding/logo', { as: owner })).json().data.logo, null)
})

test('audit: console actions are recorded with the member as actor; the log is listed newest first and verifies', async () => {
  const r = (await call('GET', '/audit-events?limit=50&actorType=member', { as: m.auditor })).json()
  const actions = r.data.map((e: { action: string }) => e.action)
  for (const a of ['member.invite_accepted', 'member.signed_in', 'member.step_up', 'branding.updated']) assert.ok(actions.includes(a), a)
  const seqs = r.data.map((e: { seq: number }) => e.seq)
  assert.deepEqual(seqs, [...seqs].sort((x, y) => y - x))
  const v = (await call('GET', '/audit-events/verify', { as: m.auditor })).json().data
  assert.equal(v.ok, true)
  const nd = await call('GET', '/audit-events/export', { as: m.auditor })
  assert.match(String(nd.headers['content-type']), /^application\/x-ndjson/)
  assert.equal(nd.headers['cache-control'], 'no-store')
  // No email address or other identifier ever enters the audit log
  assert.ok(!nd.body.includes('@example.test'))
})

test('CORS: only configured origins are reflected, with credentials; preflight from others is refused', async () => {
  const pre = await app.inject({ method: 'OPTIONS', url: '/console/login', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
  assert.equal(pre.statusCode, 403)
  assert.equal(pre.headers['access-control-allow-origin'], undefined)
  const r = await app.inject({ method: 'GET', url: '/console/session', headers: { origin: 'https://evil.example' } })
  assert.equal(r.headers['access-control-allow-origin'], undefined)
})

// The resolvers run as the table owner. On a non-superuser owner (as in production) a forced-RLS
// table shows them nothing, so they must read the unforced lookup indexes, which follow sign-in state.
test('lookup indexes: owner-readable registry tables the tenant role cannot touch, kept in step with sign-in state', async () => {
  const pool = platformPool()
  const INDEXES = ['console_login_index', 'console_session_index', 'member_invite_index']
  const tables = (await pool.query(`
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'b2b' AND c.relname = ANY($1)`, [INDEXES])).rows
  assert.equal(tables.length, 3)
  for (const t of tables) assert.deepEqual([t.relrowsecurity, t.relforcerowsecurity], [true, false], t.relname)
  const grants = await pool.query(`SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE grantee = 'b2b_app' AND table_schema = 'b2b' AND table_name = ANY($1)`, [INDEXES])
  assert.equal(grants.rows[0].n, 0, 'b2b_app has no rights on the lookup indexes')
  const fns = (await pool.query(`SELECT proname, prosrc FROM pg_proc WHERE pronamespace = 'b2b'::regnamespace AND proname = ANY($1)`,
    [['console_login_candidates', 'resolve_console_session', 'resolve_member_invite']])).rows
  assert.equal(fns.length, 3)
  for (const f of fns) assert.doesNotMatch(f.prosrc, /b2b\.(org_members|console_sessions|member_invites)\b/, `${f.proname} reads a forced table`)

  const mem = await addMember(A, 'analyst')
  const loginRows = async () => (await pool.query(`SELECT 1 FROM b2b.console_login_index WHERE member_id = $1`, [mem.memberId])).rowCount
  const sessionRows = async () => (await pool.query(`
    SELECT 1 FROM b2b.console_session_index i
     WHERE i.session_id = ANY($1::uuid[])`, [await withPlatformTenant(tenantContext(mem.orgId, 'sandbox'), async c =>
      (await c.query(`SELECT id FROM b2b.console_sessions WHERE member_id = $1`, [mem.memberId])).rows.map(r => r.id))])).rowCount
  assert.equal(await loginRows(), 1)
  assert.equal(await sessionRows(), 1)
  assert.equal((await call('POST', '/logout', { as: mem })).statusCode, 200)
  assert.equal(await sessionRows(), 0, 'a revoked session leaves the index')
  await withPlatformTenant(tenantContext(mem.orgId, 'sandbox'), c => c.query(`UPDATE b2b.org_members SET status = 'disabled' WHERE id = $1`, [mem.memberId]))
  assert.equal(await loginRows(), 0, 'a disabled member leaves the sign-in index')
})
