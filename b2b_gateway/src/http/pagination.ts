import { ApiError } from './errors.js'

// Cursor pagination for /v1 lists. A cursor is an opaque token for the position after the last
// item returned (keyset pagination: stable under inserts, no OFFSET scans). Clients pass it back
// as ?cursor=...; it is not a security boundary (row-level security and consent still apply to
// every page), so it is encoded, not signed. A cursor from one list is rejected by another.

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200

export interface Page<T> { items: T[]; nextCursor: string | null }

export function encodeCursor(list: string, key: unknown[]): string {
  return Buffer.from(JSON.stringify({ v: 1, l: list, k: key }), 'utf8').toString('base64url')
}

export function decodeCursor(list: string, cursor: string | undefined, arity: number): unknown[] | null {
  if (cursor === undefined || cursor === '') return null
  try {
    if (cursor.length > 512) throw new Error('too long')
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { v?: number; l?: string; k?: unknown[] }
    if (parsed.v !== 1 || parsed.l !== list || !Array.isArray(parsed.k) || parsed.k.length !== arity) throw new Error('shape')
    if (!parsed.k.every(x => typeof x === 'string' || typeof x === 'number')) throw new Error('values')
    return parsed.k
  } catch {
    throw new ApiError(400, 'INVALID_CURSOR', 'The cursor is not valid for this list. Start again without a cursor.')
  }
}

export function pageLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new ApiError(400, 'VALIDATION_ERROR', `limit must be an integer from 1 to ${MAX_LIMIT}`, { fields: [{ field: 'limit', rule: 'range' }] })
  }
  return n
}

/** Query rows with LIMIT n+1, then call this: it trims the extra row and builds the next cursor. */
export function toPage<R, T>(list: string, rows: R[], limit: number, keyOf: (r: R) => unknown[], map: (r: R) => T): Page<T> {
  const hasMore = rows.length > limit
  const kept = hasMore ? rows.slice(0, limit) : rows
  return { items: kept.map(map), nextCursor: hasMore ? encodeCursor(list, keyOf(kept[kept.length - 1])) : null }
}

export const paginationQuery = {
  cursor: { type: 'string', maxLength: 512, description: 'Opaque cursor from the previous page\'s pagination.nextCursor' },
  limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: `Page size (1-${MAX_LIMIT})` },
} as const
