// Cashflow from stored, already-categorised transactions (no narrations exist to return).
// Pure: the route loads the window's rows and passes them here.
//
//   * monthly totals per group (income, other inflows, obligations, spending, other outflows);
//   * per-category totals and averages;
//   * recurring payments and recurring income, detected by counterparty (a keyed hash of a
//     digit-free narration token), amount stability and spacing.
// Averages use full months only: the current month, and a first month the data starts part-way
// through, are marked partial and left out of averages.

export interface TxnRow {
  booked_on: string           // YYYY-MM-DD
  direction: 'credit' | 'debit'
  amount: string | number
  category: string
  counterparty_hash: string | null
}

export type Group = 'income' | 'otherInflows' | 'obligations' | 'spending' | 'otherOutflows'
export const GROUPS: Record<Group, { direction: 'credit' | 'debit'; categories: readonly string[] }> = {
  income: { direction: 'credit', categories: ['salary', 'pension', 'business_income', 'interest', 'dividend', 'rental_income', 'remittance', 'government_benefit', 'agri_produce_sale', 'other_income'] },
  otherInflows: { direction: 'credit', categories: ['transfer_in', 'refund', 'loan_disbursal', 'investment_redemption', 'cash_deposit'] },
  obligations: { direction: 'debit', categories: ['emi', 'rent', 'insurance_premium', 'credit_card_payment', 'mandate_debit'] },
  spending: { direction: 'debit', categories: ['utilities', 'food', 'shopping', 'travel', 'fees_charges', 'tax', 'other_expense'] },
  otherOutflows: { direction: 'debit', categories: ['transfer_out', 'investment', 'cash_withdrawal'] },
}
const GROUP_NAMES = Object.keys(GROUPS) as Group[]

export function groupOf(direction: string, category: string): Group {
  for (const g of GROUP_NAMES) if (GROUPS[g].direction === direction && GROUPS[g].categories.includes(category)) return g
  return direction === 'credit' ? 'otherInflows' : 'otherOutflows'
}

const round2 = (n: number) => Math.round(n * 100) / 100
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const monthOf = (d: string) => d.slice(0, 7)
const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1

export interface MonthTotals { month: string; partial: boolean; transactions: number; income: number; otherInflows: number; obligations: number; spending: number; otherOutflows: number; net: number }
export interface Recurring {
  ref: string
  category: string
  kind: 'obligation' | 'regular_payment' | 'income'
  frequency: 'monthly' | 'quarterly'
  typicalAmount: number
  dayOfMonth: number
  occurrences: number
  firstSeen: string
  lastSeen: string
  active: boolean
}
export interface Cashflow {
  period: { from: string; to: string; months: number; fullMonths: number; firstTransaction: string | null; lastTransaction: string | null }
  monthly: MonthTotals[]
  categories: { category: string; group: Group; direction: string; total: number; monthlyAverage: number; monthsPresent: number }[]
  summary: {
    averageMonthlyIncome: number; averageMonthlyObligations: number; averageMonthlySpending: number; averageMonthlyNet: number
    monthsWithIncome: number
    /** Coefficient of variation of monthly income over full months (lower is steadier); null with fewer than 3 full months. */
    incomeVariability: number | null
  }
  recurring: { obligations: Recurring[]; income: Recurring[] }
}

const OBLIGATION_CATEGORIES = new Set(GROUPS.obligations.categories)
const AMOUNT_TOLERANCE = 0.2
const MIN_OCCURRENCES = 3

function detectRecurring(rows: TxnRow[], windowEnd: string): Recurring[] {
  const groups = new Map<string, TxnRow[]>()
  for (const r of rows) {
    if (!r.counterparty_hash) continue
    const key = `${r.direction}|${r.counterparty_hash}`
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const out: Recurring[] = []
  for (const txns of groups.values()) {
    const months = [...new Set(txns.map(t => monthIndex(monthOf(t.booked_on))))].sort((a, b) => a - b)
    if (months.length < MIN_OCCURRENCES) continue
    const amounts = txns.map(t => Number(t.amount))
    const typical = median(amounts)
    const stable = amounts.filter(a => Math.abs(a - typical) <= typical * AMOUNT_TOLERANCE).length
    if (stable < Math.ceil(amounts.length * 2 / 3)) continue
    // Many payments a month to one party (a grocer) is spending, not a recurring obligation
    if (txns.length > months.length * 1.5) continue
    const gaps = months.slice(1).map((m, i) => m - months[i])
    const gap = median(gaps)
    const frequency = gap <= 1.5 ? 'monthly' : gap >= 2.5 && gap <= 3.5 ? 'quarterly' : null
    if (!frequency) continue
    const dates = txns.map(t => t.booked_on).sort()
    const categories = txns.map(t => t.category)
    const category = [...new Set(categories)].sort((a, b) => categories.filter(c => c === b).length - categories.filter(c => c === a).length)[0]
    const direction = txns[0].direction
    const lastMonth = monthIndex(monthOf(dates[dates.length - 1]))
    out.push({
      ref: txns[0].counterparty_hash!.slice(0, 16),
      category,
      kind: direction === 'credit' ? 'income' : OBLIGATION_CATEGORIES.has(category) ? 'obligation' : 'regular_payment',
      frequency,
      typicalAmount: round2(typical),
      dayOfMonth: Math.round(median(txns.map(t => Number(t.booked_on.slice(8, 10))))),
      occurrences: txns.length,
      firstSeen: dates[0],
      lastSeen: dates[dates.length - 1],
      active: monthIndex(monthOf(windowEnd)) - lastMonth <= (frequency === 'monthly' ? 1 : 3),
    })
  }
  return out.sort((a, b) => b.typicalAmount - a.typicalAmount)
}

export function computeCashflow(rows: TxnRow[], opts: { months: number; today: string }): Cashflow {
  const sorted = [...rows].sort((a, b) => (a.booked_on < b.booked_on ? -1 : a.booked_on > b.booked_on ? 1 : 0))
  const first = sorted[0]?.booked_on ?? null
  const last = sorted[sorted.length - 1]?.booked_on ?? null
  if (!first || !last) {
    return {
      period: { from: monthOf(opts.today), to: monthOf(opts.today), months: 0, fullMonths: 0, firstTransaction: null, lastTransaction: null },
      monthly: [], categories: [],
      summary: { averageMonthlyIncome: 0, averageMonthlyObligations: 0, averageMonthlySpending: 0, averageMonthlyNet: 0, monthsWithIncome: 0, incomeVariability: null },
      recurring: { obligations: [], income: [] },
    }
  }
  // The window ends at the latest transaction's month and spans at most opts.months months
  const endIdx = monthIndex(monthOf(last))
  const startIdx = Math.max(monthIndex(monthOf(first)), endIdx - opts.months + 1)
  const label = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`
  const inWindow = sorted.filter(r => monthIndex(monthOf(r.booked_on)) >= startIdx)
  const windowFirst = inWindow[0].booked_on

  const monthly: MonthTotals[] = []
  for (let i = startIdx; i <= endIdx; i++) {
    const m = label(i)
    const partial = m === monthOf(opts.today) || (m === monthOf(windowFirst) && Number(windowFirst.slice(8, 10)) > 7 && windowFirst === first)
    monthly.push({ month: m, partial, transactions: 0, income: 0, otherInflows: 0, obligations: 0, spending: 0, otherOutflows: 0, net: 0 })
  }
  const byMonth = new Map(monthly.map(m => [m.month, m]))
  const cats = new Map<string, { group: Group; direction: string; total: number; months: Set<string> }>()
  for (const r of inWindow) {
    const m = byMonth.get(monthOf(r.booked_on))!
    const g = groupOf(r.direction, r.category)
    const amount = Number(r.amount)
    m[g] += amount
    m.transactions++
    const c = cats.get(r.category) ?? { group: g, direction: r.direction, total: 0, months: new Set<string>() }
    c.total += amount
    c.months.add(m.month)
    cats.set(r.category, c)
  }
  for (const m of monthly) {
    for (const g of GROUP_NAMES) m[g] = round2(m[g])
    m.net = round2(m.income - m.obligations - m.spending)
  }

  const full = monthly.filter(m => !m.partial)
  const avg = (f: (m: MonthTotals) => number) => (full.length ? round2(full.reduce((s, m) => s + f(m), 0) / full.length) : 0)
  const incomes = full.map(m => m.income)
  const mean = incomes.length ? incomes.reduce((a, b) => a + b, 0) / incomes.length : 0
  const sd = incomes.length ? Math.sqrt(incomes.reduce((s, x) => s + (x - mean) ** 2, 0) / incomes.length) : 0
  const recurring = detectRecurring(inWindow, last)

  return {
    period: { from: label(startIdx), to: label(endIdx), months: monthly.length, fullMonths: full.length, firstTransaction: windowFirst, lastTransaction: last },
    monthly,
    categories: [...cats].map(([category, c]) => ({
      category, group: c.group, direction: c.direction, total: round2(c.total),
      monthlyAverage: round2(c.total / Math.max(1, monthly.length)), monthsPresent: c.months.size,
    })).sort((a, b) => b.total - a.total),
    summary: {
      averageMonthlyIncome: avg(m => m.income),
      averageMonthlyObligations: avg(m => m.obligations),
      averageMonthlySpending: avg(m => m.spending),
      averageMonthlyNet: avg(m => m.net),
      monthsWithIncome: monthly.filter(m => m.income > 0).length,
      incomeVariability: full.length >= 3 && mean > 0 ? Math.round((sd / mean) * 1000) / 1000 : null,
    },
    recurring: {
      obligations: recurring.filter(r => r.kind !== 'income'),
      income: recurring.filter(r => r.kind === 'income'),
    },
  }
}
