import type pg from 'pg'
import { ApiError } from '../http/errors.js'
import { decodeCursor, toPage, type Page } from '../http/pagination.js'
import { eventHash, GENESIS_HASH, rowFields } from './auditLog.js'

// Auditor access to an organisation's audit log (key scope audit:read).
//
// The log is one hash chain per organisation across both environments (ADR 0002), so listing and
// export cover the whole chain whatever environment the key is for; each event says its
// environment. The export re-verifies the chain over the range it returns: an auditor can redo the
// same computation independently (hash = SHA-256(prev_hash + "\n" + canonical JSON of the event)).

export const MAX_EXPORT_EVENTS = 50_000

export interface AuditEventOut {
  seq: number; occurredAt: string; environment: string | null; actorType: string; actorId: string | null; action: string
  resourceType: string | null; resourceId: string | null; consentId: string | null; apiKeyId: string | null
  requestId: string | null; sourceIp: string | null; metadata: Record<string, unknown>; prevHash: string; hash: string
}

const toOut = (r: Record<string, any>): AuditEventOut => {
  const f = rowFields(r)
  return {
    seq: f.seq, occurredAt: f.occurredAt, environment: f.environment, actorType: f.actorType, actorId: f.actorId, action: f.action,
    resourceType: f.resourceType, resourceId: f.resourceId, consentId: f.consentId, apiKeyId: f.apiKeyId, requestId: f.requestId,
    sourceIp: f.sourceIp, metadata: f.metadata as Record<string, unknown>, prevHash: r.prev_hash, hash: r.hash,
  }
}

function range(opts: { from?: string; to?: string }): { from: string | null; to: string | null } {
  const check = (v: string | undefined, field: string) => {
    if (v === undefined) return null
    if (Number.isNaN(Date.parse(v))) throw new ApiError(400, 'VALIDATION_ERROR', `${field} must be an ISO 8601 date-time`, { fields: [{ field, rule: 'format' }] })
    return new Date(v).toISOString()
  }
  return { from: check(opts.from, 'from'), to: check(opts.to, 'to') }
}

/** Oldest first by default (the API); the console lists newest first (order 'desc'). */
export async function listAuditEvents(client: pg.PoolClient, orgId: string, opts: { from?: string; to?: string; action?: string; limit: number; cursor?: string; order?: 'asc' | 'desc'; actorType?: string }): Promise<Page<AuditEventOut>> {
  const { from, to } = range(opts)
  const desc = opts.order === 'desc'
  const list = desc ? 'audit_events_desc' : 'audit_events'
  const after = decodeCursor(list, opts.cursor, 1)
  const rows = (await client.query(`
    SELECT * FROM b2b.audit_events
     WHERE org_id = $1 AND ($2::timestamptz IS NULL OR occurred_at >= $2) AND ($3::timestamptz IS NULL OR occurred_at < $3)
       AND ($4::text IS NULL OR action = $4) AND ($5::bigint IS NULL OR seq ${desc ? '<' : '>'} $5)
       AND ($7::text IS NULL OR actor_type = $7)
     ORDER BY seq ${desc ? 'DESC' : ''} LIMIT $6`, [orgId, from, to, opts.action ?? null, after?.[0] ?? null, opts.limit + 1, opts.actorType ?? null])).rows
  return toPage(list, rows, opts.limit, r => [Number(r.seq)], toOut)
}

/** NDJSON: one event per line, then a summary line with the chain verification of the range. */
export async function exportAuditEvents(client: pg.PoolClient, orgId: string, opts: { from?: string; to?: string }): Promise<string> {
  const { from, to } = range(opts)
  const rows = (await client.query(`
    SELECT * FROM b2b.audit_events WHERE org_id = $1 AND ($2::timestamptz IS NULL OR occurred_at >= $2) AND ($3::timestamptz IS NULL OR occurred_at < $3)
     ORDER BY seq LIMIT ${MAX_EXPORT_EVENTS + 1}`, [orgId, from, to])).rows
  if (rows.length > MAX_EXPORT_EVENTS) {
    throw new ApiError(413, 'EXPORT_TOO_LARGE', `More than ${MAX_EXPORT_EVENTS} events in range; narrow it with from/to`)
  }
  let ok = true
  let brokenAtSeq: number | null = null
  let reason: string | null = null
  let prev = rows.length ? (Number(rows[0].seq) === 1 ? GENESIS_HASH : rows[0].prev_hash) : null
  let expected = rows.length ? Number(rows[0].seq) : 0
  for (const r of rows) {
    const seq = Number(r.seq)
    const problem = seq !== expected ? 'gap in sequence' : r.prev_hash !== prev ? 'prev_hash does not match the previous event'
      : eventHash(prev!, rowFields(r)) !== r.hash ? 'event content does not match its hash' : null
    if (problem) { ok = false; brokenAtSeq = seq; reason = problem; break }
    prev = r.hash
    expected++
  }
  const head = (await client.query(`SELECT last_seq, last_hash FROM b2b.audit_chain_heads WHERE org_id = $1`, [orgId])).rows[0]
  const lines = rows.map(r => JSON.stringify({ type: 'event', ...toOut(r) }))
  lines.push(JSON.stringify({
    type: 'summary', organizationId: orgId, exportedAt: new Date().toISOString(), from, to, events: rows.length,
    firstSeq: rows.length ? Number(rows[0].seq) : null, lastSeq: rows.length ? Number(rows[rows.length - 1].seq) : null,
    anchorPrevHash: rows.length ? rows[0].prev_hash : null,
    chainVerified: ok, brokenAtSeq, reason,
    chainHead: head ? { seq: Number(head.last_seq), hash: head.last_hash } : null,
    hashAlgorithm: 'hash = SHA-256(prev_hash + "\\n" + canonical JSON of {orgId, seq, environment, occurredAt, actorType, actorId, action, resourceType, resourceId, consentId, apiKeyId, requestId, sourceIp, metadata}); genesis prev_hash = 64 zeros',
  }))
  return lines.join('\n') + '\n'
}
