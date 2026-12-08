import { Rng } from './rng.js'
import type { ScriptedRow } from './statementFiles.js'

// Synthetic statement personas WITH ground truth (ADR 0014, Phase 2). Each persona is a script of rows
// (date, narration, amount, mode) in the wording of the fictional sandbox banks, and every row carries
// the kind it was written as. Tests use the kinds as the answer key: the classifier stub labels a
// narration from its kind, and the expected measurements (salary, obligations, bounces, ...) are
// written down from the definitions here, never read back from the analysis under test.
//
// Everything is invented: employers, people, banks and numbers. Deterministic for a given seed.
// TODO(verify with real sample): narration wording follows src/sandbox/bankStyles.ts and generic Indian
// bank wording, not a real bank's.

export type PersonaKind =
  | 'salary' | 'rent_out' | 'emi' | 'sip' | 'insurance' | 'cc_bill' | 'grocery' | 'atm' | 'interest' | 'refund'
  | 'cash_deposit' | 'cheque_bounce' | 'emi_bounce' | 'return_charge' | 'min_balance_charge'
  | 'self_transfer_out' | 'self_transfer_in' | 'round_trip_in' | 'round_trip_out' | 'large_credit' | 'unsure_credit'
  | 'gig_credit' | 'old_emi' | 'cheque_credit'

export interface PersonaRow extends ScriptedRow { kind: PersonaKind }

/** What the backend classifier would answer for a row of this kind (a test stub's answer key). */
export interface TruthLabel {
  category: string; subcategory: string; categoryGroup: 'expense' | 'revenue' | 'transfer'
  confidence: number; layer: 'rules' | 'global_map' | 'fallback'; isRecurring: boolean; isEmi: boolean
  /** What the AI tier would answer for it, when it is asked (rows the rules could not settle) */
  ai?: { category: string; subcategory: string; categoryGroup: 'expense' | 'revenue' | 'transfer'; confidence: number }
}

const L = (category: string, subcategory: string, categoryGroup: TruthLabel['categoryGroup'], confidence: number, layer: TruthLabel['layer'] = 'rules', extra: Partial<TruthLabel> = {}): TruthLabel =>
  ({ category, subcategory, categoryGroup, confidence, layer, isRecurring: false, isEmi: false, ...extra })

export const TRUTH: Record<PersonaKind, TruthLabel> = {
  salary: L('SALARY', 'Primary', 'revenue', 95),
  rent_out: L('RENT', 'Rent', 'expense', 80, 'rules', { isRecurring: true }),
  emi: L('EMI', 'Loan EMI', 'expense', 90, 'rules', { isRecurring: true, isEmi: true }),
  old_emi: L('EMI', 'Loan EMI', 'expense', 90, 'rules', { isRecurring: true, isEmi: true }),
  sip: L('INVESTMENTS', 'Mutual funds', 'expense', 92, 'rules', { isRecurring: true }),
  insurance: L('INSURANCE', 'Life', 'expense', 88, 'rules', { isRecurring: true }),
  cc_bill: L('TRANSFERS', 'Credit card bill', 'transfer', 85),
  grocery: L('FOOD', 'Groceries', 'expense', 90),
  atm: L('ATM', 'ATM', 'expense', 95),
  interest: L('INVESTMENT_RETURN', 'Interest', 'revenue', 90),
  refund: L('REFUNDS', 'E-commerce', 'revenue', 90),
  cash_deposit: L('OTHER_INCOME', 'Other', 'revenue', 20, 'fallback'),
  cheque_bounce: L('OTHER_EXPENSE', 'Other', 'expense', 20, 'fallback'),
  emi_bounce: L('OTHER_INCOME', 'Other', 'revenue', 20, 'fallback'),
  return_charge: L('BANK_CHARGES', 'Charges', 'expense', 85),
  min_balance_charge: L('BANK_CHARGES', 'Charges', 'expense', 85),
  self_transfer_out: L('TRANSFERS', 'Self', 'transfer', 90),
  self_transfer_in: L('TRANSFERS', 'Self', 'transfer', 90),
  round_trip_in: L('TRANSFERS', 'IMPS', 'transfer', 70),
  round_trip_out: L('TRANSFERS', 'IMPS', 'transfer', 70),
  large_credit: L('OTHER_INCOME', 'Other', 'revenue', 40, 'fallback'),
  // The rules cannot settle it; the AI tier (when it runs) calls it business income
  unsure_credit: L('OTHER_INCOME', 'Other', 'revenue', 40, 'fallback', { ai: { category: 'BUSINESS_INCOME', subcategory: 'Client', categoryGroup: 'revenue', confidence: 82 } }),
  gig_credit: L('TRANSFERS', 'UPI', 'transfer', 70),
  cheque_credit: L('TRANSFERS', 'Cheque', 'transfer', 60),
}

export interface PersonaTruth {
  /** Calendar months of the statement, all full */
  months: string[]
  /** Verified monthly income, from the definition */
  verifiedMonthlyIncomePaise: number | null
  salaryMonthlyPaise: number | null
  /** Obligations that must be counted, per month, by type */
  obligationsMonthlyPaise: { emi: number; rent: number; sip: number; insurance: number; credit_card: number }
  foir: number | null
  chequeBounces: { count: number; totalPaise: number }
  emiBounces: { count: number; totalPaise: number }
  returnCharges: { count: number; totalPaise: number }
  minBalanceCharges: { count: number; totalPaise: number }
  cashDeposits: { count: number; totalPaise: number }
  cashWithdrawals: { count: number; totalPaise: number }
  interestCredits: { count: number; totalPaise: number }
  largeCredits: number
}

export interface StatementPersona {
  id: 'salaried' | 'gig_irregular'
  label: string
  script: { openingPaise: number; rows: ScriptedRow[] }
  rows: PersonaRow[]
  truth: PersonaTruth
  /** Kind of a narration of this persona (the stub classifier's lookup) */
  kindOf(narration: string): PersonaKind | undefined
}

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const MONTHS_2026 = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']
const rs = (v: number) => v * 100
const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate()
const at = (m: string, d: number) => `${m}-${String(Math.min(d, lastDay(m))).padStart(2, '0')}`

function finish(id: StatementPersona['id'], label: string, openingRupees: number, rows: PersonaRow[], truth: PersonaTruth): StatementPersona {
  const sorted = rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r.date < b.r.date ? -1 : a.r.date > b.r.date ? 1 : a.i - b.i)).map(x => x.r)
  const byNarration = new Map(sorted.map(r => [r.narration, r.kind]))
  return {
    id, label, script: { openingPaise: rs(openingRupees), rows: sorted }, rows: sorted, truth,
    kindOf: n => byNarration.get(n),
  }
}

/** A salaried customer, April to September 2026, with every thing the analysis measures present once or monthly. */
export function salariedPersona(seed = 'v1'): StatementPersona {
  const r = new Rng(`persona:salaried:${seed}`)
  const rows: PersonaRow[] = []
  const add = (kind: PersonaKind, date: string, narration: string, amountRupees: number, dir: 'credit' | 'debit', mode: ScriptedRow['mode'], reference?: string) =>
    rows.push({ kind, date, narration, mode, ...(dir === 'credit' ? { creditPaise: rs(amountRupees) } : { debitPaise: rs(amountRupees) }), reference: reference ?? null })
  MONTHS_2026.forEach((m, i) => {
    const mon = MON[Number(m.slice(5, 7)) - 1]
    add('salary', at(m, i === 2 ? 2 : 1), `NEFT-BLUEHILL SYSTEMS PVT LTD-SALARY ${mon}-${r.digits(12)}`, 62_000, 'credit', 'NEFT')
    add('rent_out', at(m, 5), `UPI-RAVI KUMAR-RENT ${mon}-${r.digits(12)}`, 18_000, 'debit', 'UPI')
    add('emi', at(m, 7), `ACH D- HDFC HOME LOAN EMI-${r.digits(10)}`, 14_500, 'debit', 'NACH')
    add('sip', at(m, 10), `ACH D- NIPPON MUTUAL FUND SIP-${r.digits(10)}`, 5_000, 'debit', 'NACH')
    add('insurance', at(m, 12), `NACH DR LIC PREMIUM ${r.digits(8)}`, 2_100, 'debit', 'NACH')
    add('cc_bill', at(m, 20), `NEFT DR-HDFC CREDIT CARD PAYMENT-${r.digits(10)}`, 8_000, 'debit', 'NEFT')
    for (const d of [3, 9, 16, 23]) add('grocery', at(m, d), `UPI-BIGBASKET-${r.digits(12)}-PAYMENT`, r.int(800, 2500), 'debit', 'UPI')
    add('atm', at(m, 14), `ATM WDL MG ROAD ${r.digits(4)}`, 5_000, 'debit', 'ATM')
    add('interest', at(m, 31), 'INT PD SB INTEREST', 200 + i * 10, 'credit', 'OTHER')
  })
  add('refund', '2026-05-22', 'UPI-REFUND AMAZON ORDER-' + r.digits(12), 1_299, 'credit', 'UPI')
  add('cash_deposit', '2026-05-15', `CASH DEPOSIT CDM ${r.digits(6)}`, 15_000, 'credit', 'OTHER')
  add('cheque_bounce', '2026-06-10', 'CHQ RTN INWARD CLG UNPAID', 25_000, 'debit', 'CHEQUE', r.digits(6))
  add('return_charge', '2026-06-10', 'CHQ RTN CHGS', 354, 'debit', 'OTHER')
  add('emi_bounce', '2026-07-08', 'ACH D RTN HDFC HOME LOAN EMI INSUFFICIENT FUNDS', 14_500, 'credit', 'NACH')
  add('return_charge', '2026-07-08', 'ACH RTN CHRGS HDFC', 590, 'debit', 'OTHER')
  add('large_credit', '2026-07-18', 'NEFT-ACME MOTORS-SALE PROCEEDS-' + r.digits(10), 350_000, 'credit', 'NEFT')
  add('min_balance_charge', '2026-08-20', 'MIN BAL CHRGS', 236, 'debit', 'OTHER')
  add('self_transfer_out', '2026-08-02', 'TRF TO SELF A/C', 20_000, 'debit', 'IMPS')
  add('self_transfer_in', '2026-09-03', 'NEFT-OWN ACCOUNT TRANSFER-SELF-' + r.digits(10), 30_000, 'credit', 'NEFT')
  add('round_trip_in', '2026-09-12', 'IMPS-ANITA SHARMA-FUND TRANSFER-' + r.digits(10), 40_000, 'credit', 'IMPS')
  add('round_trip_out', '2026-09-13', 'IMPS-ANITA SHARMA-FUND TRANSFER-' + r.digits(10), 40_000, 'debit', 'IMPS')
  add('unsure_credit', '2026-09-25', 'UPI-STUDIO NINE-INV ' + r.digits(8), 7_500, 'credit', 'UPI')

  const sumOf = (kind: PersonaKind, f: 'creditPaise' | 'debitPaise') => rows.filter(x => x.kind === kind).reduce((s, x) => s + (x[f] ?? 0), 0)
  const countOf = (kind: PersonaKind) => rows.filter(x => x.kind === kind).length
  const obligations = { emi: rs(14_500), rent: rs(18_000), sip: rs(5_000), insurance: rs(2_100), credit_card: rs(8_000) }
  const total = Object.values(obligations).reduce((a, b) => a + b, 0)
  return finish('salaried', 'Salaried, six full months', 150_000, rows, {
    months: MONTHS_2026,
    verifiedMonthlyIncomePaise: rs(62_000), salaryMonthlyPaise: rs(62_000), obligationsMonthlyPaise: obligations, foir: Math.round((total / rs(62_000)) * 10000) / 10000,
    chequeBounces: { count: 1, totalPaise: sumOf('cheque_bounce', 'debitPaise') },
    emiBounces: { count: 1, totalPaise: sumOf('emi_bounce', 'creditPaise') },
    returnCharges: { count: 2, totalPaise: sumOf('return_charge', 'debitPaise') },
    minBalanceCharges: { count: 1, totalPaise: sumOf('min_balance_charge', 'debitPaise') },
    cashDeposits: { count: 1, totalPaise: sumOf('cash_deposit', 'creditPaise') },
    cashWithdrawals: { count: countOf('atm'), totalPaise: sumOf('atm', 'debitPaise') },
    interestCredits: { count: 6, totalPaise: sumOf('interest', 'creditPaise') },
    largeCredits: 1,
  })
}

/** Irregular credits from many payers, no salary, an EMI that stopped after three months. */
export function gigPersona(seed = 'v1'): StatementPersona {
  const r = new Rng(`persona:gig:${seed}`)
  const rows: PersonaRow[] = []
  const add = (kind: PersonaKind, date: string, narration: string, amountRupees: number, dir: 'credit' | 'debit', mode: ScriptedRow['mode']) =>
    rows.push({ kind, date, narration, mode, ...(dir === 'credit' ? { creditPaise: rs(amountRupees) } : { debitPaise: rs(amountRupees) }), reference: null })
  const people = ['ASHA NAIR', 'KARAN MEHTA', 'FARHAN SHAIKH', 'LATA DESAI', 'JOSEPH D', 'SUMAN RAO', 'NEHA VYAS', 'TARUN BISHT']
  MONTHS_2026.forEach((m, i) => {
    const n = r.int(3, 6)
    for (let k = 0; k < n; k++) add('gig_credit', at(m, r.int(2, 27)), `UPI-${r.pick(people)}-PAYMENT FOR WORK-${r.digits(12)}`, r.int(1_500, 22_000), 'credit', 'UPI')
    add('grocery', at(m, 8), `UPI-DMART-${r.digits(12)}-PAYMENT`, r.int(1_000, 3_000), 'debit', 'UPI')
    add('atm', at(m, 15), `ATM WDL STATION RD ${r.digits(4)}`, 3_000, 'debit', 'ATM')
    if (i < 3) add('old_emi', at(m, 6), `ACH D- BAJAJ FINSERV PERSONAL LOAN EMI-${r.digits(10)}`, 6_000, 'debit', 'NACH')
    add('interest', at(m, 31), 'INT PD SB INTEREST', 90, 'credit', 'OTHER')
  })
  const sumOf = (kind: PersonaKind, f: 'creditPaise' | 'debitPaise') => rows.filter(x => x.kind === kind).reduce((s, x) => s + (x[f] ?? 0), 0)
  return finish('gig_irregular', 'Irregular credits, no salary', 40_000, rows, {
    months: MONTHS_2026,
    verifiedMonthlyIncomePaise: null, salaryMonthlyPaise: null, obligationsMonthlyPaise: { emi: 0, rent: 0, sip: 0, insurance: 0, credit_card: 0 }, foir: null,
    chequeBounces: { count: 0, totalPaise: 0 }, emiBounces: { count: 0, totalPaise: 0 }, returnCharges: { count: 0, totalPaise: 0 }, minBalanceCharges: { count: 0, totalPaise: 0 },
    cashDeposits: { count: 0, totalPaise: 0 }, cashWithdrawals: { count: 6, totalPaise: sumOf('atm', 'debitPaise') },
    interestCredits: { count: 6, totalPaise: sumOf('interest', 'creditPaise') }, largeCredits: 0,
  })
}
