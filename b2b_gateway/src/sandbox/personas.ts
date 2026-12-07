import { Rng } from './rng.js'
import { BANK_STYLES, renderStatement, type Kind, type RawTxn } from './bankStyles.js'
import { INGEST_FORMAT, type IngestAccount, type IngestPayload } from '../ingest/ingest.js'

// Synthetic Indian customer personas for the sandbox. Deterministic: the same persona, seed and
// as-of date always produce exactly the same data. Every name, bank, employer and number is
// invented; nothing here is or comes from a real person.

export interface PersonaInfo {
  id: string
  label: string
  description: string
  /** What a developer can test with this persona. */
  traits: string[]
}

export interface GeneratedPersona {
  persona: PersonaInfo
  payloads: IngestPayload[]
  expected: { accounts: number; transactions: number; unreadableRows: number }
}

// ---- calendar ------------------------------------------------------------------------------

class Calendar {
  readonly months: { y: number; m: number }[] = []
  constructor(readonly asOf: string, count: number) {
    const [y, m] = asOf.split('-').map(Number)
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - 1 - i, 1))
      this.months.push({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 })
    }
  }
  /** The date in month i (clamped to its length), or null if after asOf. */
  date(i: number, day: number): string | null {
    const { y, m } = this.months[i]
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(Math.max(day, 1), last)).padStart(2, '0')}`
    return iso <= this.asOf ? iso : null
  }
  /** A date years/months before asOf (for openedOn, maturities and the like). */
  shift(months: number, day = 15): string {
    const [y, m] = this.asOf.split('-').map(Number)
    const d = new Date(Date.UTC(y, m - 1 + months, day))
    return d.toISOString().slice(0, 10)
  }
}

// ---- transaction stream builders -----------------------------------------------------------

interface Stream { push(t: RawTxn | null): void; txns: RawTxn[] }
const stream = (): Stream => {
  const txns: RawTxn[] = []
  return { txns, push: t => { if (t) txns.push(t) } }
}

/** A payment on (about) the same day every month. */
function monthly(s: Stream, r: Rng, cal: Calendar, o: { day: number; amount: number; jitter?: number; dir: 'credit' | 'debit'; kind: Kind; cp: string; dayJitter?: number; every?: number; months?: number[] }) {
  cal.months.forEach((_, i) => {
    if (o.every && i % o.every !== 0) return
    if (o.months && !o.months.includes(cal.months[i].m)) return
    const date = cal.date(i, o.day + (o.dayJitter ? r.int(-o.dayJitter, o.dayJitter) : 0))
    if (date) s.push({ date, amount: o.jitter ? r.around(o.amount, o.jitter) : o.amount, dir: o.dir, kind: o.kind, cp: o.cp })
  })
}

/** Discretionary spending or receipts: a random number per month from a menu. */
function scatter(s: Stream, r: Rng, cal: Calendar, o: { perMonth: [number, number]; dir: 'credit' | 'debit'; menu: [Kind, string, number, number][] }) {
  cal.months.forEach((_, i) => {
    const n = r.int(o.perMonth[0], o.perMonth[1])
    for (let k = 0; k < n; k++) {
      const [kind, cp, min, max] = r.pick(o.menu)
      const date = cal.date(i, r.int(1, 28))
      if (date) s.push({ date, amount: r.int(min, max), dir: o.dir, kind, cp })
    }
  })
}

const CITY_SPEND: [Kind, string, number, number][] = [
  ['food', 'SWIGGY', 180, 900], ['food', 'ZOMATO', 200, 1100], ['shopping', 'AMAZON', 300, 4500], ['shopping', 'FLIPKART', 400, 6000],
  ['shopping', 'BIGBASKET', 600, 3500], ['travel', 'UBER', 120, 700], ['travel', 'IRCTC', 400, 2800], ['p2p_out', 'RAVI SHARMA', 200, 3000],
]
const SMALL_TOWN_SPEND: [Kind, string, number, number][] = [
  ['p2p_out', 'SURESH KIRANA', 50, 600], ['p2p_out', 'MAHALAXMI MEDICAL', 80, 900], ['shopping', 'DMART', 300, 2500], ['p2p_out', 'GANESH AUTO', 30, 150],
]

// ---- persona definitions -------------------------------------------------------------------

interface AccountPlan extends Omit<IngestAccount, 'transactions'> {
  style?: keyof typeof BANK_STYLES
  txns?: RawTxn[]
  messiness?: number
}
interface Built { aa: AccountPlan[]; selfDeclared?: AccountPlan[] }
interface PersonaDef extends PersonaInfo { months: number; build(r: Rng, cal: Calendar): Built }

const acc = (r: Rng, n = 14) => r.digits(n)
const bankOf = (style: keyof typeof BANK_STYLES) => BANK_STYLES[style].bank

const DEFS: PersonaDef[] = [
  {
    id: 'salaried_it_bengaluru', label: 'Salaried IT professional, Bengaluru',
    description: 'Steady salary, a home loan, SIPs, a credit card and term life cover. The baseline "good file".',
    traits: ['regular salary', 'home loan EMI', 'SIPs', 'credit card bill', 'EPF and PPF', 'nominees registered'],
    months: 12,
    build(r, cal) {
      const s = stream()
      const salary = r.around(142000, 0.05, 100)
      monthly(s, r, cal, { day: 1, amount: salary, dir: 'credit', kind: 'salary', cp: 'NIMBUS SOFTWARE', dayJitter: 1 })
      monthly(s, r, cal, { day: 5, amount: 38450, dir: 'debit', kind: 'emi', cp: 'SAFFRON HOME' })
      monthly(s, r, cal, { day: 7, amount: 10000, dir: 'debit', kind: 'sip', cp: 'BLUEHILL' })
      monthly(s, r, cal, { day: 7, amount: 5000, dir: 'debit', kind: 'sip', cp: 'TERRACE' })
      monthly(s, r, cal, { day: 18, amount: 24000, jitter: 0.35, dir: 'debit', kind: 'cc_bill', cp: 'ZENITH' })
      monthly(s, r, cal, { day: 12, amount: 2400, jitter: 0.3, dir: 'debit', kind: 'utility', cp: 'BESCOM' })
      monthly(s, r, cal, { day: 10, amount: 21600, dir: 'debit', kind: 'insurance', cp: 'TRUSTLINE LIFE', months: [4] })
      scatter(s, r, cal, { perMonth: [10, 18], dir: 'debit', menu: CITY_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('saffron'), accountRef: acc(r), style: 'saffron', holding: 'single', nominee: 'registered', currentValue: r.around(265000, 0.2, 100), txns: s.txns, messiness: 0.3 },
          { type: 'home_loan', institution: 'Saffron Home Finance', accountRef: `HL${acc(r, 10)}`, nominee: 'unknown', currentValue: 4185000,
            details: { sanctionedAmount: 5000000, emiAmount: 38450, interestRate: 8.6, interestType: 'floating', tenureMonths: 240, remainingTenureMonths: 196, openedOn: cal.shift(-44) } },
          { type: 'credit_card', institution: bankOf('zenith'), accountRef: `4${acc(r, 15)}`, currentValue: r.around(31000, 0.3), details: { creditLimit: 300000 } },
          { type: 'mutual_fund', institution: 'Bluehill Mutual Fund', accountRef: `F${acc(r, 9)}`, nominee: 'registered', currentValue: r.around(612000, 0.1, 100), details: { units: 8123.452, investedValue: 480000 } },
          { type: 'mutual_fund', institution: 'Terrace Mutual Fund', accountRef: `F${acc(r, 9)}`, nominee: 'registered', currentValue: r.around(188000, 0.1, 100), details: { investedValue: 160000 } },
          { type: 'epf', institution: 'EPFO', accountRef: `KN/BNG/${acc(r, 7)}`, nominee: 'registered', currentValue: r.around(940000, 0.05, 100) },
          { type: 'ppf', institution: bankOf('deccan'), accountRef: acc(r, 11), nominee: 'registered', currentValue: r.around(310000, 0.05, 100), details: { maturityDate: cal.shift(70) } },
          { type: 'life_insurance', institution: 'Trustline Life', accountRef: `TL${acc(r, 9)}`, nominee: 'registered', currentValue: 0,
            details: { sumAssured: 15000000, premiumAmount: 21600, premiumFrequency: 'yearly', policyEndDate: cal.shift(300) } },
          { type: 'health_insurance', institution: 'Arogya General', accountRef: `AG${acc(r, 8)}`, nominee: 'registered', currentValue: 0, details: { sumAssured: 1000000 } },
        ],
        selfDeclared: [
          { type: 'residential_property', institution: 'Self-declared', accountRef: 'FLAT-WHITEFIELD', holding: 'joint', currentValue: 9200000, details: { areaSqm: 112, ownershipSharePct: 50 } },
        ],
      }
    },
  },
  {
    id: 'salaried_government_lucknow', label: 'Government employee, Lucknow',
    description: 'Modest, very regular salary; conservative savings in PPF, NPS, FDs and gold bonds; quarterly LIC premium; no debt.',
    traits: ['very stable income', 'no liabilities', 'quarterly premiums', 'sovereign gold bonds', 'NPS'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 72480, dir: 'credit', kind: 'salary', cp: 'TREASURY UP GOVT' })
      monthly(s, r, cal, { day: 6, amount: 5000, dir: 'debit', kind: 'sip', cp: 'NPS TIER1' })
      monthly(s, r, cal, { day: 15, amount: 8645, dir: 'debit', kind: 'insurance', cp: 'LIC', months: [1, 4, 7, 10] })
      monthly(s, r, cal, { day: 9, amount: 1800, jitter: 0.25, dir: 'debit', kind: 'utility', cp: 'MVVNL' })
      monthly(s, r, cal, { day: 2, amount: 12000, jitter: 0.2, dir: 'debit', kind: 'atm', cp: 'ATM', dayJitter: 2 })
      monthly(s, r, cal, { day: 30, amount: 410, jitter: 0.2, dir: 'credit', kind: 'interest', cp: 'INT', months: [3, 6, 9, 12] })
      scatter(s, r, cal, { perMonth: [3, 7], dir: 'debit', menu: SMALL_TOWN_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('deccan'), accountRef: acc(r, 11), style: 'deccan', holding: 'single', nominee: 'registered', currentValue: r.around(148000, 0.15, 100), txns: s.txns, messiness: 0.2 },
          { type: 'term_deposit', institution: bankOf('deccan'), accountRef: acc(r, 11), nominee: 'registered', currentValue: 300000, details: { principalAmount: 300000, interestRate: 7.1, maturityDate: cal.shift(14) } },
          { type: 'ppf', institution: bankOf('deccan'), accountRef: acc(r, 11), nominee: 'registered', currentValue: r.around(520000, 0.05, 100) },
          { type: 'nps', institution: 'NPS Trust', accountRef: `PRAN${acc(r, 8)}`, nominee: 'registered', currentValue: r.around(780000, 0.05, 100) },
          { type: 'sovereign_gold_bond', institution: 'RBI', accountRef: `SGB${acc(r, 8)}`, nominee: 'registered', currentValue: r.around(190000, 0.05, 100), details: { units: 25, maturityDate: cal.shift(40) } },
          { type: 'life_insurance', institution: 'LIC', accountRef: acc(r, 9), nominee: 'registered', currentValue: 0, details: { sumAssured: 1000000, premiumAmount: 8645, premiumFrequency: 'quarterly' } },
        ],
      }
    },
  },
  {
    id: 'self_employed_doctor_pune', label: 'Self-employed doctor, Pune',
    description: 'High but irregular professional receipts from hospitals and patients, advance tax, a car loan, large FDs.',
    traits: ['irregular income', 'advance tax', 'vehicle loan', 'large fixed deposits', 'current account'],
    months: 12,
    build(r, cal) {
      const s = stream()
      cal.months.forEach((_, i) => {
        for (let k = 0; k < r.int(2, 5); k++) {
          const d = cal.date(i, r.int(1, 28))
          if (d) s.push({ date: d, amount: r.around(r.pick([45000, 90000, 160000]), 0.4, 100), dir: 'credit', kind: 'neft_in', cp: r.pick(['SAHYADRI CARE HOSP', 'LOTUS MULTISPECIALITY', 'KAVERI CLINIC']) })
        }
        for (let k = 0; k < r.int(15, 35); k++) {
          const d = cal.date(i, r.int(1, 28))
          if (d) s.push({ date: d, amount: r.int(500, 1500), dir: 'credit', kind: 'p2p_in', cp: 'CONSULTATION' })
        }
      })
      monthly(s, r, cal, { day: 10, amount: 21450, dir: 'debit', kind: 'emi', cp: 'ZENITH AUTO' })
      monthly(s, r, cal, { day: 14, amount: 85000, jitter: 0.3, dir: 'debit', kind: 'tax', cp: 'TAX', months: [6, 9, 12, 3] })
      monthly(s, r, cal, { day: 3, amount: 45000, dir: 'debit', kind: 'rent_out', cp: 'CLINIC PREMISES' })
      monthly(s, r, cal, { day: 25, amount: 52000, jitter: 0.2, dir: 'debit', kind: 'p2p_out', cp: 'STAFF PAYROLL' })
      scatter(s, r, cal, { perMonth: [8, 15], dir: 'debit', menu: CITY_SPEND })
      return {
        aa: [
          { type: 'current', institution: bankOf('zenith'), accountRef: acc(r, 15), style: 'zenith', holding: 'single', nominee: 'not_registered', currentValue: r.around(640000, 0.3, 100), txns: s.txns, messiness: 0.25 },
          { type: 'term_deposit', institution: bankOf('zenith'), accountRef: acc(r, 15), nominee: 'registered', currentValue: 2500000, details: { principalAmount: 2500000, interestRate: 7.4, maturityDate: cal.shift(9) } },
          { type: 'vehicle_loan', institution: 'Zenith Auto Finance', accountRef: `VL${acc(r, 10)}`, currentValue: 690000, details: { emiAmount: 21450, interestRate: 9.2, remainingTenureMonths: 38 } },
          { type: 'equity', institution: 'Orbit Securities (demat)', accountRef: `IN30${acc(r, 12)}`, nominee: 'not_registered', currentValue: r.around(1450000, 0.15, 100) },
          { type: 'health_insurance', institution: 'Arogya General', accountRef: `AG${acc(r, 8)}`, nominee: 'registered', currentValue: 0, details: { sumAssured: 2500000 } },
        ],
      }
    },
  },
  {
    id: 'kirana_owner_indore', label: 'Kirana store owner, Indore',
    description: 'Many small UPI settlement credits and cash deposits into a co-operative bank current account; a business loan and a gold loan; nominees missing.',
    traits: ['business income via settlements', 'cash-heavy', 'gold loan', 'business loan', 'nominee gaps', 'messy co-op bank format'],
    months: 12,
    build(r, cal) {
      const s = stream()
      cal.months.forEach((_, i) => {
        for (let d = 1; d <= 28; d += r.int(1, 3)) {
          const date = cal.date(i, d)
          if (date) s.push({ date, amount: r.around(6500, 0.5, 10), dir: 'credit', kind: 'settlement', cp: 'PAYQUIK MERCHANT' })
        }
        for (let k = 0; k < r.int(2, 4); k++) {
          const date = cal.date(i, r.int(1, 28))
          if (date) s.push({ date, amount: r.around(25000, 0.4, 100), dir: 'credit', kind: 'cash_deposit', cp: 'CASH' })
        }
        for (let k = 0; k < r.int(4, 8); k++) {
          const date = cal.date(i, r.int(1, 28))
          if (date) s.push({ date, amount: r.around(38000, 0.5, 100), dir: 'debit', kind: 'p2p_out', cp: r.pick(['MALWA WHOLESALE', 'SHREE AGENCIES', 'BALAJI DISTRIBUTORS']) })
        }
      })
      monthly(s, r, cal, { day: 8, amount: 18900, dir: 'debit', kind: 'emi', cp: 'NARMADA FINCORP' })
      monthly(s, r, cal, { day: 20, amount: 4200, jitter: 0.3, dir: 'debit', kind: 'gst', cp: 'GST' })
      monthly(s, r, cal, { day: 11, amount: 3900, jitter: 0.3, dir: 'debit', kind: 'utility', cp: 'MPEB' })
      return {
        aa: [
          { type: 'current', institution: bankOf('indus_coop'), accountRef: acc(r, 12), style: 'indus_coop', holding: 'single', nominee: 'not_registered', currentValue: r.around(185000, 0.4, 100), txns: s.txns, messiness: 0.6 },
          { type: 'savings', institution: bankOf('deccan'), accountRef: acc(r, 11), holding: 'joint', nominee: 'not_registered', currentValue: r.around(42000, 0.3, 100) },
          { type: 'business_loan', institution: 'Narmada Fincorp', accountRef: `BL${acc(r, 9)}`, currentValue: 520000, details: { emiAmount: 18900, interestRate: 16.5, remainingTenureMonths: 31 } },
          { type: 'gold_loan', institution: bankOf('indus_coop'), accountRef: `GL${acc(r, 8)}`, currentValue: 150000, details: { interestRate: 11, maturityDate: cal.shift(5) } },
        ],
        selfDeclared: [{ type: 'gold', institution: 'Self-declared', accountRef: 'HOUSEHOLD-GOLD', currentValue: 420000, details: { units: 60 } }],
      }
    },
  },
  {
    id: 'retired_pensioner_chennai', label: 'Retired pensioner, Chennai',
    description: 'Monthly pension, quarterly FD interest, senior citizen savings, health insurance; no debt and low spending.',
    traits: ['pension income', 'interest income', 'senior citizen deposits', 'health cover', 'no liabilities'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 48200, dir: 'credit', kind: 'pension', cp: 'CPAO' })
      monthly(s, r, cal, { day: 1, amount: 30750, dir: 'credit', kind: 'interest', cp: 'INT', months: [1, 4, 7, 10] })
      monthly(s, r, cal, { day: 6, amount: 9000, jitter: 0.25, dir: 'debit', kind: 'p2p_out', cp: 'MEENA HOME NURSING' })
      monthly(s, r, cal, { day: 9, amount: 1300, jitter: 0.3, dir: 'debit', kind: 'utility', cp: 'TANGEDCO' })
      monthly(s, r, cal, { day: 21, amount: 46000, dir: 'debit', kind: 'insurance', cp: 'AROGYA GENERAL', months: [8] })
      scatter(s, r, cal, { perMonth: [3, 6], dir: 'debit', menu: [['shopping', 'APOLLO PHARMACY', 300, 2500], ['shopping', 'BIGBASKET', 500, 2500], ['p2p_out', 'TEMPLE TRUST', 101, 1001]] })
      return {
        aa: [
          { type: 'savings', institution: bankOf('konkan'), accountRef: acc(r, 12), style: 'konkan', holding: 'joint', nominee: 'registered', currentValue: r.around(410000, 0.2, 100), txns: s.txns, messiness: 0.2 },
          { type: 'term_deposit', institution: bankOf('konkan'), accountRef: acc(r, 12), nominee: 'registered', currentValue: 1500000, details: { principalAmount: 1500000, interestRate: 8.2, maturityDate: cal.shift(22) } },
          { type: 'government_security', institution: 'Senior Citizens Savings Scheme', accountRef: `SCSS${acc(r, 8)}`, nominee: 'registered', currentValue: 3000000, details: { interestRate: 8.2, maturityDate: cal.shift(34) } },
          { type: 'health_insurance', institution: 'Arogya General', accountRef: `AG${acc(r, 8)}`, nominee: 'registered', currentValue: 0, details: { sumAssured: 500000, premiumAmount: 46000, premiumFrequency: 'yearly' } },
        ],
      }
    },
  },
  {
    id: 'nri_dubai', label: 'NRI in Dubai with property in Kochi',
    description: 'Inward remittances into an NRE account, rent from a Kochi flat into an NRO account, NRE deposits, and a home loan on the flat.',
    traits: ['remittance income', 'rental income', 'home loan', 'NRE/NRO accounts', 'self-declared property'],
    months: 12,
    build(r, cal) {
      const nre = stream()
      monthly(nre, r, cal, { day: 4, amount: 185000, jitter: 0.15, dir: 'credit', kind: 'remittance', cp: 'DESERTLINK EXCHANGE', dayJitter: 3 })
      monthly(nre, r, cal, { day: 10, amount: 42300, dir: 'debit', kind: 'emi', cp: 'KONKAN HOUSING' })
      monthly(nre, r, cal, { day: 15, amount: 60000, jitter: 0.3, dir: 'debit', kind: 'p2p_out', cp: 'PARENTS HOUSEHOLD' })
      const nro = stream()
      monthly(nro, r, cal, { day: 5, amount: 32000, dir: 'credit', kind: 'rent_in', cp: 'TENANT JOSEPH' })
      monthly(nro, r, cal, { day: 20, amount: 3500, jitter: 0.2, dir: 'debit', kind: 'p2p_out', cp: 'MARINE DRIVE APARTMENTS ASSN' })
      return {
        aa: [
          { type: 'savings', institution: `${bankOf('konkan')} (NRE)`, accountRef: acc(r, 12), style: 'konkan', holding: 'single', nominee: 'registered', currentValue: r.around(890000, 0.2, 100), txns: nre.txns, messiness: 0.15 },
          { type: 'savings', institution: `${bankOf('saffron')} (NRO)`, accountRef: acc(r, 14), style: 'saffron', holding: 'single', nominee: 'not_registered', currentValue: r.around(210000, 0.2, 100), txns: nro.txns, messiness: 0.15 },
          { type: 'term_deposit', institution: `${bankOf('konkan')} (NRE)`, accountRef: acc(r, 12), nominee: 'registered', currentValue: 2000000, details: { principalAmount: 2000000, interestRate: 7.25, maturityDate: cal.shift(12) } },
          { type: 'home_loan', institution: 'Konkan Housing Finance', accountRef: `HL${acc(r, 10)}`, currentValue: 3650000, details: { emiAmount: 42300, interestRate: 9.0, remainingTenureMonths: 150 } },
        ],
        selfDeclared: [{ type: 'residential_property', institution: 'Self-declared', accountRef: 'FLAT-KOCHI', currentValue: 7800000, details: { areaSqm: 98, ownershipSharePct: 100 } }],
      }
    },
  },
  {
    id: 'heavily_indebted_mumbai', label: 'Over-leveraged salaried borrower, Mumbai',
    description: 'Salary mostly consumed by EMIs on several personal loans and two credit cards; bounced mandates and penalty charges; thin balances.',
    traits: ['high FOIR (EMIs ~70% of salary)', 'bounced NACH mandates', 'multiple unsecured loans', 'card revolving', 'overdue amounts'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 64800, dir: 'credit', kind: 'salary', cp: 'HARBOUR LOGISTICS', dayJitter: 2 })
      monthly(s, r, cal, { day: 3, amount: 14200, dir: 'debit', kind: 'emi', cp: 'QUICKCASH FIN' })
      monthly(s, r, cal, { day: 5, amount: 11800, dir: 'debit', kind: 'emi', cp: 'RUPEERISE CREDIT' })
      monthly(s, r, cal, { day: 7, amount: 9600, dir: 'debit', kind: 'emi', cp: 'ZENITH PERSONAL' })
      monthly(s, r, cal, { day: 12, amount: 6500, jitter: 0.3, dir: 'debit', kind: 'cc_bill', cp: 'SAFFRON' })
      monthly(s, r, cal, { day: 14, amount: 4200, jitter: 0.3, dir: 'debit', kind: 'cc_bill', cp: 'ZENITH' })
      cal.months.forEach((_, i) => {
        if (r.chance(0.45)) { const d = cal.date(i, 8); if (d) s.push({ date: d, amount: 590, dir: 'debit', kind: 'bounce_charge', cp: 'ZENITH PERSONAL' }) }
        if (r.chance(0.6)) { const d = cal.date(i, 20); if (d) s.push({ date: d, amount: r.int(2000, 9000), dir: 'credit', kind: 'p2p_in', cp: 'LOAN FROM FRIEND' }) }
      })
      scatter(s, r, cal, { perMonth: [6, 12], dir: 'debit', menu: CITY_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('saffron'), accountRef: acc(r, 14), style: 'saffron', holding: 'single', nominee: 'not_registered', currentValue: r.around(6200, 0.5, 10), txns: s.txns, messiness: 0.35 },
          { type: 'personal_loan', institution: 'QuickCash Finance', accountRef: `PL${acc(r, 9)}`, currentValue: 310000, details: { emiAmount: 14200, interestRate: 21, remainingTenureMonths: 26 } },
          { type: 'personal_loan', institution: 'RupeeRise Credit', accountRef: `PL${acc(r, 9)}`, currentValue: 245000, details: { emiAmount: 11800, interestRate: 24, remainingTenureMonths: 24, overdueAmount: 11800 } },
          { type: 'personal_loan', institution: 'Zenith Bank', accountRef: `PL${acc(r, 9)}`, currentValue: 188000, details: { emiAmount: 9600, interestRate: 15.5, remainingTenureMonths: 22, overdueAmount: 9600 } },
          { type: 'credit_card', institution: bankOf('saffron'), accountRef: `5${acc(r, 15)}`, currentValue: 142000, details: { creditLimit: 150000, overdueAmount: 6500 } },
          { type: 'credit_card', institution: bankOf('zenith'), accountRef: `4${acc(r, 15)}`, currentValue: 96000, details: { creditLimit: 100000 } },
        ],
      }
    },
  },
  {
    id: 'thin_file_gig_worker_delhi', label: 'Gig delivery worker, Delhi (thin file)',
    description: 'Only four months of history, small irregular platform payouts via UPI, tiny balance, no credit history, no insurance or investments.',
    traits: ['thin file (4 months)', 'irregular small income', 'UPI only', 'no liabilities', 'no investments'],
    months: 4,
    build(r, cal) {
      const s = stream()
      cal.months.forEach((_, i) => {
        for (let w = 0; w < 4; w++) {
          const d = cal.date(i, 3 + w * 7 + r.int(0, 2))
          if (d) s.push({ date: d, amount: r.around(4200, 0.45, 10), dir: 'credit', kind: 'settlement', cp: 'SWIFTDROP PAYOUT' })
        }
      })
      monthly(s, r, cal, { day: 2, amount: 4500, dir: 'debit', kind: 'rent_out', cp: 'ROOM RENT' })
      monthly(s, r, cal, { day: 9, amount: 499, dir: 'debit', kind: 'utility', cp: 'JIO RECHARGE' })
      scatter(s, r, cal, { perMonth: [12, 25], dir: 'debit', menu: [['p2p_out', 'CHAI POINT', 15, 60], ['travel', 'PETROL PUMP FUEL', 100, 400], ['p2p_out', 'DHABA', 60, 250], ['p2p_out', 'HOME TRANSFER', 1000, 3000]] })
      return {
        aa: [{ type: 'savings', institution: bankOf('zenith'), accountRef: acc(r, 15), style: 'zenith', holding: 'single', nominee: 'unknown', currentValue: r.around(3800, 0.4, 10), txns: s.txns, messiness: 0.3 }],
      }
    },
  },
  {
    id: 'farmer_landowner_nashik', label: 'Farmer and landowner, Nashik',
    description: 'Seasonal crop-sale receipts through the APMC, PM-KISAN credits, a Kisan Credit Card loan and a gold loan, and three self-declared land parcels.',
    traits: ['seasonal income', 'government benefits', 'agricultural credit', 'land holdings (self-declared)', 'joint ownership'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 18, amount: 2000, dir: 'credit', kind: 'pm_kisan', cp: 'PMKISAN', months: [2, 6, 10] })
      monthly(s, r, cal, { day: 12, amount: 380000, jitter: 0.3, dir: 'credit', kind: 'crop_sale', cp: 'LASALGAON MARKET', months: [3, 4, 11] })
      monthly(s, r, cal, { day: 25, amount: 95000, jitter: 0.3, dir: 'credit', kind: 'crop_sale', cp: 'NASHIK MARKET', months: [1, 12] })
      monthly(s, r, cal, { day: 5, amount: 42000, jitter: 0.4, dir: 'debit', kind: 'p2p_out', cp: 'KRISHI SEVA KENDRA', months: [5, 6, 10] })
      monthly(s, r, cal, { day: 28, amount: 160000, dir: 'debit', kind: 'emi', cp: 'KCC LOAN REPAY', months: [5] })
      scatter(s, r, cal, { perMonth: [2, 5], dir: 'debit', menu: SMALL_TOWN_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('indus_coop'), accountRef: acc(r, 12), style: 'indus_coop', holding: 'single', nominee: 'registered', currentValue: r.around(96000, 0.4, 100), txns: s.txns, messiness: 0.5 },
          { type: 'other_loan', institution: bankOf('indus_coop'), accountRef: `KCC${acc(r, 8)}`, currentValue: 300000, details: { sanctionedAmount: 300000, interestRate: 7, nextDueDate: cal.shift(5, 28) } },
          { type: 'gold_loan', institution: 'Godavari Gold Finance', accountRef: `GL${acc(r, 8)}`, currentValue: 85000, details: { interestRate: 12 } },
        ],
        selfDeclared: [
          { type: 'land', institution: 'Self-declared (7/12 extract)', accountRef: 'SURVEY-112-2A', currentValue: 4800000, details: { areaSqm: 16187, ownershipSharePct: 100 } },
          { type: 'land', institution: 'Self-declared (7/12 extract)', accountRef: 'SURVEY-87-1', holding: 'joint', currentValue: 2100000, details: { areaSqm: 8094, ownershipSharePct: 33 } },
          { type: 'land', institution: 'Self-declared (7/12 extract)', accountRef: 'SURVEY-204', currentValue: 950000, details: { areaSqm: 4047, ownershipSharePct: 100 } },
        ],
      }
    },
  },
  {
    id: 'sm_reit_investor_hyderabad', label: 'Salaried investor in SM REITs, Hyderabad',
    description: 'Holds units of a small and medium REIT, a listed REIT and an InvIT with quarterly distributions, plus bonds and equities.',
    traits: ['SM REIT units', 'REIT and InvIT distributions', 'bond holdings', 'dividend income'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 118000, dir: 'credit', kind: 'salary', cp: 'CYBERGATE ANALYTICS' })
      monthly(s, r, cal, { day: 16, amount: 14200, jitter: 0.1, dir: 'credit', kind: 'dividend', cp: 'METROWORKS SM REIT', months: [2, 5, 8, 11] })
      monthly(s, r, cal, { day: 22, amount: 6900, jitter: 0.1, dir: 'credit', kind: 'dividend', cp: 'SKYPARK REIT', months: [3, 6, 9, 12] })
      monthly(s, r, cal, { day: 25, amount: 5400, jitter: 0.1, dir: 'credit', kind: 'dividend', cp: 'HIGHWAY INVIT', months: [1, 4, 7, 10] })
      monthly(s, r, cal, { day: 6, amount: 25000, dir: 'debit', kind: 'sip', cp: 'BLUEHILL' })
      monthly(s, r, cal, { day: 4, amount: 32000, dir: 'debit', kind: 'rent_out', cp: 'GACHIBOWLI FLAT' })
      scatter(s, r, cal, { perMonth: [8, 14], dir: 'debit', menu: CITY_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('zenith'), accountRef: acc(r, 15), style: 'zenith', holding: 'single', nominee: 'registered', currentValue: r.around(330000, 0.2, 100), txns: s.txns, messiness: 0.2 },
          { type: 'reit', institution: 'Metroworks SM REIT (fractional ownership)', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: 1000000, details: { units: 100, investedValue: 1000000 } },
          { type: 'reit', institution: 'Skypark REIT', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: r.around(345000, 0.1, 100), details: { units: 1000 } },
          { type: 'invit', institution: 'Highway InvIT', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: r.around(260000, 0.1, 100), details: { units: 2000 } },
          { type: 'bond', institution: 'Orbit Securities (demat)', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: 500000, details: { interestRate: 7.6, maturityDate: cal.shift(48) } },
          { type: 'mutual_fund', institution: 'Bluehill Mutual Fund', accountRef: `F${acc(r, 9)}`, nominee: 'registered', currentValue: r.around(720000, 0.1, 100) },
        ],
      }
    },
  },
  {
    id: 'unclaimed_assets_kolkata', label: 'Elderly customer with forgotten assets, Kolkata',
    description: 'A dormant savings account, a matured FD never renewed, a matured LIC policy and a share folio without nominees: leads for estate and unclaimed-asset work.',
    traits: ['dormant account', 'matured unclaimed deposit', 'matured policy', 'nominee not registered', 'estate planning'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 26500, dir: 'credit', kind: 'pension', cp: 'WB PENSION' })
      monthly(s, r, cal, { day: 5, amount: 15000, jitter: 0.2, dir: 'debit', kind: 'atm', cp: 'ATM' })
      monthly(s, r, cal, { day: 11, amount: 900, jitter: 0.3, dir: 'debit', kind: 'utility', cp: 'CESC' })
      return {
        aa: [
          { type: 'savings', institution: bankOf('deccan'), accountRef: acc(r, 11), style: 'deccan', holding: 'single', nominee: 'registered', currentValue: r.around(58000, 0.3, 100), txns: s.txns, messiness: 0.2 },
          { type: 'savings', institution: 'Hooghly Bank', accountRef: acc(r, 13), holding: 'single', nominee: 'not_registered', currentValue: 214380.55, valuedAt: cal.shift(-1, 1),
            details: { accountStatus: 'dormant', openedOn: '1998-07-14' } },
          { type: 'term_deposit', institution: 'Hooghly Bank', accountRef: acc(r, 13), nominee: 'not_registered', currentValue: 362000,
            details: { principalAmount: 200000, maturityDate: cal.shift(-62), accountStatus: 'dormant' } },
          { type: 'life_insurance', institution: 'LIC', accountRef: acc(r, 9), nominee: 'not_registered', currentValue: 0,
            details: { sumAssured: 250000, policyEndDate: cal.shift(-30), maturityAmount: 418000 } },
          { type: 'equity', institution: 'Registrar folio (physical shares)', accountRef: `FOLIO${acc(r, 7)}`, nominee: 'not_registered', currentValue: r.around(510000, 0.2, 100), details: { units: 1200 } },
        ],
      }
    },
  },
  {
    id: 'hni_gurugram', label: 'High-net-worth family, Gurugram',
    description: 'Large and diversified: listed equity, mutual funds, bonds, an AIF, gold, residential and commercial property, and a loan against property.',
    traits: ['concentrated equity position', 'AIF', 'multiple properties', 'loan against property', 'high discretionary spend'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 650000, jitter: 0.05, dir: 'credit', kind: 'salary', cp: 'APEX HOLDINGS DIRECTOR' })
      monthly(s, r, cal, { day: 3, amount: 145000, dir: 'credit', kind: 'rent_in', cp: 'CYBERHUB TENANT' })
      monthly(s, r, cal, { day: 9, amount: 118500, dir: 'debit', kind: 'emi', cp: 'SAFFRON LAP' })
      monthly(s, r, cal, { day: 10, amount: 150000, dir: 'debit', kind: 'sip', cp: 'TERRACE' })
      monthly(s, r, cal, { day: 15, amount: 210000, jitter: 0.4, dir: 'debit', kind: 'cc_bill', cp: 'ZENITH' })
      monthly(s, r, cal, { day: 14, amount: 420000, jitter: 0.2, dir: 'debit', kind: 'tax', cp: 'TAX', months: [6, 9, 12, 3] })
      monthly(s, r, cal, { day: 5, amount: 285000, dir: 'debit', kind: 'school_fee', cp: 'ARAVALI INTERNATIONAL', months: [4, 10] })
      scatter(s, r, cal, { perMonth: [12, 22], dir: 'debit', menu: [...CITY_SPEND, ['travel', 'INDIGO', 8000, 60000]] })
      return {
        aa: [
          { type: 'savings', institution: bankOf('saffron'), accountRef: acc(r, 14), style: 'saffron', holding: 'joint', nominee: 'registered', currentValue: r.around(2400000, 0.2, 100), txns: s.txns, messiness: 0.15 },
          { type: 'equity', institution: 'Orbit Securities (demat)', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: r.around(48000000, 0.1, 1000) },
          { type: 'mutual_fund', institution: 'Terrace Mutual Fund', accountRef: `F${acc(r, 9)}`, nominee: 'registered', currentValue: r.around(21000000, 0.1, 1000) },
          { type: 'bond', institution: 'Orbit Securities (demat)', accountRef: `IN30${acc(r, 12)}`, nominee: 'registered', currentValue: 15000000, details: { interestRate: 7.9 } },
          { type: 'aif', institution: 'Northstar Category II AIF', accountRef: `AIF${acc(r, 8)}`, nominee: 'not_registered', currentValue: 10000000, details: { investedValue: 10000000 } },
          { type: 'sovereign_gold_bond', institution: 'RBI', accountRef: `SGB${acc(r, 8)}`, nominee: 'registered', currentValue: r.around(2600000, 0.05, 100), details: { units: 340 } },
          { type: 'loan_against_property', institution: 'Saffron Bank', accountRef: `LAP${acc(r, 9)}`, currentValue: 9200000, details: { emiAmount: 118500, interestRate: 9.4, remainingTenureMonths: 120 } },
        ],
        selfDeclared: [
          { type: 'residential_property', institution: 'Self-declared', accountRef: 'VILLA-DLF-PH2', holding: 'joint', currentValue: 72000000, details: { areaSqm: 420, ownershipSharePct: 50 } },
          { type: 'commercial_property', institution: 'Self-declared', accountRef: 'OFFICE-CYBERHUB-1204', currentValue: 36000000, details: { areaSqm: 190, ownershipSharePct: 100 } },
        ],
      }
    },
  },
  {
    id: 'young_couple_ahmedabad', label: 'Young dual-income couple, Ahmedabad',
    description: 'Two salaries into a joint account, a joint home loan, an education loan, term cover and starter SIPs.',
    traits: ['joint account', 'two incomes', 'joint home loan', 'education loan', 'starter investments'],
    months: 12,
    build(r, cal) {
      const s = stream()
      monthly(s, r, cal, { day: 1, amount: 78000, dir: 'credit', kind: 'salary', cp: 'SABARMATI TEXTILES' })
      monthly(s, r, cal, { day: 7, amount: 61000, dir: 'credit', kind: 'salary', cp: 'GIFT CITY FINSERV' })
      monthly(s, r, cal, { day: 10, amount: 33800, dir: 'debit', kind: 'emi', cp: 'DECCAN HOME' })
      monthly(s, r, cal, { day: 12, amount: 8900, dir: 'debit', kind: 'emi', cp: 'VIDYA EDU' })
      monthly(s, r, cal, { day: 8, amount: 3000, dir: 'debit', kind: 'sip', cp: 'BLUEHILL' })
      monthly(s, r, cal, { day: 8, amount: 2000, dir: 'debit', kind: 'sip', cp: 'TERRACE' })
      monthly(s, r, cal, { day: 19, amount: 2600, jitter: 0.3, dir: 'debit', kind: 'utility', cp: 'TORRENT POWER' })
      scatter(s, r, cal, { perMonth: [12, 20], dir: 'debit', menu: CITY_SPEND })
      return {
        aa: [
          { type: 'savings', institution: bankOf('deccan'), accountRef: acc(r, 11), style: 'deccan', holding: 'joint', nominee: 'registered', currentValue: r.around(175000, 0.3, 100), txns: s.txns, messiness: 0.25 },
          { type: 'home_loan', institution: 'Deccan Home Finance', accountRef: `HL${acc(r, 10)}`, holding: 'joint', currentValue: 3900000, details: { emiAmount: 33800, interestRate: 8.5, remainingTenureMonths: 228 } },
          { type: 'education_loan', institution: 'Vidya Education Finance', accountRef: `EL${acc(r, 9)}`, currentValue: 610000, details: { emiAmount: 8900, interestRate: 10.5, remainingTenureMonths: 84 } },
          { type: 'mutual_fund', institution: 'Bluehill Mutual Fund', accountRef: `F${acc(r, 9)}`, holding: 'joint', nominee: 'registered', currentValue: r.around(96000, 0.15, 100) },
          { type: 'life_insurance', institution: 'Trustline Life', accountRef: `TL${acc(r, 9)}`, nominee: 'registered', currentValue: 0, details: { sumAssured: 10000000, premiumFrequency: 'yearly', premiumAmount: 14500 } },
        ],
        selfDeclared: [{ type: 'residential_property', institution: 'Self-declared', accountRef: 'FLAT-SATELLITE', holding: 'joint', currentValue: 5600000, details: { ownershipSharePct: 50 } }],
      }
    },
  },
  {
    id: 'msme_owner_coimbatore', label: 'MSME manufacturer, Coimbatore',
    description: 'Lumpy B2B receipts by NEFT/RTGS with a festival-season peak, GST payments, a business loan and a loan against property on a commercial unit.',
    traits: ['seasonal business income', 'GST outflows', 'secured business borrowing', 'commercial property (self-declared)'],
    months: 12,
    build(r, cal) {
      const s = stream()
      cal.months.forEach((mo, i) => {
        const peak = [9, 10, 11].includes(mo.m) ? 1.8 : 1
        for (let k = 0; k < r.int(3, 6); k++) {
          const d = cal.date(i, r.int(1, 28))
          if (d) s.push({ date: d, amount: r.around(310000 * peak, 0.5, 100), dir: 'credit', kind: 'neft_in', cp: r.pick(['KOVAI PUMPS', 'NILGIRI MOTORS', 'PALLADAM SPINNERS']) })
        }
        for (let k = 0; k < r.int(3, 6); k++) {
          const d = cal.date(i, r.int(1, 28))
          if (d) s.push({ date: d, amount: r.around(220000 * peak, 0.5, 100), dir: 'debit', kind: 'p2p_out', cp: r.pick(['STEEL SUPPLIERS', 'CASTINGS VENDOR', 'TRANSPORT CONTRACTOR']) })
        }
      })
      monthly(s, r, cal, { day: 20, amount: 68000, jitter: 0.35, dir: 'debit', kind: 'gst', cp: 'GST' })
      monthly(s, r, cal, { day: 7, amount: 56000, dir: 'debit', kind: 'emi', cp: 'KONGU MSME' })
      monthly(s, r, cal, { day: 9, amount: 74500, dir: 'debit', kind: 'emi', cp: 'DECCAN LAP' })
      monthly(s, r, cal, { day: 28, amount: 340000, jitter: 0.1, dir: 'debit', kind: 'p2p_out', cp: 'WAGES' })
      return {
        aa: [
          { type: 'current', institution: bankOf('konkan'), accountRef: acc(r, 12), style: 'konkan', holding: 'single', nominee: 'not_registered', currentValue: r.around(1250000, 0.4, 100), txns: s.txns, messiness: 0.3 },
          { type: 'business_loan', institution: 'Kongu MSME Finance', accountRef: `BL${acc(r, 9)}`, currentValue: 2200000, details: { emiAmount: 56000, interestRate: 12.5, remainingTenureMonths: 48 } },
          { type: 'loan_against_property', institution: 'Deccan State Bank', accountRef: `LAP${acc(r, 9)}`, currentValue: 5400000, details: { emiAmount: 74500, interestRate: 10.1, remainingTenureMonths: 110 } },
          { type: 'term_deposit', institution: bankOf('konkan'), accountRef: acc(r, 12), nominee: 'not_registered', currentValue: 800000, details: { principalAmount: 800000, interestRate: 7 } },
        ],
        selfDeclared: [{ type: 'commercial_property', institution: 'Self-declared', accountRef: 'SIDCO-UNIT-17', currentValue: 14500000, details: { areaSqm: 930, ownershipSharePct: 100 } }],
      }
    },
  },
]

export const PERSONAS: readonly PersonaInfo[] = DEFS.map(({ id, label, description, traits }) => ({ id, label, description, traits }))
export const SEED_VERSION = 'v1'

/** The ingest payloads for one persona (one Account Aggregator push, plus self-declared holdings if any). */
export function generatePersona(id: string, opts: { asOf: string; consentId: string; seed?: string }): GeneratedPersona {
  const def = DEFS.find(d => d.id === id)
  if (!def) throw new Error(`Unknown persona ${id}`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.asOf)) throw new Error('asOf must be YYYY-MM-DD')
  const r = new Rng(`${opts.seed ?? SEED_VERSION}|${id}|${opts.asOf}`)
  const cal = new Calendar(opts.asOf, def.months)
  const built = def.build(r, cal)
  let transactions = 0
  let unreadableRows = 0
  const toAccount = (p: AccountPlan): IngestAccount => {
    const { style, txns, messiness, ...account } = p
    if (!txns?.length || !style) return account
    const sorted = [...txns].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    const st = renderStatement(BANK_STYLES[style], sorted, r, messiness ?? 0)
    transactions += st.items.length
    unreadableRows += st.unreadable
    return { ...account, transactions: { items: st.items } }
  }
  const payloads: IngestPayload[] = [
    { format: INGEST_FORMAT, consentId: opts.consentId, source: 'account_aggregator', asOf: opts.asOf, accounts: built.aa.map(toAccount) },
  ]
  if (built.selfDeclared?.length) {
    payloads.push({ format: INGEST_FORMAT, consentId: opts.consentId, source: 'self_declared', asOf: opts.asOf, accounts: built.selfDeclared.map(toAccount) })
  }
  return {
    persona: { id: def.id, label: def.label, description: def.description, traits: def.traits },
    payloads,
    expected: { accounts: built.aa.length + (built.selfDeclared?.length ?? 0), transactions, unreadableRows },
  }
}
