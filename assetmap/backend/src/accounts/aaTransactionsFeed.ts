// Read model of the AA transactions accounts owns, for spend's classifier. Narrations are included
// (classification needs them) and travel only over the authenticated internal channel; they are
// never logged. Keyset paging on (calendar date, id) so a big history is fetched in bounded pages.
import type { Pool } from 'pg'

export interface AaTransactionRow {
  id: string
  /** YYYY-MM-DD */
  date: string
  /** Omitted when the caller asked for the slim form (ids, dates, type and amount only) */
  narration?: string
  type: string
  amount: string
  reference?: string | null
  institutionName?: string | null
}

export interface AaTransactionPage { transactions: AaTransactionRow[]; nextCursor: string | null }

export const AA_TX_MAX_LIMIT = 2000

export function encodeCursor(date: string, id: string): string {
  return Buffer.from(`${date}|${id}`).toString('base64url')
}
export function decodeCursor(cursor: string): { date: string; id: string } | null {
  try {
    const [date, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^[0-9a-f-]{36}$/i.test(id ?? '')) return null
    return { date, id }
  } catch { return null }
}

/**
 * Classifiable transactions: a narration, a positive amount, oldest first. `excludeNarrations`
 * drops exact narrations (spend uses it for the non-production sync simulation).
 * Returns null for a malformed cursor.
 */
export async function listClassifiableTransactions(pool: Pool, userId: string, o: {
  since?: string; cursor?: string; limit: number; slim?: boolean; excludeNarrations?: string[]
}): Promise<AaTransactionPage | null> {
  const after = o.cursor ? decodeCursor(o.cursor) : null
  if (o.cursor && !after) return null
  const limit = Math.min(Math.max(1, o.limit), AA_TX_MAX_LIMIT)
  const params: unknown[] = [userId]
  let where = 't.user_id = $1 AND t.narration IS NOT NULL AND t.amount > 0'
  if (o.excludeNarrations?.length) { params.push(o.excludeNarrations); where += ` AND NOT (t.narration = ANY($${params.length}::text[]))` }
  if (o.since) { params.push(o.since); where += ` AND t.date >= $${params.length}::date` }
  if (after) { params.push(after.date, after.id); where += ` AND (t.date::date, t.id) > ($${params.length - 1}::date, $${params.length}::uuid)` }
  params.push(limit + 1)
  const r = await pool.query(`
    SELECT t.id, to_char(t.date, 'YYYY-MM-DD') AS d, ${o.slim ? '' : 't.narration, t.reference, a.institution_name,'} t.type, t.amount
      FROM transactions t
      ${o.slim ? '' : 'LEFT JOIN asset_snapshots_aa a ON a.id = t.account_id'}
     WHERE ${where}
     ORDER BY t.date::date ASC, t.id ASC
     LIMIT $${params.length}
  `, params)
  const rows = r.rows.slice(0, limit)
  const last = rows[rows.length - 1]
  return {
    transactions: rows.map((x: any) => ({
      id: x.id, date: x.d, type: x.type, amount: String(x.amount),
      ...(o.slim ? {} : { narration: x.narration, reference: x.reference ?? null, institutionName: x.institution_name ?? null }),
    })),
    nextCursor: r.rows.length > limit && last ? encodeCursor(last.d, last.id) : null,
  }
}

/** Linked AA accounts of a type (spend only asks whether a bank account is linked). */
export async function countAaAccounts(pool: Pool, userId: string, fiType: string): Promise<number> {
  const r = await pool.query('SELECT COUNT(*)::int AS n FROM asset_snapshots_aa WHERE user_id = $1 AND fi_type::text = $2', [userId, fiType])
  return r.rows[0].n
}
