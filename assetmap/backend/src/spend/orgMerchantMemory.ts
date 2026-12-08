import crypto from 'crypto'
import type { Pool, PoolClient } from 'pg'
import { CATEGORY_BY_ID } from '../classifier/categoryConfig'
import { normaliseMerchant } from '../classifier/merchantNormaliser'
import { isDirectionCompatible, looksLikePersonName } from '../classifier/ruleEngine'

// Organisation-scoped merchant memory (migration 067, ADR 0014 section 15): what one institution's
// reviewers taught the statement classifier. It lives in its own table and is read only by the
// gateway-only /internal/spend routes. It is never promoted to the global map: the crowd promotion in
// classifier/merchantLearning.ts reads merchant_category_map and merchant_category_votes only.
// Merchant text is never stored: the key is an HMAC of the normalised merchant key.

type Db = Pick<PoolClient, 'query'> | Pool
export type Environment = 'sandbox' | 'production'
export interface OrgScope { orgId: string; environment: Environment }

function hmacKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY
  if (!hex) throw new Error('ENCRYPTION_KEY environment variable is not set')
  return crypto.createHmac('sha256', Buffer.from(hex, 'hex')).update('spend:org_merchant_memory:v1').digest()
}

/** The user memory tier's merchant key (normaliseMerchant(...).toUpperCase()), keyed-hashed per organisation and environment. */
export function merchantKeyHash(scope: OrgScope, narration: string): { hash: string; merchant: string } {
  const merchant = normaliseMerchant(narration)
  const hash = crypto.createHmac('sha256', hmacKey()).update(`${scope.orgId}:${scope.environment}:${merchant.toUpperCase()}`).digest('hex')
  return { hash, merchant }
}

export interface OrgMemoryHit { category: string; subcategory: string; categoryGroup: string }

/** Org memory for a batch of rows: key -> hit, direction-compatible only. Rows of other orgs or environments are never read. */
export async function lookupOrgMemory(db: Db, scope: OrgScope, items: { key: string; narration: string; type: 'debit' | 'credit' }[]): Promise<Map<string, OrgMemoryHit & { merchant: string }>> {
  const out = new Map<string, OrgMemoryHit & { merchant: string }>()
  if (!items.length) return out
  const keyed = items.map(i => ({ ...i, ...merchantKeyHash(scope, i.narration) }))
  const res = await db.query(
    `SELECT merchant_key_hash, category, subcategory, category_group FROM spend.org_merchant_memory
      WHERE org_id = $1 AND environment = $2 AND merchant_key_hash = ANY($3::text[])`,
    [scope.orgId, scope.environment, [...new Set(keyed.map(k => k.hash))]])
  const byHash = new Map(res.rows.map(r => [r.merchant_key_hash as string, r]))
  for (const k of keyed) {
    const r = byHash.get(k.hash)
    if (r && isDirectionCompatible(r.category_group as string, k.type)) {
      out.set(k.key, { category: r.category as string, subcategory: r.subcategory as string, categoryGroup: r.category_group as string, merchant: k.merchant })
    }
  }
  return out
}

export type RecordOutcome = { recorded: true } | { recorded: false; reason: 'unknown_category' | 'wrong_direction' | 'no_merchant' | 'person_name' }

/** Remember a reviewer's reclassification for this organisation. Unknown merchants and individuals' names are not remembered. */
export async function recordOrgMemory(db: Db, scope: OrgScope, input: { narration: string; type: 'debit' | 'credit'; category: string; subcategory?: string | null }): Promise<RecordOutcome> {
  const cat = CATEGORY_BY_ID.get(input.category)
  if (!cat) return { recorded: false, reason: 'unknown_category' }
  if (!isDirectionCompatible(cat.group, input.type)) return { recorded: false, reason: 'wrong_direction' }
  const { hash, merchant } = merchantKeyHash(scope, input.narration)
  if (!merchant || merchant === 'Unknown' || merchant.length < 3) return { recorded: false, reason: 'no_merchant' }
  if (looksLikePersonName(merchant)) return { recorded: false, reason: 'person_name' }
  const sub = input.subcategory && input.subcategory.trim() ? input.subcategory.trim().slice(0, 100) : (cat.subcategories[0] ?? '')
  await db.query(`
    INSERT INTO spend.org_merchant_memory (org_id, environment, merchant_key_hash, category, subcategory, category_group)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (org_id, environment, merchant_key_hash) DO UPDATE SET
      category = EXCLUDED.category, subcategory = EXCLUDED.subcategory, category_group = EXCLUDED.category_group,
      times_seen = spend.org_merchant_memory.times_seen + 1, updated_at = NOW()`,
  [scope.orgId, scope.environment, hash, cat.id, sub, cat.group])
  return { recorded: true }
}

/** Delete everything an organisation taught (all environments, or one). Returns the number of rows. */
export async function deleteOrgMemory(db: Db, orgId: string, environment?: Environment): Promise<number> {
  const r = await db.query(`DELETE FROM spend.org_merchant_memory WHERE org_id = $1 AND ($2::text IS NULL OR environment = $2)`, [orgId, environment ?? null])
  return r.rowCount ?? 0
}
