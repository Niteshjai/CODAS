import { Rng } from './rng.js'
import type { FileKind, LayoutId, PdfVariants, ScriptedRow } from './statementFiles.js'
import type { PersonaKind } from './statementPersonas.js'

// The labelled synthetic test set for the document-integrity signals (ADR 0014, Phase 3).
//
// Clean statements, and one variant per injected anomaly. Each case carries `expected`: the signal codes
// the detectors SHOULD raise, written down from how the anomaly was injected (including its unavoidable
// side effects: an edited amount breaks the balance chain AND the totals), never read back from the
// detectors. The evaluator (src/statements/integrity/evaluate.ts) scores the detectors against it.
//
// EVERYTHING is invented: the fictional banks, people and employers, the amounts. The set was built by
// the same people who tuned the thresholds, on a handful of seeds: it measures whether a detector does
// what it was written to do, NOT how it performs on real statements (TODO(verify with real sample)).

export interface CaseRow extends ScriptedRow { kind: PersonaKind }

export interface IntegrityCase {
  id: string
  group: 'clean' | 'benign' | 'data' | 'pdf'
  description: string
  layout: LayoutId
  fileKind: Extract<FileKind, 'csv' | 'xlsx' | 'pdf'>
  seed: string
  openingPaise: number
  rows: CaseRow[]
  pdf?: PdfVariants
  /** The statement's "upload time" for this case (ISO 8601) */
  referenceTime: string
  rowsPerPage?: number
  /** Signal codes that should be raised. Empty for clean statements. */
  expected: string[]
}

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const MONTHS = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']
const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate()
const at = (m: string, d: number) => `${m}-${String(Math.min(d, lastDay(m))).padStart(2, '0')}`
const paise = (rupees: number, extra = 0) => rupees * 100 + extra

const REFERENCE = '2026-10-02T09:00:00Z'
const OPENING = paise(150_000)

/** Computed running balance of the rows (printed balances are not consulted). */
export function balancesOf(openingPaise: number, rows: ScriptedRow[]): number[] {
  let b = openingPaise
  return rows.map(r => (b += (r.creditPaise ?? 0) - (r.debitPaise ?? 0)))
}
const printAll = (rows: CaseRow[], opening: number): CaseRow[] => { const b = balancesOf(opening, rows); return rows.map((r, i) => ({ ...r, printedBalancePaise: b[i] })) }
const clone = (rows: CaseRow[]): CaseRow[] => rows.map(r => ({ ...r }))
const byDate = (rows: CaseRow[]): CaseRow[] => rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r.date < b.r.date ? -1 : a.r.date > b.r.date ? 1 : a.i - b.i)).map(x => x.r)

/**
 * A clean salaried customer, April to September 2026, as a fictional bank's statement engine writes it:
 * salary that varies a little in amount and day (as real payroll does), rent, EMI, SIP, insurance, card
 * bill, groceries and other UPI spending, ATM cash, interest, a few family transfers, one cash deposit,
 * one weekday cheque credit. Nothing in it is meant to raise a signal.
 */
export function cleanRows(seed: string, o: { family?: boolean } = {}): CaseRow[] {
  const family = o.family ?? true
  const r = new Rng(`integrity-clean:${seed}`)
  const rows: CaseRow[] = []
  const add = (kind: PersonaKind, date: string, narration: string, dir: 'credit' | 'debit', amountPaise: number, mode: ScriptedRow['mode'], reference?: string) =>
    rows.push({ kind, date, narration, mode, ...(dir === 'credit' ? { creditPaise: amountPaise } : { debitPaise: amountPaise }), reference: reference ?? null })
  MONTHS.forEach((m, i) => {
    const mon = MON[Number(m.slice(5, 7)) - 1]
    add('salary', at(m, 1 + r.int(0, 2)), `NEFT-BLUEHILL SYSTEMS PVT LTD-SALARY ${mon}-${r.digits(12)}`, 'credit', paise(62_000 + r.int(-900, 1400)), 'NEFT')
    add('rent_out', at(m, 5), `UPI-RAVI KUMAR-RENT ${mon}-${r.digits(12)}`, 'debit', paise(18_000), 'UPI')
    add('emi', at(m, 7), `ACH D- HDFC HOME LOAN EMI-${r.digits(10)}`, 'debit', paise(14_500), 'NACH')
    add('sip', at(m, 10), `ACH D- NIPPON MUTUAL FUND SIP-${r.digits(10)}`, 'debit', paise(5_000), 'NACH')
    add('insurance', at(m, 12), `NACH DR LIC PREMIUM ${r.digits(8)}`, 'debit', paise(2_100), 'NACH')
    add('cc_bill', at(m, 20), `NEFT-HDFC CREDIT CARD PAYMENT-${r.digits(10)}`, 'debit', paise(8_000), 'NEFT')
    add('atm', at(m, 14), `ATM WDL MG ROAD ${r.digits(4)}`, 'debit', paise(5_000), 'ATM')
    for (let k = 0; k < 9; k++) add('grocery', at(m, 2 + k * 3 + r.int(0, 1)), `UPI-${r.pick(['BIGBASKET', 'SWIGGY', 'ZOMATO', 'CHAI POINT', 'BLUE MART'])}-${r.digits(12)}-PAYMENT`, 'debit', paise(r.int(180, 2600), r.int(1, 99)), 'UPI')
    if (family) add('gig_credit', at(m, 4 + r.int(0, 20)), `IMPS-ANITA SHARMA-FAMILY SUPPORT-${r.digits(10)}`, 'credit', paise(r.int(3000, 9400), r.int(1, 99)), 'IMPS')
    add('interest', at(m, 28), 'INT PD SB INTEREST', 'credit', paise(200 + i * 12, r.int(1, 99)), 'OTHER')
  })
  add('refund', '2026-05-22', `UPI-REFUND AMAZON ORDER-${r.digits(12)}`, 'credit', paise(1_299), 'UPI')
  add('cash_deposit', '2026-05-15', `CASH DEPOSIT CDM ${r.digits(6)}`, 'credit', paise(15_000), 'OTHER')
  if (family) add('cheque_credit', '2026-06-09', `CHQ DEP CLG ${r.digits(6)} BHARAT TRADERS`, 'credit', paise(22_450, 50), 'CHEQUE', r.digits(6))
  return byDate(rows)
}

const sequential = (kind: PersonaKind, r: Rng, date: string, narration: (r: Rng) => string, dir: 'credit' | 'debit', amountPaise: number, mode: ScriptedRow['mode']): CaseRow =>
  ({ kind, date, narration: narration(r), mode, ...(dir === 'credit' ? { creditPaise: amountPaise } : { debitPaise: amountPaise }), reference: null })

export function buildIntegritySet(): IntegrityCase[] {
  const cases: IntegrityCase[] = []
  const base = (id: string, group: IntegrityCase['group'], description: string, o: Partial<IntegrityCase> & { rows: CaseRow[]; expected: string[] }): void => {
    cases.push({ id, group, description, layout: 'zenith', fileKind: 'csv', seed: id, openingPaise: OPENING, referenceTime: REFERENCE, ...o })
  }

  // ---- clean statements (nothing should be raised) ---------------------------------------------
  const clean: { id: string; layout: LayoutId; fileKind: IntegrityCase['fileKind']; seed: string }[] = [
    { id: 'clean_csv_zenith', layout: 'zenith', fileKind: 'csv', seed: 'a1' }, { id: 'clean_csv_saffron', layout: 'saffron', fileKind: 'csv', seed: 'a2' },
    { id: 'clean_csv_deccan', layout: 'deccan', fileKind: 'csv', seed: 'a3' }, { id: 'clean_xlsx_konkan', layout: 'konkan', fileKind: 'xlsx', seed: 'a4' },
    { id: 'clean_xlsx_indus', layout: 'indus_coop', fileKind: 'xlsx', seed: 'a5' }, { id: 'clean_pdf_saffron', layout: 'saffron', fileKind: 'pdf', seed: 'a6' },
    { id: 'clean_pdf_deccan', layout: 'deccan', fileKind: 'pdf', seed: 'a7' }, { id: 'clean_pdf_zenith', layout: 'zenith', fileKind: 'pdf', seed: 'a8' },
  ]
  for (const c of clean) base(c.id, 'clean', `Clean statement (${c.layout}, ${c.fileKind})`, { layout: c.layout, fileKind: c.fileKind, seed: c.seed, rows: cleanRows(c.seed), expected: [] })

  // ---- benign look-alikes (nothing should be raised): things that resemble an anomaly but are ordinary ---------
  {
    const rows = clone(cleanRows('b1'))
    rows.forEach(x => { if (x.kind === 'salary') x.creditPaise = paise(62_000) })          // a fixed salary (identical to the paise) on varying days
    base('benign_fixed_salary_varying_day', 'benign', 'Salary is a fixed amount but arrives on different days (weekends)', { rows, expected: [] })
  }
  {
    const rows = clone(cleanRows('b2'))
    const i = rows.findIndex(x => x.kind === 'salary' && x.date.startsWith('2026-07'))
    rows[i].creditPaise = Math.round(rows[i].creditPaise! * 1.3)                            // a modest bonus month
    const r = new Rng('b2')
    rows.push(sequential('gig_credit', r, '2026-08-23', x => `UPI-ASHA NAIR-GIFT-${x.digits(12)}`, 'credit', paise(11_000), 'UPI'))   // a round credit on a Sunday, by UPI (not a cheque)
    base('benign_bonus_and_sunday_upi', 'benign', 'A 1.3 times salary month and a round UPI credit on a Sunday', { rows: byDate(rows), expected: [] })
  }

  // ---- data-level anomalies --------------------------------------------------------------------
  const B = cleanRows('base')
  const kindIdx = (rows: CaseRow[], kind: PersonaKind, nth = 0) => rows.map((r, i) => ({ r, i })).filter(x => x.r.kind === kind)[nth].i

  { // a balance printed wrongly on one row
    const rows = printAll(clone(B), OPENING)
    rows[80].printedBalancePaise! += paise(25_000)
    base('broken_balance', 'data', 'One row prints a balance that does not follow from the amounts', { rows, expected: ['BALANCE_CONTINUITY_BREAK'] })
  }
  { // an amount edited, the printed balances left as they were
    const rows = printAll(clone(B), OPENING)
    const i = kindIdx(rows, 'rent_out', 3)
    rows[i].debitPaise = paise(8_000)
    base('edited_amount', 'data', 'One debit amount was lowered, the balances were not recomputed', { rows, expected: ['BALANCE_CONTINUITY_BREAK', 'TOTALS_MISMATCH'] })
  }
  { // a block of rows (a page) repeated, with its printed balances
    const printed = printAll(clone(B), OPENING)
    const rows = [...printed.slice(0, 60), ...printed.slice(40, 60).map(r => ({ ...r })), ...printed.slice(60)]
    base('duplicated_page', 'data', 'A block of 20 rows is repeated', { rows, expected: ['BALANCE_CONTINUITY_BREAK', 'DUPLICATE_ROW_RUN', 'DATE_ORDER_VIOLATION', 'TOTALS_MISMATCH'] })
  }
  { // one salary credit inflated
    const rows = clone(B)
    const i = kindIdx(rows, 'salary', 3)
    rows[i].creditPaise = Math.round(rows[i].creditPaise! * 2.6)
    base('salary_inflated', 'data', 'One salary credit is 2.6 times the others', { rows, expected: ['SALARY_AMOUNT_SPIKE'] })
  }
  { // salary identical to the paise and on the same day
    const rows = clone(B)
    rows.forEach(r => { if (r.kind === 'salary') { r.creditPaise = paise(62_000); r.date = `${r.date.slice(0, 8)}01` } })
    base('salary_too_regular', 'data', 'Salary is exactly the same amount on the 1st of every month', { rows: byDate(rows), expected: ['SALARY_TOO_REGULAR'] })
  }
  { // credits followed by near-equal debits to the same counterparty
    const r = new Rng('rt')
    const extra: CaseRow[] = []
    for (const [d1, d2, a, b] of [['2026-07-10', '2026-07-11', 120_000, 119_000], ['2026-08-12', '2026-08-13', 80_000, 79_200], ['2026-09-09', '2026-09-10', 150_000, 148_500]] as const) {
      extra.push(sequential('round_trip_in', r, d1, x => `IMPS-KIRAN TRADERS-FUND TRANSFER-${x.digits(10)}`, 'credit', paise(a), 'IMPS'))
      extra.push(sequential('round_trip_out', r, d2, x => `IMPS-KIRAN TRADERS-FUND TRANSFER-${x.digits(10)}`, 'debit', paise(b), 'IMPS'))
    }
    base('round_tripping', 'data', 'Three credits are each followed within a day by a near-equal debit to the same counterparty', { rows: byDate([...clone(B), ...extra]), expected: ['ROUND_TRIP_PAIR'] })
  }
  { // money circulating among two counterparties
    const r = new Rng('circ')
    const extra: CaseRow[] = []
    const A = (x: Rng) => `IMPS-DEEPAK ENTERPRISES-INVOICE-${x.digits(10)}`
    const Bn = (x: Rng) => `IMPS-MEHTA AND SONS-INVOICE-${x.digits(10)}`
    for (const m of ['2026-06', '2026-07', '2026-08']) {
      extra.push(sequential('round_trip_in', r, at(m, 3), A, 'credit', paise(200_000), 'IMPS'))
      extra.push(sequential('round_trip_out', r, at(m, 9), Bn, 'debit', paise(192_000), 'IMPS'))
      extra.push(sequential('round_trip_in', r, at(m, 15), Bn, 'credit', paise(190_000), 'IMPS'))
      extra.push(sequential('round_trip_out', r, at(m, 21), A, 'debit', paise(185_000), 'IMPS'))
    }
    base('circular_flow', 'data', 'Two counterparties both send and receive about the same totals, alternating', { rows: byDate([...clone(B), ...extra]), expected: ['CIRCULAR_FLOW'] })
  }
  { // large credits in the last week
    const r = new Rng('wd')
    const extra = [['2026-09-25', 143_217, 17], ['2026-09-26', 96_418, 3], ['2026-09-28', 128_905, 91], ['2026-09-29', 77_331, 40]].map(([d, a, c]) =>
      sequential('large_credit', r, d as string, x => `UPI-${x.pick(['NOVA CRAFTS', 'GREENLEAF', 'SKYLINE AGENCY', 'PRIME OPTICS'])}-PAYMENT FOR INVOICE-${x.digits(12)}`, 'credit', paise(a as number, c as number), 'UPI'))
    base('window_dressing', 'data', 'Four large non-salary credits in the last week of the statement', { rows: byDate([...clone(B), ...extra]), expected: ['INCOME_SPIKE_BEFORE_END'] })
  }
  { // cash deposits before the (upload) reference
    const r = new Rng('cash')
    const extra = [['2026-09-03', 60_000], ['2026-09-10', 45_000], ['2026-09-15', 70_000]].map(([d, a]) => sequential('cash_deposit', r, d as string, x => `CASH DEPOSIT CDM ${x.digits(6)}`, 'credit', paise(a as number), 'OTHER'))
    base('cash_surge', 'data', 'Three cash deposits totalling Rs 1,75,000 in the month before the upload', { rows: byDate([...clone(B), ...extra]), expected: ['CASH_DEPOSIT_SURGE'] })
  }
  { // rows dated earlier than the rows before them
    const rows = clone(B)
    for (const i of [40, 65, 90]) rows[i].date = rows[i - 25].date
    base('date_disorder', 'data', 'Three rows are dated about a month earlier than the rows before them', { rows, expected: ['DATE_ORDER_VIOLATION'] })
  }
  base('future_date', 'data', 'The statement was "uploaded" before its last rows were dated', { rows: clone(B), referenceTime: '2026-09-26T09:00:00Z', expected: ['DATE_AFTER_UPLOAD'] })
  { // a date that does not exist
    const rows = printAll(clone(B), OPENING)
    rows[kindIdx(rows, 'grocery', 50)].date = '2026-06-31'
    base('impossible_date', 'data', 'One row carries 31 June', { rows, expected: ['DATE_IMPOSSIBLE', 'BALANCE_CONTINUITY_BREAK', 'TOTALS_MISMATCH'] })
  }
  { // cheque credits on a Sunday and on the second Saturday
    const r = new Rng('chq')
    const extra = [['2026-06-14', 31_275, 50], ['2026-07-11', 18_940, 25]].map(([d, a, c]) => sequential('cheque_credit', r, d as string, x => `CHQ DEP CLG ${x.digits(6)} LAKSHMI STORES`, 'credit', paise(a as number, c as number), 'CHEQUE'))
    base('sunday_cheque', 'data', 'Cheque credits dated on a Sunday and on the second Saturday', { rows: byDate([...clone(B), ...extra]), expected: ['CHEQUE_CLEARING_NON_BANKING_DAY'] })
  }
  { // identical round credits from many counterparties
    const r = new Rng('tpl')
    const rows = cleanRows('tpl', { family: false })
    const names = ['ARUN', 'BHAVNA', 'CHETAN', 'DIVYA', 'ESHAN', 'FARIDA', 'GAUTAM', 'HEENA', 'IRFAN', 'JYOTI', 'KABIR', 'LEELA', 'MANOJ', 'NISHA']
    const extra = names.map((n, i) => sequential('gig_credit', r, at(MONTHS[1 + (i % 4)], 6 + (i % 5) * 3 + (i > 8 ? 1 : 0)), x => `UPI-${n} TRADING-PAYMENT-${x.digits(12)}`, 'credit', paise(i < 8 ? 49_000 : 25_000), 'UPI'))
    base('templated_amounts', 'data', 'Eight credits of exactly Rs 49,000 and six of Rs 25,000 from fourteen different counterparties', { rows: byDate([...rows, ...extra]), expected: ['REPEATED_AMOUNT_PATTERN', 'ROUND_AMOUNT_PATTERN'] })
  }
  { // narrations change delimiter from August
    const rows = clone(B)
    for (const r of rows) if (r.date >= '2026-08-01' && r.narration.startsWith('UPI-')) r.narration = r.narration.replace(/-/g, '/')
    base('narration_shape_change', 'data', 'UPI narrations switch from hyphen to slash separators from 1 August', { rows, expected: ['NARRATION_FORMAT_SHIFT'] })
  }

  // ---- PDF-level anomalies (digital PDFs of a fictional bank) -----------------------------------
  const pdfCase = (id: string, description: string, pdf: PdfVariants | undefined, expected: string[], rows: CaseRow[] = clone(B)) =>
    base(id, 'pdf', description, { layout: 'saffron', fileKind: 'pdf', rows, pdf, expected })
  pdfCase('pdf_consumer_editor', 'The PDF names a word processor as producer and creator', { producer: 'Microsoft Word', creator: 'Microsoft Word' }, ['PDF_PRODUCER_CONSUMER_EDITOR', 'PDF_PRODUCER_UNEXPECTED'])
  pdfCase('pdf_mod_gap', 'The PDF was modified 45 days after it was created', { modDate: new Date(Date.parse('2026-10-02T00:00:00Z') + 45 * 86_400_000) }, ['PDF_MODIFIED_AFTER_CREATION'])
  pdfCase('pdf_incremental', 'A revision is appended to the file', { appendRevision: true }, ['PDF_INCREMENTAL_UPDATE'])
  pdfCase('pdf_mixed_font', 'Two amount cells are printed in another font', { mixedFontRows: [30, 70] }, ['PDF_TABLE_FONT_MIXED'])
  pdfCase('pdf_text_over_text', 'Other text is printed over two narration cells', { overdrawRows: [25, 90] }, ['PDF_TEXT_OVERLAP'])
  pdfCase('pdf_page_margin', 'Page 3 is typeset 24 points to the right', { shiftPage: { page: 3, dx: 24 } }, ['PDF_PAGE_MARGIN_DIFFERS'])
  pdfCase('pdf_page_image', 'Page 4 carries an embedded image the others do not', { imagePage: 4 }, ['PDF_PAGE_IMAGES_DIFFER'])
  pdfCase('pdf_page_size', 'Page 3 has another page size', { oddSizePage: 3 }, ['PDF_PAGE_SIZE_DIFFERS'])
  { // a page of rows missing (the balances still run from the original)
    const printed = printAll(clone(B), OPENING)
    pdfCase('pdf_missing_page', 'The rows of page 3 (about a month of transactions) are missing; the balances continue from the original', undefined, ['BALANCE_CONTINUITY_BREAK', 'BALANCE_JUMP_AT_PAGE_BOUNDARY', 'TOTALS_MISMATCH', 'TRANSACTION_GAP'], [...printed.slice(0, 40), ...printed.slice(60)])
  }
  return cases
}

/** The kind of a parsed narration: the case's rows whose scripted narration it contains (whitespace-normalised). */
export function kindOracle(rows: CaseRow[]): (narration: string) => PersonaKind | undefined {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
  const entries = rows.map(r => [norm(r.narration), r.kind] as const)
  return narration => {
    const n = norm(narration)
    return entries.find(([s]) => n === s)?.[1] ?? entries.find(([s]) => n.includes(s))?.[1]
  }
}
