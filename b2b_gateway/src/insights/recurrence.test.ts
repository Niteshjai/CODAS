// The recurrence helpers shared by the cashflow insight and the statement analysis.
import test from 'node:test'
import assert from 'node:assert/strict'
import { findRecurringGroups, groupByCounterparty, median, monthIndex } from './recurrence.js'

interface R { date: string; direction: 'credit' | 'debit'; amount: number; cp: string | null }
const key = (r: R) => ({ date: r.date, direction: r.direction, amount: r.amount, counterparty: r.cp })
const monthly = (cp: string, amounts: number[], day = '05', start = 0): R[] => amounts.map((amount, i) => ({ date: `2026-${String(1 + start + i).padStart(2, '0')}-${day}`, direction: 'debit', amount, cp }))

test('a payment that repeats in three or more months with a stable amount is recurring (monthly)', () => {
  const g = findRecurringGroups(monthly('emi', [100, 100, 105, 98]), key)
  assert.equal(g.length, 1)
  assert.equal(g[0].frequency, 'monthly')
  assert.equal(g[0].typicalAmount, 100)
  assert.equal(g[0].dayOfMonth, 5)
  assert.equal(g[0].months.length, 4)
  assert.equal(g[0].firstSeen, '2026-01-05')
  assert.equal(g[0].lastSeen, '2026-04-05')
})

test('quarterly, and the thresholds: two months is not enough unless minMonths says so; unstable amounts and many payments a month are not recurring', () => {
  const q = [0, 3, 6].map(i => ({ date: `2026-${String(1 + i).padStart(2, '0')}-10`, direction: 'debit' as const, amount: 500, cp: 'ins' }))
  assert.equal(findRecurringGroups(q, key)[0].frequency, 'quarterly')
  assert.equal(findRecurringGroups(monthly('x', [100, 100]), key).length, 0)
  assert.equal(findRecurringGroups(monthly('x', [100, 100]), key, { minMonths: 2 }).length, 1)
  assert.equal(findRecurringGroups(monthly('x', [100, 300, 90, 700]), key).length, 0, 'amounts not within 20%')
  const grocer = ['01', '08', '15', '22', '28'].flatMap(d => [0, 1, 2].map(m => ({ date: `2026-0${1 + m}-${d}`, direction: 'debit' as const, amount: 100, cp: 'grocer' })))
  assert.equal(findRecurringGroups(grocer, key).length, 0, 'five payments a month is spending, not an obligation')
})

test('grouping is by direction and counterparty; rows without a counterparty never recur', () => {
  const rows: R[] = [...monthly('a', [1, 1, 1]), ...monthly('a', [1, 1, 1]).map(r => ({ ...r, direction: 'credit' as const })), ...monthly('', [1, 1, 1]).map(r => ({ ...r, cp: null }))]
  assert.equal(groupByCounterparty(rows, key).size, 2)
  assert.equal(findRecurringGroups(rows, key).length, 2)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
  assert.equal(monthIndex('2026-03'), 2026 * 12 + 2)
})
