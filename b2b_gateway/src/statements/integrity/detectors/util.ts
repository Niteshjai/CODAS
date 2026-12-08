import { STATEMENT_INTEGRITY_METHODOLOGY as M } from '../methodology.js'
import type { IntegrityRow } from '../types.js'

export const DAY = 86_400_000
export const dayNo = (iso: string): number => Math.floor(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY)
export const isoOf = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10)
export const cap = <T>(xs: T[]): T[] => xs.slice(0, M.evidenceListCap)
export const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
export const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0)
export const r2 = (n: number): number => Math.round(n * 100) / 100

export const isCredit = (r: IntegrityRow): boolean => (r.creditPaise ?? 0) > 0
export const isDebit = (r: IntegrityRow): boolean => (r.debitPaise ?? 0) > 0
export const amountOf = (r: IntegrityRow): number => (isCredit(r) ? r.creditPaise! : r.debitPaise ?? 0)
export const hasFlag = (r: IntegrityRow, f: string): boolean => r.flags.includes(f)
export const position = (r: IntegrityRow) => ({ page_no: r.pageNo, row_no: r.rowNo })

/** Credits that can say something about "income": salary, interest, refunds, recurring items and own-account transfers are left out. */
export const isOtherCredit = (r: IntegrityRow): boolean =>
  isCredit(r) && !['SALARY', 'INVESTMENT_RETURN', 'REFUNDS'].includes(r.category ?? '') &&
  !hasFlag(r, 'own_transfer') && !hasFlag(r, 'interest_credit') && !hasFlag(r, 'recurring') && !hasFlag(r, 'emi')

/** nth weekday-of-month: the Saturday number (1..5) of a date */
export const saturdayNumber = (iso: string): number => Math.ceil(Number(iso.slice(8, 10)) / 7)
export const weekday = (iso: string): number => new Date(dayNo(iso) * DAY).getUTCDay()      // 0 Sunday .. 6 Saturday
