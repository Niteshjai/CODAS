import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { appendAuditEvent } from '../audit/auditLog.js'
import { encryptField } from '../crypto/fieldCrypto.js'
import { tenantPool } from '../db/tenantPool.js'
import { redis, withRedisDeadline } from '../db/redisSafe.js'
import { withTenant, tenantRows, tenantContext, type TenantContext, type Environment } from '../tenancy/context.js'
import { assertOrgCanAccess } from '../tenancy/orgAccess.js'
import type { Actor } from '../tenancy/organizations.js'
import { generateApiKey, randomBase62, envPrefix, isScope, type Scope } from './apiKeyFormat.js'
import { normaliseCidrs, CidrError } from './ipAllowlist.js'

// API key lifecycle: create (shown once), list, rotate with an overlap window, revoke.
// All under the key's tenant (org + environment) and audited in the same transaction.
//
// Keys are resolved on every request, so the key record is cached in Redis for 60 s. Every
// change (revoke, rotate) OVERWRITES the cached record after the commit, and readers only fill
// an empty slot, so a revocation takes effect on the next request.

export const DEFAULT_EXPIRY_DAYS = 365
export const MAX_EXPIRY_DAYS = 730
export const MAX_OVERLAP_HOURS = 168

export interface ApiKeyRecord {
  keyId: string
  orgId: string
  environment: Environment
  publicId: string
  keyHash: string
  scopes: Scope[]
  ipAllowlist: string[]
  signingRequired: boolean
  signingSecretEnc: string | null
  expiresAt: string
  revokedAt: string | null
}

const CACHE_TTL = 60
const cacheKey = (publicId: string) => `b2b:apikey:${publicId}`
const NONE = 'none'

export const signingAad = (keyId: string) => `api_keys.signing:${keyId}`

function toRecord(r: Record<string, any>): ApiKeyRecord {
  return {
    keyId: r.id, orgId: r.org_id, environment: r.environment, publicId: r.public_id, keyHash: r.key_hash,
    scopes: r.scopes, ipAllowlist: r.ip_allowlist ?? [], signingRequired: r.signing_required,
    signingSecretEnc: r.signing_secret_enc ?? null,
    expiresAt: new Date(r.expires_at).toISOString(), revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
  }
}

/** Resolve a public key id to its record: Redis, else resolver function + tenant-scoped read. */
export async function loadKeyRecord(publicId: string): Promise<ApiKeyRecord | null> {
  const cached = await withRedisDeadline(() => redis.get(cacheKey(publicId)))
  if (cached === NONE) return null
  if (cached) {
    try { return JSON.parse(cached) as ApiKeyRecord } catch { /* reload */ }
  }
  const resolved = (await tenantPool().query(`SELECT org_id, environment, key_id FROM b2b.resolve_api_key($1)`, [publicId])).rows[0]
  if (!resolved) {
    // Short negative cache so a flood of random keys does not hit Postgres on every request
    await withRedisDeadline(() => redis.set(cacheKey(publicId), NONE, 'EX', 30, 'NX'))
    return null
  }
  const ctx = tenantContext(resolved.org_id, resolved.environment)
  const row = await withTenant(ctx, async c => (await tenantRows(c, ctx, `SELECT * FROM b2b.api_keys WHERE id = $1`, [resolved.key_id]))[0])
  if (!row) return null
  const record = toRecord(row)
  await withRedisDeadline(() => redis.set(cacheKey(publicId), JSON.stringify(record), 'EX', CACHE_TTL, 'NX'))
  return record
}

async function publishRecord(record: ApiKeyRecord): Promise<void> {
  const ok = await withRedisDeadline(() => redis.set(cacheKey(record.publicId), JSON.stringify(record), 'EX', CACHE_TTL), 2000)
  if (ok !== 'OK') await withRedisDeadline(() => redis.del(cacheKey(record.publicId)), 2000)
}

function validateScopes(scopes: string[]): Scope[] {
  const unique = [...new Set(scopes)]
  if (!unique.length) throw new ApiError(400, 'VALIDATION_ERROR', 'Choose at least one scope')
  const bad = unique.filter(s => !isScope(s))
  if (bad.length) throw new ApiError(400, 'VALIDATION_ERROR', `Unknown scope: ${bad.join(', ')}`)
  return unique as Scope[]
}

export interface CreateKeyInput {
  name: string
  scopes: string[]
  ipAllowlist?: string[]
  signingRequired?: boolean
  expiresInDays?: number
}

export interface CreatedKey {
  id: string
  apiKey: string                 // shown once
  signingSecret: string | null   // shown once
  prefix: string
  scopes: Scope[]
  expiresAt: string
}

async function insertKey(client: pg.PoolClient, ctx: TenantContext, input: {
  name: string; scopes: Scope[]; ipAllowlist: string[]; signingRequired: boolean; expiresAt: Date; createdBy: string | null; rotatedFromId?: string
}): Promise<{ row: Record<string, any>; apiKey: string; signingSecret: string | null; prefix: string }> {
  const key = generateApiKey(ctx.environment)
  const id = (await client.query(`SELECT gen_random_uuid() AS id`)).rows[0].id as string
  const signingSecret = input.signingRequired ? `amsig_${randomBase62(48)}` : null
  const row = (await client.query(`
    INSERT INTO b2b.api_keys (id, org_id, environment, name, public_id, key_hash, scopes, ip_allowlist,
                              signing_required, signing_secret_enc, expires_at, created_by, rotated_from_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *
  `, [id, ctx.orgId, ctx.environment, input.name, key.publicId, key.keyHash, input.scopes, input.ipAllowlist,
      input.signingRequired, signingSecret ? encryptField(signingSecret, signingAad(id)) : null,
      input.expiresAt, input.createdBy, input.rotatedFromId ?? null])).rows[0]
  return { row, apiKey: key.apiKey, signingSecret, prefix: key.prefix }
}

export async function createApiKey(ctx: TenantContext, input: CreateKeyInput, actor: Actor): Promise<CreatedKey> {
  // Production keys only for approved orgs with production enabled; nothing while suspended
  await assertOrgCanAccess(ctx)
  const name = input.name?.trim()
  if (!name || name.length > 100) throw new ApiError(400, 'VALIDATION_ERROR', 'Name must be 1–100 characters')
  const scopes = validateScopes(input.scopes ?? [])
  let ipAllowlist: string[]
  try { ipAllowlist = normaliseCidrs(input.ipAllowlist ?? []) } catch (err) {
    if (err instanceof CidrError) throw new ApiError(400, 'VALIDATION_ERROR', err.message)
    throw err
  }
  const days = input.expiresInDays ?? DEFAULT_EXPIRY_DAYS
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    throw new ApiError(400, 'VALIDATION_ERROR', `Expiry must be 1–${MAX_EXPIRY_DAYS} days`)
  }
  const expiresAt = new Date(Date.now() + days * 86_400_000)

  return withTenant(ctx, async client => {
    const k = await insertKey(client, ctx, {
      name, scopes, ipAllowlist, signingRequired: !!input.signingRequired, expiresAt, createdBy: actor.id ?? null,
    })
    await appendAuditEvent(client, ctx.orgId, {
      action: 'key.created', actorType: actor.type, actorId: actor.id ?? null, environment: ctx.environment,
      apiKeyId: k.row.id, resourceType: 'api_key', resourceId: k.row.id, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      metadata: { scopes, signingRequired: !!input.signingRequired, ipAllowlistEntries: ipAllowlist.length, expiresAt: expiresAt.toISOString() },
    })
    return { id: k.row.id, apiKey: k.apiKey, signingSecret: k.signingSecret, prefix: k.prefix, scopes, expiresAt: expiresAt.toISOString() }
  })
}

export type KeyStatus = 'active' | 'expiring' | 'expired' | 'revoked'

export async function listApiKeys(ctx: TenantContext) {
  return withTenant(ctx, async client => {
    const rows = await tenantRows(client, ctx, `
      SELECT id, org_id, environment, name, public_id, scopes, ip_allowlist, signing_required,
             expires_at, revoked_at, revoked_reason, rotated_from_id, last_used_at, created_at
        FROM b2b.api_keys ORDER BY created_at DESC`)
    const now = Date.now()
    return rows.map(r => {
      const expires = new Date(r.expires_at as string).getTime()
      const status: KeyStatus = r.revoked_at ? 'revoked' : expires <= now ? 'expired' : expires - now < 14 * 86_400_000 ? 'expiring' : 'active'
      return {
        id: r.id as string, name: r.name as string, prefix: `${envPrefix(ctx.environment)}_${r.public_id}`,
        scopes: r.scopes as Scope[], ipAllowlist: r.ip_allowlist as string[], signingRequired: r.signing_required as boolean,
        status, expiresAt: r.expires_at, revokedAt: r.revoked_at, lastUsedAt: r.last_used_at, createdAt: r.created_at,
        rotatedFromId: r.rotated_from_id ?? null,
      }
    })
  })
}

export async function revokeApiKey(ctx: TenantContext, keyId: string, reason: string | undefined, actor: Actor): Promise<void> {
  const record = await withTenant(ctx, async client => {
    const row = (await tenantRows(client, ctx, `SELECT * FROM b2b.api_keys WHERE id = $1 FOR UPDATE`, [keyId]))[0]
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'API key not found')
    if (row.revoked_at) return toRecord(row)
    const updated = (await client.query(
      `UPDATE b2b.api_keys SET revoked_at = NOW(), revoked_reason = $2 WHERE id = $1 RETURNING *`,
      [keyId, reason?.trim().slice(0, 200) || null]
    )).rows[0]
    await appendAuditEvent(client, ctx.orgId, {
      action: 'key.revoked', actorType: actor.type, actorId: actor.id ?? null, environment: ctx.environment,
      apiKeyId: keyId, resourceType: 'api_key', resourceId: keyId, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null,
      metadata: { reasonGiven: !!reason?.trim() },
    })
    return toRecord(updated)
  })
  await publishRecord(record)
}

/**
 * Issue a replacement key with the same scopes, allowlist and signing setting. The old key keeps
 * working for `overlapHours` (0–168) so the institution can deploy the new one without downtime.
 */
export async function rotateApiKey(ctx: TenantContext, keyId: string, opts: { overlapHours?: number }, actor: Actor): Promise<CreatedKey & { oldKeyExpiresAt: string }> {
  await assertOrgCanAccess(ctx)
  const overlap = opts.overlapHours ?? 24
  if (!Number.isInteger(overlap) || overlap < 0 || overlap > MAX_OVERLAP_HOURS) {
    throw new ApiError(400, 'VALIDATION_ERROR', `Overlap must be 0–${MAX_OVERLAP_HOURS} hours`)
  }
  const result = await withTenant(ctx, async client => {
    const old = (await tenantRows(client, ctx, `SELECT * FROM b2b.api_keys WHERE id = $1 FOR UPDATE`, [keyId]))[0]
    if (!old) throw new ApiError(404, 'NOT_FOUND', 'API key not found')
    if (old.revoked_at || new Date(old.expires_at as string).getTime() <= Date.now()) {
      throw new ApiError(409, 'KEY_NOT_ACTIVE', 'Only an active key can be rotated')
    }
    const lifetimeMs = new Date(old.expires_at as string).getTime() - new Date(old.created_at as string).getTime()
    const expiresAt = new Date(Date.now() + Math.min(lifetimeMs, MAX_EXPIRY_DAYS * 86_400_000))
    const fresh = await insertKey(client, ctx, {
      name: old.name as string, scopes: old.scopes as Scope[], ipAllowlist: old.ip_allowlist as string[],
      signingRequired: old.signing_required as boolean, expiresAt, createdBy: actor.id ?? null, rotatedFromId: keyId,
    })
    const oldUpdated = (await client.query(
      `UPDATE b2b.api_keys SET expires_at = LEAST(expires_at, NOW() + make_interval(hours => $2)) WHERE id = $1 RETURNING *`,
      [keyId, overlap]
    )).rows[0]
    const base = { actorType: actor.type, actorId: actor.id ?? null, environment: ctx.environment, requestId: actor.requestId ?? null, sourceIp: actor.sourceIp ?? null }
    await appendAuditEvent(client, ctx.orgId, { ...base, action: 'key.rotated', apiKeyId: keyId, resourceType: 'api_key', resourceId: keyId,
      metadata: { replacedBy: fresh.row.id, overlapHours: overlap } })
    await appendAuditEvent(client, ctx.orgId, { ...base, action: 'key.created', apiKeyId: fresh.row.id, resourceType: 'api_key', resourceId: fresh.row.id,
      metadata: { rotatedFrom: keyId, scopes: old.scopes, expiresAt: expiresAt.toISOString() } })
    return {
      created: { id: fresh.row.id as string, apiKey: fresh.apiKey, signingSecret: fresh.signingSecret, prefix: fresh.prefix, scopes: old.scopes as Scope[], expiresAt: expiresAt.toISOString() },
      oldRecord: toRecord(oldUpdated),
    }
  })
  await publishRecord(result.oldRecord)
  return { ...result.created, oldKeyExpiresAt: result.oldRecord.expiresAt }
}

/** Record use at most once a minute per key (a write per request would be wasteful). */
export async function touchKeyUsage(record: ApiKeyRecord): Promise<void> {
  const first = await withRedisDeadline(() => redis.set(`b2b:apikey:used:${record.keyId}`, '1', 'EX', 60, 'NX'))
  if (first !== 'OK') return
  await withTenant(tenantContext(record.orgId, record.environment), c =>
    c.query(`UPDATE b2b.api_keys SET last_used_at = NOW() WHERE id = $1`, [record.keyId]))
}
