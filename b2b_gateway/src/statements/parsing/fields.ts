import { ItemRejected, assertDateInRange, parseAmount, parseDate, parseDirection, parseMode, type Direction } from '../../ingest/normalise.js'
import type { TxnMode } from '../types.js'

// Field parsers for statement cells. The tolerant amount / date / mode parsers are the ingest ones
// (src/ingest/normalise.ts, shared on purpose: one definition of "1,23,456.50", DD-Mon-YYYY, UPI
// narrations); this file only adds what statements need on top: paise arithmetic, a Dr / Cr suffix
// that carries a SIGN (parseAmount strips it), and the statement mode vocabulary.

export interface Money { paise: number; /** 'dr' / 'cr' when the text carried the suffix */ suffix: 'dr' | 'cr' | null; negative: boolean }

const EMPTY = /^(?:-+|–|—|nil|n\/a|na|\.|)$/i

/** null for an empty cell; throws ItemRejected(INVALID_AMOUNT) for text that is not an amount. */
export function parseMoney(text: string): Money | null {
  const t = text.trim()
  if (EMPTY.test(t)) return null
  const m = /(?:^|\s|\d|\))(Dr|Cr)\.?$/i.exec(t)
  const { value, negative } = parseAmount(t)
  return { paise: Math.round(value * 100), suffix: m ? (m[1].toLowerCase() as 'dr' | 'cr') : null, negative }
}

/** Balance: a Dr suffix, accounting brackets or a minus sign mean overdrawn. */
export function parseBalance(text: string): number | null {
  const m = parseMoney(text)
  if (!m) return null
  return m.suffix === 'dr' || m.negative ? -m.paise : m.paise
}

export function tryDate(text: string): string | null {
  const t = text.trim()
  if (!t) return null
  try {
    return assertDateInRange(parseDate(t), { notBefore: '2000-01-01', maxFutureDays: 1 })
  } catch (err) {
    if (err instanceof ItemRejected) return null
    throw err
  }
}

const LOOKS_LIKE_DATE = /^(?:\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}[ -][A-Za-z]{3,4}[ ,-]*\d{2,4})$/

/**
 * Distinguishes "not a date" from "looks like a date but is impossible (31/02) or out of range"
 * (a rejected row, not a stray line).
 */
export function dateKind(text: string): 'date' | 'out_of_range' | 'invalid' | 'not_date' {
  const t = text.trim()
  if (!t) return 'not_date'
  let d: string
  try { d = parseDate(t) } catch { return LOOKS_LIKE_DATE.test(t) ? 'invalid' : 'not_date' }
  try { assertDateInRange(d, { notBefore: '2000-01-01', maxFutureDays: 1 }); return 'date' } catch { return 'out_of_range' }
}

export function directionOf(type: string): Direction | null {
  try { return parseDirection(type, false) } catch { return null }
}

/**
 * Statement mode. RTGS and BBPS are kept as modes of their own (large-value transfers and bill
 * payments are analytically distinct); ach / ecs fold into NACH, card into POS, cash and internal
 * transfers into OTHER. The ingest parser's UPI / NEFT / IMPS / ATM / cheque rules apply as is.
 */
export function statementMode(modeCell: string | null, narration: string): TxnMode {
  if (/\bBBPS\b/i.test(narration) || /\bBBPS\b/i.test(modeCell ?? '')) return 'BBPS'
  const m = parseMode(modeCell ?? undefined, narration)
  switch (m) {
    case 'upi': return 'UPI'
    case 'neft': return 'NEFT'
    case 'rtgs': return 'RTGS'
    case 'imps': return 'IMPS'
    case 'atm': return 'ATM'
    case 'pos': case 'card': return 'POS'
    case 'nach': case 'ach': case 'ecs': return 'NACH'
    case 'cheque': return 'CHEQUE'
    default: return 'OTHER'
  }
}

/** Keep the digits and letters of a reference; empty becomes null. */
export function cleanReference(text: string): string | null {
  const t = text.replace(/\s+/g, '').trim()
  return t && !EMPTY.test(t) ? t.slice(0, 64) : null
}
