// Cashflow from stored, already-categorised transactions (no narrations exist to return).
// Pure: the route loads the window's rows and passes them here.
//
//   * monthly totals per group (income, other inflows, obligations, spending, other outflows);
//   * per-category totals and averages;
//   * recurring payments and recurring income, detected by counterparty (a keyed hash of a
//     digit-free narration token), amount stability and spacing.
// Recurrence detection lives in ./recurrence.ts (shared with the bank statement analysis).
// Averages use full months only: the current month, and a first month the data starts part-way
// through, are marked partial and left out of averages.

import { findRecurringGroups, monthIndex, monthOf, round2 } from './recurrence.js'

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

function detectRecurring(rows: TxnRow[], windowEnd: string): Recurring[] {
  const out: Recurring[] = []
  for (const g of findRecurringGroups(rows, r => ({ date: r.booked_on, direction: r.direction, amount: Number(r.amount), counterparty: r.counterparty_hash }))) {
    const categories = g.items.map(t => t.category)
    const category = [...new Set(categories)].sort((a, b) => categories.filter(c => c === b).length - categories.filter(c => c === a).length)[0]
    const lastMonth = monthIndex(monthOf(g.lastSeen))
    out.push({
      ref: g.counterparty.slice(0, 16),
      category,
      kind: g.direction === 'credit' ? 'income' : OBLIGATION_CATEGORIES.has(category) ? 'obligation' : 'regular_payment',
      frequency: g.frequency,
      typicalAmount: round2(g.typicalAmount),
      dayOfMonth: g.dayOfMonth,
      occurrences: g.items.length,
      firstSeen: g.firstSeen,
      lastSeen: g.lastSeen,
      active: monthIndex(monthOf(windowEnd)) - lastMonth <= (g.frequency === 'monthly' ? 1 : 3),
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
