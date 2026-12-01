import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type pg from 'pg'
import { assertNoPii } from '../privacy/piiGuard.js'
import type { Environment } from '../tenancy/context.js'

// Immutable, hash-chained audit log: one chain per organisation (b2b.audit_events, migration 042).
//
// appendAuditEvent() must be called on the SAME client/transaction as the action it records, so
// the action and its audit event commit or roll back together. The chain head row is locked
// (FOR UPDATE) for the append, which serialises concurrent writers for one org and keeps the
// sequence gapless; different orgs never wait for each other.
//
// hash = sha256(prev_hash + "\n" + canonical JSON of the event), genesis prev_hash = 64 zeros.

export const GENESIS_HASH = '0'.repeat(64)
const ACTION = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/
const MAX_METADATA_BYTES = 4096

export type ActorType = 'member' | 'api_key' | 'system' | 'platform_operator'

export interface AuditEventInput {
  action: string
  actorType: ActorType
  actorId?: string | null
  environment?: Environment | null
  resourceType?: string | null
  resourceId?: string | null
  consentId?: string | null
  apiKeyId?: string | null
  requestId?: string | null
  sourceIp?: string | null
  metadata?: Record<string, unknown>
}

interface EventFields {
  orgId: string
  seq: number
  environment: string | null
  occurredAt: string
  actorType: string
  actorId: string | null
  action: string
  resourceType: string | null
  resourceId: string | null
  consentId: string | null
  apiKeyId: string | null
  requestId: string | null
  sourceIp: string | null
  metadata: unknown
}

/** Deterministic JSON: object keys sorted at every level, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

export function eventHash(prevHash: string, fields: EventFields): string {
  return createHash('sha256').update(`${prevHash}\n${canonicalJson(fields)}`).digest('hex')
}

export class AuditInputError extends Error {
  constructor(message: string) { super(message); this.name = 'AuditInputError' }
}

function validate(input: AuditEventInput): void {
  if (!ACTION.test(input.action) || input.action.length > 64) throw new AuditInputError(`Invalid audit action "${input.action}"`)
  if (input.sourceIp && !isIP(input.sourceIp)) throw new AuditInputError('sourceIp is not an IP address')
  const metadata = input.metadata ?? {}
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) throw new AuditInputError('Audit metadata is too large')
  assertNoPii(metadata, 'metadata')
  assertNoPii(input.resourceId ?? null, 'resourceId')
  assertNoPii(input.actorId ?? null, 'actorId')
}

export async function appendAuditEvent(
  client: pg.PoolClient, orgId: string, input: AuditEventInput
): Promise<{ seq: number; hash: string }> {
  validate(input)
  await client.query(
    `INSERT INTO b2b.audit_chain_heads (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]
  )
  const head = (await client.query(
    `SELECT last_seq, last_hash FROM b2b.audit_chain_heads WHERE org_id = $1 FOR UPDATE`, [orgId]
  )).rows[0]
  if (!head) throw new AuditInputError('Audit chain head not visible: is the tenant context set to this org?')

  const fields: EventFields = {
    orgId,
    seq: Number(head.last_seq) + 1,
    environment: input.environment ?? null,
    occurredAt: new Date().toISOString(),          // millisecond precision survives the round trip
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    action: input.action,
    resourceType: input.resourceType ?? null,
    resourceId: input.resourceId ?? null,
    consentId: input.consentId ?? null,
    apiKeyId: input.apiKeyId ?? null,
    requestId: input.requestId ?? null,
    sourceIp: input.sourceIp ?? null,
    metadata: input.metadata ?? {},
  }
  const hash = eventHash(head.last_hash, fields)

  await client.query(`
    INSERT INTO b2b.audit_events (
      org_id, seq, environment, occurred_at, actor_type, actor_id, action, resource_type,
      resource_id, consent_id, api_key_id, request_id, source_ip, metadata, prev_hash, hash
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
  `, [orgId, fields.seq, fields.environment, fields.occurredAt, fields.actorType, fields.actorId,
      fields.action, fields.resourceType, fields.resourceId, fields.consentId, fields.apiKeyId,
      fields.requestId, fields.sourceIp, JSON.stringify(fields.metadata), head.last_hash, hash])
  await client.query(
    `UPDATE b2b.audit_chain_heads SET last_seq = $2, last_hash = $3, updated_at = NOW() WHERE org_id = $1`,
    [orgId, fields.seq, hash]
  )
  return { seq: fields.seq, hash }
}

export interface ChainVerification {
  ok: boolean
  checked: number
  lastSeq: number
  brokenAtSeq?: number
  reason?: string
}

export function rowFields(r: Record<string, any>): EventFields {
  return {
    orgId: r.org_id,
    seq: Number(r.seq),
    environment: r.environment ?? null,
    occurredAt: new Date(r.occurred_at).toISOString(),
    actorType: r.actor_type,
    actorId: r.actor_id ?? null,
    action: r.action,
    resourceType: r.resource_type ?? null,
    resourceId: r.resource_id ?? null,
    consentId: r.consent_id ?? null,
    apiKeyId: r.api_key_id ?? null,
    requestId: r.request_id ?? null,
    sourceIp: r.source_ip ?? null,
    metadata: r.metadata ?? {},
  }
}

/**
 * Recompute an org's chain. With `lastN`, only the newest N events are checked, anchored on the
 * stored prev_hash of the first one (cheap enough for a health check); without it, the whole
 * chain from genesis. Also checks the head row matches the newest event.
 */
export async function verifyAuditChain(client: pg.PoolClient, orgId: string, opts: { lastN?: number } = {}): Promise<ChainVerification> {
  const head = (await client.query(`SELECT last_seq, last_hash FROM b2b.audit_chain_heads WHERE org_id = $1`, [orgId])).rows[0]
  const lastSeq = head ? Number(head.last_seq) : 0
  const fromSeq = opts.lastN ? Math.max(1, lastSeq - opts.lastN + 1) : 1

  const rows = (await client.query(
    `SELECT * FROM b2b.audit_events WHERE org_id = $1 AND seq >= $2 ORDER BY seq`, [orgId, fromSeq]
  )).rows
  let prev = fromSeq === 1 ? GENESIS_HASH : rows[0]?.prev_hash
  let expectedSeq = fromSeq
  for (const r of rows) {
    const seq = Number(r.seq)
    if (seq !== expectedSeq) return { ok: false, checked: seq - fromSeq, lastSeq, brokenAtSeq: expectedSeq, reason: 'missing event (gap in sequence)' }
    if (r.prev_hash !== prev) return { ok: false, checked: seq - fromSeq, lastSeq, brokenAtSeq: seq, reason: 'prev_hash does not match the previous event' }
    if (eventHash(prev, rowFields(r)) !== r.hash) return { ok: false, checked: seq - fromSeq, lastSeq, brokenAtSeq: seq, reason: 'event content does not match its hash' }
    prev = r.hash
    expectedSeq++
  }
  if (lastSeq !== expectedSeq - 1 || (lastSeq > 0 && head.last_hash !== prev)) {
    return { ok: false, checked: rows.length, lastSeq, brokenAtSeq: expectedSeq, reason: 'chain head does not match the newest event' }
  }
  return { ok: true, checked: rows.length, lastSeq }
}
