import { randomUUID } from 'node:crypto'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent, type ActorType } from '../audit/auditLog.js'
import { decryptField, encryptField, keyedHash } from '../crypto/fieldCrypto.js'
import { withTenant, tenantContext, tenantRows, type TenantContext } from './context.js'

// Organisations and their members, always under row-level security (b2b_app pool). Every change
// writes an audit event in the same transaction.

export const ORG_TYPES = ['nbfc', 'small_finance_bank', 'bank', 'wealth_advisory', 'law_firm', 'estate_planner', 'insurer', 'other'] as const
export type OrgType = typeof ORG_TYPES[number]
export const ROLES = ['owner', 'admin', 'developer', 'analyst', 'auditor'] as const
export type OrgRole = typeof ROLES[number]

export interface Actor { type: ActorType; id?: string | null; requestId?: string | null; sourceIp?: string | null }

const EMAIL = /^[^\s@<>()]{1,64}@[^\s@<>()]{1,255}\.[A-Za-z]{2,}$/
const normaliseEmail = (email: string) => email.trim().toLowerCase()
const emailAad = (orgId: string) => `org_members.email:${orgId}`

function orgLevel(orgId: string): TenantContext {
  // Org-level tables have no environment column; the context still needs a valid one
  return tenantContext(orgId, 'sandbox')
}

export async function createOrganization(
  input: { legalName: string; displayName?: string; orgType: OrgType; ownerEmail: string },
  actor: Actor,
  opts: { seedSandbox?: boolean; log?: { warn: (o: object, m: string) => void } } = {}
): Promise<{ orgId: string; ownerMemberId: string; sandboxSeeded: boolean }> {
  const legalName = input.legalName.trim().replace(/\s+/g, ' ')
  if (legalName.length < 2 || legalName.length > 200) throw new ApiError(400, 'VALIDATION_ERROR', 'Legal name must be 2–200 characters')
  if (!ORG_TYPES.includes(input.orgType)) throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown organisation type')
  const email = normaliseEmail(input.ownerEmail)
  if (!EMAIL.test(email)) throw new ApiError(400, 'VALIDATION_ERROR', 'Owner email is not valid')

  // The new org's id is set as the tenant before the insert, so sign-up itself runs under RLS
  const orgId = randomUUID()
  const created = await withTenant(orgLevel(orgId), async client => {
    await client.query(
      `INSERT INTO b2b.organizations (id, legal_name, display_name, org_type) VALUES ($1, $2, $3, $4)`,
      [orgId, legalName, input.displayName?.trim() || null, input.orgType]
    )
    const owner = await client.query(
      `INSERT INTO b2b.org_members (org_id, email_hash, email_enc, role, status) VALUES ($1, $2, $3, 'owner', 'invited') RETURNING id`,
      [orgId, keyedHash(email, 'member-email'), encryptField(email, emailAad(orgId))]
    )
    const ownerMemberId = owner.rows[0].id
    const base = { actorType: actor.type, actorId: actor.id ?? null, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null }
    await appendAuditEvent(client, orgId, { ...base, action: 'org.created', resourceType: 'organization', resourceId: orgId, metadata: { orgType: input.orgType } })
    await appendAuditEvent(client, orgId, { ...base, action: 'member.invited', resourceType: 'org_member', resourceId: ownerMemberId, metadata: { role: 'owner' } })
    return { orgId, ownerMemberId }
  })

  // Every new organisation gets a ready-to-use sandbox (synthetic personas). A failure here does
  // not undo the signup: `npm run org -- seed-sandbox <orgId>` or POST /v1/sandbox/reset retries.
  let sandboxSeeded = false
  if (opts.seedSandbox !== false) {
    try {
      const { seedSandbox } = await import('../sandbox/seed.js')
      await seedSandbox(orgId)
      sandboxSeeded = true
    } catch (err) {
      opts.log?.warn({ err: (err as Error).message }, 'sandbox seeding failed')
    }
  }
  return { ...created, sandboxSeeded }
}

export async function getOrganization(orgId: string) {
  const ctx = orgLevel(orgId)
  return withTenant(ctx, async client => {
    const org = (await tenantRows(client, { ...ctx }, `
      SELECT id AS org_id, legal_name, display_name, org_type, status, data_region, created_at
        FROM b2b.organizations WHERE id = $1`, [orgId]))[0]
    if (!org) return null
    const envs = await tenantRows(client, ctx, `SELECT org_id, environment AS env, is_enabled FROM b2b.org_environments WHERE org_id = $1 ORDER BY environment`, [orgId])
    return {
      id: org.org_id as string, legalName: org.legal_name as string, displayName: (org.display_name as string | null) ?? null,
      orgType: org.org_type as OrgType, status: org.status as string, dataRegion: org.data_region as string,
      environments: envs.map(e => ({ environment: e.env as string, enabled: e.is_enabled as boolean })),
      createdAt: org.created_at as Date,
    }
  })
}

export async function listMembers(orgId: string) {
  const ctx = orgLevel(orgId)
  return withTenant(ctx, async client => {
    const rows = await tenantRows(client, ctx,
      `SELECT m.id, m.org_id, m.email_enc, m.role, m.status, m.created_at, m.last_login_at,
              m.password_hash IS NOT NULL AS enrolled, (m.locked_until > NOW()) IS TRUE AS locked,
              (SELECT max(i.expires_at) FROM b2b.member_invites i
                WHERE i.member_id = m.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > NOW()) AS invite_expires_at
         FROM b2b.org_members m WHERE m.org_id = $1 ORDER BY m.created_at`, [orgId])
    return rows.map(r => ({
      id: r.id as string, email: decryptField(r.email_enc as string, emailAad(orgId)),
      role: r.role as OrgRole, status: r.status as string, createdAt: r.created_at as Date,
      lastLoginAt: (r.last_login_at as Date | null) ?? null, signInEnabled: r.enrolled as boolean, locked: r.locked as boolean,
      pendingInviteExpiresAt: (r.invite_expires_at as Date | null) ?? null,
    }))
  })
}

export async function inviteMember(orgId: string, input: { email: string; role: OrgRole }, actor: Actor): Promise<string> {
  if (!ROLES.includes(input.role)) throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown role')
  const email = normaliseEmail(input.email)
  if (!EMAIL.test(email)) throw new ApiError(400, 'VALIDATION_ERROR', 'Email is not valid')
  return withTenant(orgLevel(orgId), async client => {
    let id: string
    try {
      id = (await client.query(
        `INSERT INTO b2b.org_members (org_id, email_hash, email_enc, role) VALUES ($1, $2, $3, $4) RETURNING id`,
        [orgId, keyedHash(email, 'member-email'), encryptField(email, emailAad(orgId)), input.role]
      )).rows[0].id
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ApiError(409, 'MEMBER_EXISTS', 'This person is already a member')
      throw err
    }
    await appendAuditEvent(client, orgId, {
      action: 'member.invited', actorType: actor.type, actorId: actor.id ?? null, requestId: actor.requestId ?? null,
      sourceIp: actor.sourceIp ?? null, resourceType: 'org_member', resourceId: id, metadata: { role: input.role },
    })
    return id
  })
}

export async function changeMember(orgId: string, memberId: string, change: { role?: OrgRole; status?: 'active' | 'disabled' }, actor: Actor): Promise<void> {
  if (change.role && !ROLES.includes(change.role)) throw new ApiError(400, 'VALIDATION_ERROR', 'Unknown role')
  await withTenant(orgLevel(orgId), async client => {
    const before = (await client.query(`SELECT role, status FROM b2b.org_members WHERE id = $1 FOR UPDATE`, [memberId])).rows[0]
    if (!before) throw new ApiError(404, 'NOT_FOUND', 'Member not found')
    try {
      await client.query(
        `UPDATE b2b.org_members SET role = COALESCE($2, role), status = COALESCE($3, status) WHERE id = $1`,
        [memberId, change.role ?? null, change.status ?? null]
      )
    } catch (err) {
      if ((err as { code?: string }).code === '23514') throw new ApiError(409, 'LAST_OWNER', 'An organisation must keep at least one active owner')
      throw err
    }
    if (change.status === 'disabled') {
      // A disabled member is signed out everywhere at once, and any unused enrolment link stops working
      await client.query(`UPDATE b2b.console_sessions SET revoked_at = NOW() WHERE member_id = $1 AND revoked_at IS NULL`, [memberId])
      await client.query(`UPDATE b2b.member_invites SET revoked_at = NOW() WHERE member_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL`, [memberId])
    }
    await appendAuditEvent(client, orgId, {
      action: 'member.updated', actorType: actor.type, actorId: actor.id ?? null, requestId: actor.requestId ?? null,
      sourceIp: actor.sourceIp ?? null, resourceType: 'org_member', resourceId: memberId,
      metadata: { from: { role: before.role, status: before.status }, to: { role: change.role ?? before.role, status: change.status ?? before.status } },
    })
  })
}
