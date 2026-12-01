import type { FastifyInstance } from 'fastify'
import { ApiError } from '../../http/errors.js'
import { withTenant } from '../../tenancy/context.js'
import { changeMember, inviteMember, listMembers, ROLES, type OrgRole } from '../../tenancy/organizations.js'
import { planSummary } from '../../billing/plans.js'
import { getBranding, getLogo, setLogo, updateBranding } from '../branding.js'
import { issueInvite, sendInviteEmail } from '../accounts.js'
import { orgLevel } from '../sessions.js'
import { hasPermission, meta, session, type Permission } from '../http.js'

const uuidParam = (name: string) => ({ type: 'object', required: [name], properties: { [name]: { type: 'string', format: 'uuid' } } })
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

export function registerOrgRoutes(app: FastifyInstance): void {
  // ── Overview: one section per area the member's role can see (null otherwise)
  app.get('/overview', { config: { console: { env: true } } }, async (req) => {
    const s = session(req)
    const ctx = req.tenant!
    const can = (...p: Permission[]) => hasPermission(s, p)
    const data = await withTenant(ctx, async c => {
      const one = async (sql: string) => (await c.query(sql, [ctx.orgId, ctx.environment])).rows[0]
      return {
        environment: ctx.environment,
        customers: can('customers:read') ? await one(`SELECT count(*)::int AS active FROM b2b.end_customers WHERE org_id = $1 AND environment = $2 AND status = 'active'`) : null,
        consents: can('consents:read') ? await one(`
          SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > NOW())::int AS active,
                 count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > NOW() AND expires_at < NOW() + interval '7 days')::int AS "expiringIn7Days",
                 count(*) FILTER (WHERE revoked_at > NOW() - interval '30 days')::int AS "revokedLast30Days"
            FROM b2b.consent_records WHERE org_id = $1 AND environment = $2`) : null,
        assessments: can('assessments:read') ? await one(`
          SELECT (SELECT count(*) FROM b2b.assessments WHERE org_id = $1 AND environment = $2 AND created_at > NOW() - interval '30 days')::int AS "assessmentsLast30Days",
                 (SELECT count(*) FROM b2b.estate_reports WHERE org_id = $1 AND environment = $2 AND created_at > NOW() - interval '30 days')::int AS "estateReportsLast30Days",
                 (SELECT count(*) FROM b2b.assessments WHERE org_id = $1 AND environment = $2 AND status IN ('queued', 'running'))::int AS "inProgress",
                 (SELECT count(*) FROM b2b.assessments WHERE org_id = $1 AND environment = $2 AND (human_review_required OR disputed) AND status = 'completed')::int AS "needsReview"`) : null,
        keys: can('keys:manage') ? await one(`
          SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > NOW())::int AS active,
                 count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > NOW() AND expires_at < NOW() + interval '14 days')::int AS "expiringIn14Days"
            FROM b2b.api_keys WHERE org_id = $1 AND environment = $2`) : null,
        webhooks: can('webhooks:manage') ? await one(`
          SELECT (SELECT count(*) FROM b2b.webhook_endpoints WHERE org_id = $1 AND environment = $2 AND status = 'active')::int AS "activeEndpoints",
                 (SELECT count(*) FROM b2b.webhook_endpoints WHERE org_id = $1 AND environment = $2 AND status = 'disabled')::int AS "disabledEndpoints",
                 (SELECT count(*) FROM b2b.webhook_deliveries WHERE org_id = $1 AND environment = $2 AND status = 'dead' AND created_at > NOW() - interval '7 days')::int AS "deadLast7Days"`) : null,
        usage: can('billing:read') ? await planSummary(c, ctx) : null,
      }
    })
    return { success: true, data }
  })

  // ── Team and roles
  app.get('/team', async (req) => {
    const s = session(req)
    const roles = await withTenant(orgLevel(s.orgId), async c => (await c.query(`SELECT role, description, permissions, is_read_only FROM b2b.org_roles`)).rows)
    const order = new Map(ROLES.map((r, i) => [r, i]))
    return {
      success: true,
      data: {
        members: (await listMembers(s.orgId)).map(m => ({
          ...m, createdAt: iso(m.createdAt), lastLoginAt: iso(m.lastLoginAt), pendingInviteExpiresAt: iso(m.pendingInviteExpiresAt), isYou: m.id === s.memberId,
        })),
        roles: roles.sort((a, b) => order.get(a.role)! - order.get(b.role)!)
          .map(r => ({ role: r.role, description: r.description, permissions: r.permissions, readOnly: r.is_read_only })),
      },
    }
  })

  const ownerGuard = (perms: string[], ...roles: (string | undefined)[]) => {
    if (roles.includes('owner') && !perms.includes('org:manage')) throw new ApiError(403, 'FORBIDDEN_ROLE', 'Only an owner can add, change or remove owners')
  }

  app.post('/team', {
    config: { console: { permission: ['members:manage'], stepUp: 'always' } },
    schema: { body: { type: 'object', additionalProperties: false, required: ['email', 'role'], properties: { email: { type: 'string', maxLength: 320 }, role: { enum: [...ROLES] } } } },
  }, async (req, reply) => {
    const s = session(req)
    const b = req.body as { email: string; role: OrgRole }
    ownerGuard(s.permissions, b.role)
    const actor = { type: 'member' as const, id: s.memberId, requestId: req.id, sourceIp: req.ip ?? null }
    const memberId = await inviteMember(s.orgId, b, actor)
    const inv = await withTenant(orgLevel(s.orgId), c => issueInvite(c, s.orgId, memberId, s.memberId, { ...meta(req), actorType: 'member', actorId: s.memberId }))
    const emailed = await sendInviteEmail(s.orgId, memberId, inv.url, req.log)
    return reply.status(201).send({ success: true, data: { memberId, inviteUrl: inv.url, expiresAt: inv.expiresAt, emailed } })
  })

  app.patch('/team/:memberId', {
    config: { console: { permission: ['members:manage'], stepUp: 'always' } },
    schema: {
      params: uuidParam('memberId'),
      body: { type: 'object', additionalProperties: false, minProperties: 1, properties: { role: { enum: [...ROLES] }, status: { enum: ['active', 'disabled'] } } },
    },
  }, async (req) => {
    const s = session(req)
    const { memberId } = req.params as { memberId: string }
    const b = req.body as { role?: OrgRole; status?: 'active' | 'disabled' }
    if (memberId === s.memberId) throw new ApiError(409, 'SELF_CHANGE', 'Ask another administrator to change your own role or status')
    const current = (await listMembers(s.orgId)).find(m => m.id === memberId)
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Member not found')
    ownerGuard(s.permissions, current.role, b.role)
    if (b.status === 'active' && current.status === 'invited') throw new ApiError(409, 'NOT_ENROLLED', 'An invited member becomes active by accepting their invitation')
    await changeMember(s.orgId, memberId, b, { type: 'member', id: s.memberId, requestId: req.id, sourceIp: req.ip ?? null })
    return { success: true, data: { id: memberId, role: b.role ?? current.role, status: b.status ?? current.status } }
  })

  /** New enrolment link: for an invited member, or to reset an active member's sign-in */
  app.post('/team/:memberId/invite', {
    config: { console: { permission: ['members:manage'], stepUp: 'always' } }, schema: { params: uuidParam('memberId') },
  }, async (req) => {
    const s = session(req)
    const { memberId } = req.params as { memberId: string }
    if (memberId === s.memberId) throw new ApiError(409, 'SELF_CHANGE', 'Ask another administrator to reset your own sign-in')
    const current = (await listMembers(s.orgId)).find(m => m.id === memberId)
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Member not found')
    ownerGuard(s.permissions, current.role)
    const inv = await withTenant(orgLevel(s.orgId), c => issueInvite(c, s.orgId, memberId, s.memberId, { ...meta(req), actorType: 'member', actorId: s.memberId }))
    const emailed = await sendInviteEmail(s.orgId, memberId, inv.url, req.log)
    return { success: true, data: { memberId, inviteUrl: inv.url, expiresAt: inv.expiresAt, emailed } }
  })

  // ── White-label
  app.get('/branding', async (req) => ({ success: true, data: await withTenant(orgLevel(session(req).orgId), c => getBranding(c, session(req).orgId)) }))

  app.put('/branding', {
    config: { console: { permission: ['org:manage'] } },
    schema: {
      body: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: { primaryColor: { type: ['string', 'null'], maxLength: 7 }, emailSenderName: { type: ['string', 'null'], maxLength: 60 } },
      },
    },
  }, async (req) => {
    const s = session(req)
    return { success: true, data: await withTenant(orgLevel(s.orgId), c => updateBranding(c, s.orgId, req.body as Record<string, string | null>, { memberId: s.memberId, ...meta(req) })) }
  })

  app.put('/branding/logo', { config: { console: { permission: ['org:manage'] } } }, async (req) => {
    const s = session(req)
    if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'UNSUPPORTED_IMAGE', 'Send the image file itself (Content-Type image/png, image/jpeg or image/webp)')
    return { success: true, data: await withTenant(orgLevel(s.orgId), c => setLogo(c, s.orgId, req.body as Buffer, { memberId: s.memberId, ...meta(req) })) }
  })

  app.delete('/branding/logo', { config: { console: { permission: ['org:manage'] } } }, async (req) => {
    const s = session(req)
    return { success: true, data: await withTenant(orgLevel(s.orgId), c => setLogo(c, s.orgId, null, { memberId: s.memberId, ...meta(req) })) }
  })

  app.get('/branding/logo', async (req, reply) => {
    const s = session(req)
    const logo = await withTenant(orgLevel(s.orgId), c => getLogo(c, s.orgId))
    if (!logo) throw new ApiError(404, 'NOT_FOUND', 'No logo has been uploaded')
    // Served as an image only: never sniffed or rendered as a document
    return reply.type(logo.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('ETag', `"${logo.sha256}"`)
      .send(logo.data)
  })
}
