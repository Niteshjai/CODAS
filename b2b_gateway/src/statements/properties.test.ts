// Property-based tests (fast-check, ADR 0014 Phase 6) for the three pieces of arithmetic a wrong answer in
// would silently corrupt every later result: balance continuity (the Phase 3 detector and the parser's own
// check), date parsing and amount parsing. Seeds are fixed, so a failure reproduces in CI and locally.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { balanceContinuity } from './integrity/detectors/balances.js'
import { continuity } from './parsing/parse.js'
import { parseMoney, parseBalance, dateKind, tryDate } from './parsing/fields.js'
import { parseDate } from '../ingest/normalise.js'
import type { IntegrityInput, IntegrityRow } from './integrity/types.js'
import type { ParsedRow } from './types.js'

const RUN = { seed: 20261209, numRuns: 200, endOnFailure: false } as const

// ---- balance continuity ----------------------------------------------------------------------------------------

interface Move { credit: boolean; paise: number }
const movesArb = fc.array(fc.record({ credit: fc.boolean(), paise: fc.integer({ min: 1, max: 5_000_000 }) }), { minLength: 4, maxLength: 40 })
const openingArb = fc.integer({ min: 0, max: 1_000_000_000 })

/** A consistent ledger: every row's balance is exactly the previous balance plus its credit minus its debit. */
function ledger(opening: number, moves: Move[]): { id: string; credit: number | null; debit: number | null; balance: number }[] {
  let bal = opening
  return moves.map((m, i) => {
    bal += m.credit ? m.paise : -m.paise
    return { id: `row${i}`, credit: m.credit ? m.paise : null, debit: m.credit ? null : m.paise, balance: bal }
  })
}
const integrityRows = (l: ReturnType<typeof ledger>): IntegrityRow[] => l.map((r, i) => ({
  id: r.id, date: '2026-04-01', debitPaise: r.debit, creditPaise: r.credit, balancePaise: r.balance, mode: 'OTHER', pageNo: 1, rowNo: i + 1,
  category: null, categoryGroup: null, classifiedBy: 'rules', flags: [], counterpartyHash: null, shape: null,
}))
const inputOf = (rows: IntegrityRow[]): IntegrityInput => ({
  rows, periodStart: null, periodEnd: null, openingBalancePaise: null, closingBalancePaise: null, bankId: 'generic', inputKind: 'csv',
  referenceTime: '2026-10-02T09:00:00Z', rejections: [], salaryGroups: null, pdf: null, extraHolidays: [],
})
const parsedRows = (l: ReturnType<typeof ledger>): ParsedRow[] => l.map((r, i) => ({
  pageNo: 1, rowNo: i + 1, transactionDate: '2026-04-01', valueDate: null, narration: 'x', debitPaise: r.debit, creditPaise: r.credit, balancePaise: r.balance,
  mode: 'OTHER', reference: null, rowConfidence: 1, warnings: [],
} as ParsedRow))

test('property: a consistent ledger has no balance break, in the detector and in the parser check', () => {
  fc.assert(fc.property(openingArb, movesArb, (opening, moves) => {
    const l = ledger(opening, moves)
    const out = balanceContinuity.run(inputOf(integrityRows(l)))
    assert.ok('signals' in out)
    assert.equal(out.signals.length, 0)
    const c = continuity(parsedRows(l), false)
    assert.equal(c.checked, l.length - 1)
    assert.equal(c.agree, c.checked)
  }), RUN)
})

test('property: one edited amount gives exactly one break, at that row, with the exact difference', () => {
  fc.assert(fc.property(openingArb, movesArb, fc.nat(), fc.integer({ min: 2, max: 900_000 }), (opening, moves, pick, delta) => {
    const l = ledger(opening, moves)
    const k = 1 + (pick % (l.length - 1))               // row 0 has no previous balance to check against
    const edited = l.map(r => ({ ...r }))
    if (edited[k].credit !== null) edited[k].credit! += delta; else edited[k].debit! += delta   // the amount changed, the printed balance did not
    const rows = integrityRows(edited)
    const out = balanceContinuity.run(inputOf(rows))
    assert.ok('signals' in out && out.signals.length === 1, 'exactly one signal')
    const ev = out.signals[0].evidence as { break_count: number; first_break: { row_id: string; expected_balance_paise: number; actual_balance_paise: number; difference_paise: number } }
    assert.equal(ev.break_count, 1)
    assert.equal(ev.first_break.row_id, `row${k}`)
    assert.equal(ev.first_break.actual_balance_paise, l[k].balance)
    assert.equal(Math.abs(ev.first_break.difference_paise), delta)
    assert.equal(out.signals[0].severity, 'medium')
    const c = continuity(parsedRows(edited), false)
    assert.deepEqual(c.disagreeing.map(r => r.rowNo), [k + 1])
  }), RUN)
})

test('property: a drift of one paise or less is never a break', () => {
  fc.assert(fc.property(openingArb, movesArb, fc.integer({ min: -1, max: 1 }), (opening, moves, drift) => {
    const l = ledger(opening, moves).map((r, i) => i === 0 ? r : { ...r, balance: r.balance + drift })
    // each balance drifts by the same amount from the start, so the pairwise difference is zero; only the first pair sees the drift
    const out = balanceContinuity.run(inputOf(integrityRows(l)))
    assert.ok('signals' in out)
    assert.equal(out.signals.length, 0)
  }), RUN)
})

test('property: newest-first input is read as the mirror image (the parser check agrees in reverse)', () => {
  fc.assert(fc.property(openingArb, movesArb, (opening, moves) => {
    const rev = parsedRows(ledger(opening, moves)).reverse()
    const c = continuity(rev, true)
    assert.equal(c.agree, c.checked)
  }), RUN)
})

// ---- dates -----------------------------------------------------------------------------------------------------

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const iso = (y: number, m: number, d: number) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`
const validDate = fc.integer({ min: 2000, max: 2099 }).chain(y => fc.integer({ min: 1, max: 12 }).chain(m => fc.integer({ min: 1, max: daysIn(y, m) }).map(d => ({ y, m, d }))))
const caseOf = (s: string, mode: number) => mode === 0 ? s : mode === 1 ? s.toUpperCase() : s.toLowerCase()

const FORMATS: { name: string; fmt: (p: { y: number; m: number; d: number }, c: number) => string }[] = [
  { name: 'DD-MM-YYYY', fmt: ({ y, m, d }) => `${pad(d)}-${pad(m)}-${pad(y, 4)}` },
  { name: 'DD/MM/YYYY', fmt: ({ y, m, d }) => `${pad(d)}/${pad(m)}/${pad(y, 4)}` },
  { name: 'DD.MM.YYYY', fmt: ({ y, m, d }) => `${pad(d)}.${pad(m)}.${pad(y, 4)}` },
  { name: 'D/M/YYYY', fmt: ({ y, m, d }) => `${d}/${m}/${y}` },
  { name: 'DD/MM/YY', fmt: ({ y, m, d }) => `${pad(d)}/${pad(m)}/${pad(y % 100)}` },
  { name: 'DD-MM-YY', fmt: ({ y, m, d }) => `${pad(d)}-${pad(m)}-${pad(y % 100)}` },
  { name: 'DD-Mon-YYYY', fmt: ({ y, m, d }, c) => `${pad(d)}-${caseOf(MON[m - 1], c)}-${y}` },
  { name: 'DD Mon YYYY', fmt: ({ y, m, d }, c) => `${d} ${caseOf(MON[m - 1], c)} ${y}` },
  { name: 'DD-Mon-YY', fmt: ({ y, m, d }, c) => `${pad(d)}-${caseOf(MON[m - 1], c)}-${pad(y % 100)}` },
  { name: 'YYYY-MM-DD', fmt: ({ y, m, d }) => iso(y, m, d) },
]

test('property: every supported date format round-trips to the ISO date', () => {
  for (const f of FORMATS) {
    fc.assert(fc.property(validDate, fc.integer({ min: 0, max: 2 }), fc.constantFrom('', ' ', '  '), (p, c, ws) => {
      const text = `${ws}${f.fmt(p, c)}${ws}`
      assert.equal(parseDate(text), iso(p.y, p.m, p.d), `${f.name}: ${text}`)
      // a real date is never 'invalid' or 'not_date'; the future-date range check depends on today, so only past years assert 'date'
      assert.ok(['date', 'out_of_range'].includes(dateKind(text)), f.name)
      if (p.y <= 2024) assert.equal(dateKind(text), 'date', f.name)
    }), { ...RUN, numRuns: 100 })
  }
})

test('property: an impossible date is rejected in every format and never shifted to a neighbouring day', () => {
  const impossible = fc.integer({ min: 2000, max: 2099 }).chain(y => fc.integer({ min: 1, max: 12 }).chain(m => fc.integer({ min: daysIn(y, m) + 1, max: 39 }).map(d => ({ y, m, d }))))
  for (const f of FORMATS) {
    fc.assert(fc.property(impossible, fc.integer({ min: 0, max: 2 }), (p, c) => {
      const text = f.fmt(p, c)
      assert.throws(() => parseDate(text), /INVALID_DATE/, `${f.name}: ${text}`)
      assert.equal(tryDate(text), null)
      assert.equal(dateKind(text), 'invalid')
    }), { ...RUN, numRuns: 80 })
  }
  // month 0 or above 12, day 0
  for (const text of ['15-00-2026', '15-13-2026', '00-05-2026', '31/04/2026', '29/02/2027', '30/02/2024', '2026-02-30', '2026-13-01', '32-01-2026']) {
    assert.throws(() => parseDate(text), /INVALID_DATE/, text)
  }
  assert.equal(parseDate('29/02/2028'), '2028-02-29', 'a real leap day is accepted')
})

test('property: text that is not a date is never read as one', () => {
  fc.assert(fc.property(fc.string({ maxLength: 24 }).filter(s => !/\d/.test(s)), s => {
    assert.throws(() => parseDate(s))
    assert.equal(tryDate(s), null)
  }), RUN)
})

// ---- amounts ---------------------------------------------------------------------------------------------------

function grouped(n: number, style: 'indian' | 'western' | 'plain'): string {
  const rupees = Math.floor(n / 100)
  const frac = pad(n % 100)
  const digits = String(rupees)
  if (style === 'plain') return `${digits}.${frac}`
  if (style === 'western') return `${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`
  if (digits.length <= 3) return `${digits}.${frac}`
  const head = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')
  return `${head},${digits.slice(-3)}.${frac}`
}
const paiseArb = fc.integer({ min: 1, max: 99_999_999_999 })
const styleArb = fc.constantFrom('indian', 'western', 'plain') as fc.Arbitrary<'indian' | 'western' | 'plain'>

test('property: formatted amounts (Indian or western commas, currency prefix) parse back to the exact paise', () => {
  fc.assert(fc.property(paiseArb, styleArb, fc.constantFrom('', 'Rs. ', 'Rs.', 'INR ', '₹'), (paise, style, prefix) => {
    const m = parseMoney(`${prefix}${grouped(paise, style)}`)
    assert.ok(m)
    assert.equal(m.paise, paise)
    assert.equal(m.suffix, null)
    assert.equal(m.negative, false)
  }), RUN)
})

test('property: a Dr / Cr suffix is reported and signs a balance; brackets and a minus sign mean overdrawn', () => {
  fc.assert(fc.property(paiseArb, styleArb, fc.constantFrom('Dr', 'Cr', 'DR', 'cr', 'Dr.', 'Cr.'), fc.constantFrom('', ' '), (paise, style, suffix, sp) => {
    const text = `${grouped(paise, style)}${sp}${suffix}`
    const m = parseMoney(text)
    assert.ok(m)
    assert.equal(m.paise, paise)
    assert.equal(m.suffix, suffix.slice(0, 2).toLowerCase())
    assert.equal(parseBalance(text), m.suffix === 'dr' ? -paise : paise)
  }), RUN)
  fc.assert(fc.property(paiseArb, styleArb, (paise, style) => {
    assert.equal(parseBalance(`(${grouped(paise, style)})`), -paise)
    assert.equal(parseBalance(`-${grouped(paise, style)}`), -paise)
  }), RUN)
})

test('property: text that is not an amount is rejected, never read as a number', () => {
  const junk = fc.oneof(
    fc.string({ minLength: 1, maxLength: 12 }).filter(s => !/\d/.test(s) && !/^(?:-+|–|—|nil|n\/a|na|\.|)$/i.test(s.trim())),
    fc.tuple(fc.integer({ min: 0, max: 999 }), fc.integer({ min: 0, max: 99 }), fc.integer({ min: 0, max: 99 })).map(([a, b, c]) => `${a}.${b}.${c}`),
    fc.integer({ min: 1, max: 9999 }).map(n => `${n}x`),
  )
  fc.assert(fc.property(junk, s => { assert.throws(() => parseMoney(s), /INVALID_AMOUNT/, s) }), RUN)
})
