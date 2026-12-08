// Recurrence detection shared by the cashflow insight (consent-pushed transactions) and the bank
// statement analysis (uploaded statements). Pure, unit-agnostic (amounts may be rupees or paise: only
// ratios are used) and independent of where the rows come from.
//
// A group is a set of rows sharing a direction and a counterparty (a keyed hash of a digit-free
// narration token, so no name or number is needed). It is recurring when it
//   * appears in at least `minMonths` distinct calendar months (default 3),
//   * has amounts within +/-20% of the median in at least two thirds of its rows,
//   * is not a habit of many payments a month (a grocer): rows <= 1.5 x months,
//   * has a median gap between months of about one (monthly) or about three (quarterly).

export const AMOUNT_TOLERANCE = 0.2
export const MIN_OCCURRENCES = 3

export const round2 = (n: number) => Math.round(n * 100) / 100
export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
export const monthOf = (d: string) => d.slice(0, 7)
export const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1

export interface RecurrenceKey { date: string; direction: 'credit' | 'debit'; amount: number; counterparty: string | null }
export interface RecurrenceGroup<T> {
  items: T[]
  direction: 'credit' | 'debit'
  counterparty: string
  /** Distinct calendar months (as month indexes), ascending */
  months: number[]
  typicalAmount: number
  frequency: 'monthly' | 'quarterly'
  dayOfMonth: number
  firstSeen: string
  lastSeen: string
}

/** Rows grouped by direction and counterparty (rows without a counterparty cannot recur). */
export function groupByCounterparty<T>(rows: T[], key: (r: T) => RecurrenceKey): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    if (!k.counterparty) continue
    const gk = `${k.direction}|${k.counterparty}`
    const g = groups.get(gk)
    if (g) g.push(r); else groups.set(gk, [r])
  }
  return groups
}

export function findRecurringGroups<T>(rows: T[], key: (r: T) => RecurrenceKey, opts: { minMonths?: number } = {}): RecurrenceGroup<T>[] {
  const minMonths = opts.minMonths ?? MIN_OCCURRENCES
  const out: RecurrenceGroup<T>[] = []
  for (const items of groupByCounterparty(rows, key).values()) {
    const keys = items.map(key)
    const months = [...new Set(keys.map(k => monthIndex(monthOf(k.date))))].sort((a, b) => a - b)
    if (months.length < minMonths) continue
    const amounts = keys.map(k => k.amount)
    const typical = median(amounts)
    const stable = amounts.filter(a => Math.abs(a - typical) <= typical * AMOUNT_TOLERANCE).length
    if (stable < Math.ceil(amounts.length * 2 / 3)) continue
    // Many payments a month to one party (a grocer) is spending, not a recurring obligation
    if (items.length > months.length * 1.5) continue
    const gaps = months.slice(1).map((m, i) => m - months[i])
    const gap = gaps.length ? median(gaps) : 1
    const frequency = gap <= 1.5 ? 'monthly' : gap >= 2.5 && gap <= 3.5 ? 'quarterly' : null
    if (!frequency) continue
    const dates = keys.map(k => k.date).sort()
    out.push({
      items, direction: keys[0].direction, counterparty: keys[0].counterparty!, months, typicalAmount: typical, frequency,
      dayOfMonth: Math.round(median(keys.map(k => Number(k.date.slice(8, 10))))), firstSeen: dates[0], lastSeen: dates[dates.length - 1],
    })
  }
  return out
}
