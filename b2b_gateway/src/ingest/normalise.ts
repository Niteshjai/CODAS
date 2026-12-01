import { createHash } from 'node:crypto'
import { keyedHash } from '../crypto/fieldCrypto.js'
import type { TenantContext } from '../tenancy/context.js'

// Normalisation of pushed data (assetmap.ingest.v1, docs/ingest-schema.md). Bank exports are
// messy, so the field parsers are tolerant: "1,23,456.50", "Rs. 500", "DR"/"CR", 05/04/2026,
// 05-Apr-2026 and so on. Anything that still cannot be read is rejected per item (with a path and
// a code, never the value) instead of failing the whole push.
//
// Data minimisation happens here:
//   * an account number becomes a keyed hash (for de-duplication) plus its last 4 characters;
//   * a narration is used once to classify the transaction and to derive a digit-free
//     counterparty token, which is stored only as a keyed hash; the narration itself is dropped.

export type RejectionCode =
  | 'OUT_OF_CONSENT_SCOPE' | 'INVALID_ACCOUNT_REF' | 'INVALID_AMOUNT' | 'INVALID_DATE' | 'DATE_OUT_OF_RANGE'
  | 'INVALID_DIRECTION' | 'INVALID_DETAIL' | 'UNKNOWN_DETAIL_IGNORED'

export class ItemRejected extends Error {
  constructor(public readonly code: RejectionCode, public readonly field?: string) { super(code) }
}

// ---- amounts -------------------------------------------------------------------------------

const MAX_AMOUNT = 1e13

/** Parse an amount. Returns the absolute value in rupees (2 dp) and whether it was negative. */
export function parseAmount(v: unknown): { value: number; negative: boolean } {
  let n: number
  if (typeof v === 'number') n = v
  else if (typeof v === 'string') {
    let s = v.trim().replace(/^(?:INR|Rs\.?|₹)\s*/i, '').replace(/\s*(?:INR)$/i, '')
    let negative = false
    if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1) }          // (1,234.00) accounting style
    const suffix = /\s*(Dr|Cr)\.?$/i.exec(s)
    if (suffix) s = s.slice(0, suffix.index)
    s = s.replace(/[,\s]/g, '')
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) throw new ItemRejected('INVALID_AMOUNT')
    n = Number(s) * (negative ? -1 : 1)
  } else throw new ItemRejected('INVALID_AMOUNT')
  if (!Number.isFinite(n) || Math.abs(n) > MAX_AMOUNT) throw new ItemRejected('INVALID_AMOUNT')
  return { value: Math.round(Math.abs(n) * 100) / 100, negative: n < 0 }
}

// ---- dates ---------------------------------------------------------------------------------

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 }

function ymd(y: number, m: number, d: number): string {
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new ItemRejected('INVALID_DATE')
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** Parse a calendar date (Indian formats are day-first). Returns YYYY-MM-DD. */
export function parseDate(v: unknown): string {
  if (typeof v !== 'string') throw new ItemRejected('INVALID_DATE')
  const s = v.trim()
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(s)
  if (m) return ymd(+m[1], +m[2], +m[3])
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(s)
  if (m) return ymd(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1])
  m = /^(\d{1,2})[\s-]([A-Za-z]{3,4})[\s,-]*(\d{4}|\d{2})$/.exec(s)
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS[m[2].toLowerCase()], +m[1])
  throw new ItemRejected('INVALID_DATE')
}

export function todayIst(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)
}

export function assertDateInRange(date: string, opts: { notBefore?: string; maxFutureDays?: number } = {}, now = new Date()): string {
  const latest = new Date(Date.parse(todayIst(now)) + (opts.maxFutureDays ?? 1) * 86_400_000).toISOString().slice(0, 10)
  if (date < (opts.notBefore ?? '1950-01-01') || date > latest) throw new ItemRejected('DATE_OUT_OF_RANGE')
  return date
}

// ---- transactions --------------------------------------------------------------------------

export type Direction = 'credit' | 'debit'

export function parseDirection(type: unknown, amountNegative: boolean): Direction {
  if (type === undefined || type === null || String(type).trim() === '') {
    // No type column: the amount is signed (statements with one signed amount column)
    return amountNegative ? 'debit' : 'credit'
  }
  const t = String(type).trim().toLowerCase().replace(/\.$/, '')
  if (['credit', 'cr', 'c', 'deposit', 'in'].includes(t)) return 'credit'
  if (['debit', 'dr', 'd', 'withdrawal', 'out'].includes(t)) return 'debit'
  throw new ItemRejected('INVALID_DIRECTION')
}

export const MODES = ['upi', 'neft', 'rtgs', 'imps', 'nach', 'ach', 'ecs', 'atm', 'pos', 'cheque', 'cash', 'card', 'internal', 'other'] as const
export type Mode = typeof MODES[number]

export function parseMode(mode: unknown, narration: string): Mode | null {
  const m = typeof mode === 'string' ? mode.trim().toLowerCase().replace(/[^a-z]/g, '') : ''
  if ((MODES as readonly string[]).includes(m)) return m as Mode
  if (m === 'chq' || m === 'clg' || m === 'clearing') return 'cheque'
  if (m === 'si' || m === 'standinginstruction' || m === 'transfer' || m === 'trf' || m === 'ft') return 'internal'
  const n = narration.toUpperCase()
  if (/\bUPI\b/.test(n)) return 'upi'
  if (/\bNEFT\b/.test(n)) return 'neft'
  if (/\bRTGS\b/.test(n)) return 'rtgs'
  if (/\bIMPS\b/.test(n)) return 'imps'
  if (/\bNACH\b/.test(n)) return 'nach'
  if (/\bACH\b/.test(n)) return 'ach'
  if (/\bECS\b/.test(n)) return 'ecs'
  if (/\b(ATM|NWD|ATW)\b/.test(n)) return 'atm'
  if (/\bPOS\b/.test(n)) return 'pos'
  if (/\b(CHQ|CHEQUE|CLG)\b/.test(n)) return 'cheque'
  return m ? 'other' : null
}

// First matching rule wins. Patterns run on the upper-cased narration.
const CREDIT_RULES: [string, RegExp][] = [
  ['salary', /\b(SALARY|SAL|PAYROLL|SALARY CREDIT|SAL CR)\b/],
  ['pension', /\b(PENSION|PENSN|PENS)\b/],
  ['remittance', /\b(INWARD REMITTANCE|INWARD REMIT|SWIFT|IRM|FOREIGN INWARD)\b/],
  ['government_benefit', /\b(PM KISAN|PMKISAN|DBT|SUBSIDY)\b/],
  ['agri_produce_sale', /\b(APMC|MANDI|CROP SALE)\b/],
  ['interest', /\b(INT\.?\s?PD|INTEREST|INT CR|SB INT|INT\.CREDIT|FD INT)\b/],
  ['dividend', /\b(DIV|DIVIDEND|ACH C-? ?DIV)\b/],
  ['rental_income', /\bRENT(AL)?\b/],
  ['refund', /\b(REFUND|REVERSAL|REV|CASHBACK|CHARGEBACK)\b/],
  ['loan_disbursal', /\b(DISB|DISBURSAL|DISBURSEMENT|LOAN DISB)\b/],
  ['investment_redemption', /\b(REDEMPTION|REDEEM|REDEMP|MATURITY|SWP)\b/],
  ['cash_deposit', /\b(CASH DEP|CASH DEPOSIT|CDM|BY CASH)\b/],
  ['business_income', /\b(SETTLEMENT|SETTL|PAYOUT|MERCHANT|RAZORPAY|PAYU|CCAVENUE)\b/],
]
const DEBIT_RULES: [string, RegExp][] = [
  // Before EMI: a bounced-mandate charge mentions the loan but is a fee
  ['fees_charges', /\b(CHARGES|CHGS|CHRG|CHRGS|FEE|FEES|PENALTY|SMS ALERT|MIN BAL|RTN|BOUNCE)\b/],
  ['emi', /\b(EMI|LOAN|HOME LOAN|HL EMI|PL EMI|LN REPAY|REPAYMENT)\b/],
  ['rent', /\bRENT\b/],
  ['insurance_premium', /\b(LIC|PREMIUM|INSURANCE|POLICY|PRUDENTIAL|HDFC LIFE|SBI LIFE|BAJAJ ALLIANZ|STAR HEALTH)\b/],
  ['investment', /\b(SIP|MUTUAL FUND|MUTUAL|MF|ZERODHA|GROWW|UPSTOX|CAMS|KFIN|KFINTECH|BSE|NSE CLEARING|NPS|PPF)\b/],
  ['credit_card_payment', /\b(CREDIT CARD|CC PAYMENT|CC PAY|CARD PAYMENT|CARDS PAYMENT|AUTOPAY CC)\b/],
  ['cash_withdrawal', /\b(ATM|NWD|ATW|CASH WDL|CASH WITHDRAWAL|SELF)\b/],
  ['tax', /\b(GST|TDS|INCOME TAX|ADVANCE TAX|CBDT|OLTAS|CHALLAN)\b/],
  ['utilities', /\b(ELECTRICITY|BESCOM|MSEDCL|TATA POWER|ADANI ELEC|TNEB|BSES|WATER|GAS|BROADBAND|AIRTEL|JIO|VODAFONE|BSNL|DTH|TATA PLAY|BILLDESK|BBPS)\b/],
  ['food', /\b(SWIGGY|ZOMATO|RESTAURANT|CAFE|DOMINOS|MCDONALDS)\b/],
  ['shopping', /\b(AMAZON|FLIPKART|MYNTRA|AJIO|NYKAA|BIGBASKET|BLINKIT|ZEPTO|DMART)\b/],
  ['travel', /\b(IRCTC|UBER|OLA|RAPIDO|MAKEMYTRIP|INDIGO|AIR INDIA|FUEL|PETROL|HPCL|BPCL|IOCL|FASTAG)\b/],
]

export function classify(direction: Direction, mode: Mode | null, narration: string): string {
  const n = narration.toUpperCase().replace(/[^A-Z0-9.\s]/g, ' ').replace(/\s+/g, ' ')
  const rules = direction === 'credit' ? CREDIT_RULES : DEBIT_RULES
  for (const [category, re] of rules) if (re.test(n)) return category
  if (direction === 'debit' && (mode === 'nach' || mode === 'ach' || mode === 'ecs')) return 'mandate_debit'
  if (direction === 'debit' && mode === 'atm') return 'cash_withdrawal'
  if (mode && ['upi', 'neft', 'rtgs', 'imps', 'internal', 'cheque'].includes(mode)) return direction === 'credit' ? 'transfer_in' : 'transfer_out'
  return direction === 'credit' ? 'other_income' : 'other_expense'
}

const NOISE = new Set(['UPI', 'NEFT', 'RTGS', 'IMPS', 'NACH', 'ACH', 'ECS', 'TRF', 'TRANSFER', 'TO', 'FROM', 'BY', 'CR', 'DR',
  'DEBIT', 'CREDIT', 'PAYMENT', 'PAY', 'P2A', 'P2M', 'REF', 'INB', 'MB', 'IB', 'POS', 'ATM', 'NA', 'THE', 'AND', 'OF', 'FOR',
  'VIA', 'TXN', 'TRANSACTION', 'BANK', 'LTD', 'LIMITED', 'PVT', 'IN', 'ONLINE', 'NET', 'MOB', 'BIL', 'BILLPAY', 'AUTOPAY'])

/**
 * A digit-free token naming the counterparty, from the narration: used only as keyed-hash input
 * so recurring payments to the same party can be grouped. Digits are dropped first, so account,
 * card, mobile and reference numbers never contribute.
 */
export function counterpartyToken(narration: string): string | null {
  const tokens = narration.toUpperCase().replace(/[0-9]/g, ' ').replace(/[^A-Z]+/g, ' ').trim().split(' ')
    .filter(t => t.length >= 2 && !NOISE.has(t))
  return tokens.length ? tokens.slice(0, 3).join(' ') : null
}

export function counterpartyHash(ctx: TenantContext, narration: string): string | null {
  const token = counterpartyToken(narration)
  return token ? keyedHash(token, `counterparty:${ctx.orgId}:${ctx.environment}`) : null
}

// ---- accounts ------------------------------------------------------------------------------

export function accountIdentity(ctx: TenantContext, institution: string, accountRef: string): { refHash: string; maskedRef: string } {
  const ref = accountRef.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!ref || ref.length > 64) throw new ItemRejected('INVALID_ACCOUNT_REF', 'accountRef')
  const inst = institution.trim().toLowerCase().replace(/\s+/g, ' ')
  return {
    refHash: keyedHash(`${inst}|${ref}`, `account_ref:${ctx.orgId}:${ctx.environment}`),
    maskedRef: `XX${ref.slice(-4)}`,
  }
}

/**
 * Transaction identity for de-duplication across pushes. With the bank's transaction id it is
 * stable; without one it is derived from the transaction's content plus its position among
 * identical transactions in the same push (two identical tea-stall payments on one day are two).
 */
export function transactionFingerprint(
  accountRefHash: string, t: { txnId?: string | null; date: string; direction: Direction; amount: number; narration: string }, ordinal: number
): string {
  const basis = t.txnId
    ? `${accountRefHash}|id|${t.txnId.trim()}`
    : `${accountRefHash}|${t.date}|${t.direction}|${t.amount.toFixed(2)}|${createHash('sha256').update(t.narration).digest('hex')}|${ordinal}`
  return keyedHash(basis, 'txn_fingerprint')
}

// ---- account details -----------------------------------------------------------------------

const DETAIL_NUMBERS = new Set(['interestRate', 'principalAmount', 'maturityAmount', 'sumAssured', 'premiumAmount', 'emiAmount',
  'sanctionedAmount', 'outstandingAmount', 'overdueAmount', 'creditLimit', 'units', 'investedValue', 'areaSqm', 'ownershipSharePct'])
const DETAIL_INTEGERS = new Set(['tenureMonths', 'remainingTenureMonths'])
const DETAIL_DATES = new Set(['openedOn', 'maturityDate', 'policyEndDate', 'nextDueDate'])
const DETAIL_ENUMS: Record<string, readonly string[]> = {
  premiumFrequency: ['monthly', 'quarterly', 'half_yearly', 'yearly', 'single'],
  interestType: ['fixed', 'floating'],
  accountStatus: ['active', 'dormant', 'closed', 'npa'],
}

/** Keep only known detail fields, each in its expected type; report the rest. */
export function normaliseDetails(details: unknown): { attributes: Record<string, unknown>; ignored: string[]; invalid: string[] } {
  const attributes: Record<string, unknown> = {}
  const ignored: string[] = []
  const invalid: string[] = []
  if (details === undefined || details === null) return { attributes, ignored, invalid }
  if (typeof details !== 'object' || Array.isArray(details)) return { attributes, ignored, invalid: ['details'] }
  for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
    try {
      if (DETAIL_NUMBERS.has(k)) {
        const a = parseAmount(v)
        if (a.negative) throw new ItemRejected('INVALID_DETAIL')
        if ((k === 'interestRate' || k === 'ownershipSharePct') && a.value > 100) throw new ItemRejected('INVALID_DETAIL')
        attributes[k] = a.value
      } else if (DETAIL_INTEGERS.has(k)) {
        const n = typeof v === 'string' ? Number(v.trim()) : v
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 1200) throw new ItemRejected('INVALID_DETAIL')
        attributes[k] = n
      } else if (DETAIL_DATES.has(k)) {
        attributes[k] = parseDate(v)
      } else if (DETAIL_ENUMS[k]) {
        const s = String(v).trim().toLowerCase().replace(/[\s-]+/g, '_')
        if (!DETAIL_ENUMS[k].includes(s)) throw new ItemRejected('INVALID_DETAIL')
        attributes[k] = s
      } else ignored.push(k)
    } catch {
      invalid.push(k)
    }
  }
  return { attributes, ignored, invalid }
}
