// Statement-specific narration rules (ADR 0014, Phase 2). They are NOT a second classifier: the
// category of a row comes from the backend's classifier (rules + merchant map, ADR 0014 section 12).
// These are deterministic FLAGS computed per row alongside it, for things only a bank statement
// shows: cheques, bounces and returns, penalty and minimum-balance charges, interest credits, cash.
//
// TODO(verify with real sample): every pattern list below is written from the fictional sandbox
// styles (src/sandbox/bankStyles.ts) and generic Indian bank wording; real banks word returns and
// charges differently. A real statement may need additions, each with a test from a real sample.
//
// Narrations are read here and dropped: nothing in this module logs, returns or stores one. A flag is
// a short code.

export const STATEMENT_FLAGS = [
  'cheque',                 // a cheque or clearing entry
  'cheque_bounce',          // a cheque returned unpaid (deposited or issued)
  'mandate_bounce',         // an ECS / NACH / auto-debit mandate returned
  'emi_bounce',             // a mandate return that names an EMI or loan (also sets mandate_bounce)
  'return_charge',          // the fee charged for a return
  'min_balance_charge',     // minimum / average balance non-maintenance charge
  'penalty_charge',         // late fee, penal interest or another penalty
  'interest_credit',        // interest credited by the bank
  'cash_deposit',
  'cash_withdrawal',        // ATM or branch cash withdrawal
  'own_transfer',           // wording that says it is between the holder's own accounts
  'rent_hint',              // the narration says rent
  'sip_hint',               // a systematic investment plan mandate
] as const
export type StatementFlag = typeof STATEMENT_FLAGS[number]

const up = (s: string) => s.toUpperCase().replace(/\s+/g, ' ')

const CHEQUE = /\b(CHQ|CHEQUE|CHEQ|CLG|CLEARING|CTS)\b/
const RETURN_WORD = /\b(RTN|RETURN|RETURNED|RET|BOUNCE|BOUNCED|DISHONOU?R|DISHONOU?RED|UNPAID|REJECT|REJECTED)\b/
const FUNDS_WORD = /\b(INSUFF\w*|INSUFFICIENT FUNDS?|NO FUNDS|FUNDS INSUFF\w*|EXCEEDS ARRANGEMENT)\b/
const CHARGE_WORD = /\b(CHRG|CHRGS|CHG|CHGS|CHARGE|CHARGES|FEE|FEES)\b/
const MANDATE = /\b(ECS|NACH|ACH|MANDATE|E-?MANDATE|AUTO ?DEBIT|SI)\b/
const EMI_WORD = /\b(EMI|LOAN|LN|REPAYMENT|HL|PL)\b/

/** Statement-specific flags for one row. `direction` is the side of the account the row is on. */
export function statementFlags(narration: string, direction: 'credit' | 'debit', mode?: string | null): StatementFlag[] {
  const n = up(narration)
  const out = new Set<StatementFlag>()
  const returned = RETURN_WORD.test(n) || FUNDS_WORD.test(n)
  const charge = CHARGE_WORD.test(n)

  if (CHEQUE.test(n) || mode === 'CHEQUE') out.add('cheque')

  // A charge for a return ("ACH RTN CHRGS", "CHQ RTN CHGS") is a fee, not the returned item itself
  if (returned && charge) out.add('return_charge')
  else if (returned) {
    if (MANDATE.test(n)) {
      out.add('mandate_bounce')
      if (EMI_WORD.test(n)) out.add('emi_bounce')
    } else if (CHEQUE.test(n) || mode === 'CHEQUE' || /\b(INWARD|OUTWARD)\b/.test(n)) out.add('cheque_bounce')
    else if (FUNDS_WORD.test(n)) out.add('mandate_bounce')   // "insufficient funds" with no instrument named: a failed debit
  }

  if (direction === 'debit') {
    if (/\b(MIN(IMUM)? BAL(ANCE)?|NON[- ]?MAINT\w*)\b/.test(n) || (charge && /\b(AMB|AQB|AVG BAL\w*|AVERAGE BAL\w*)\b/.test(n))) out.add('min_balance_charge')
    if (/\b(PENALTY|PENAL|LATE FEE|LATE PAYMENT|OVERDUE CHARGES?|DELAY CHARGES?)\b/.test(n)) out.add('penalty_charge')
    if (/\b(ATM|ATW|NWD|CASH WDL|CASH WITHDRAWAL|CASH PAID|SELF CHQ|CHQ WDL)\b/.test(n) || mode === 'ATM') out.add('cash_withdrawal')
    if (/\bRENT\b/.test(n)) out.add('rent_hint')
    if (/\bSIP\b/.test(n)) out.add('sip_hint')
  } else {
    if (/\b(INT\.? ?PD|INT\.? ?CR|INTEREST|SB INT|INT\.? ?CREDIT|CREDIT INTEREST|FD INT)\b/.test(n) && !/\b(CHARGE|CHARGES|DEBIT)\b/.test(n)) out.add('interest_credit')
    if (/\b(CASH DEP|CASH DEPOSIT|CDM|BY CASH|CASH CR|CASH RECEIVED)\b/.test(n)) out.add('cash_deposit')
    if (/\bRENT\b/.test(n)) out.add('rent_hint')
  }
  if (/\b(SELF|OWN A\/?C|OWN ACCOUNT|TO SELF|SELF TRANSFER|SWEEP (IN|OUT)|OWN ACC)\b/.test(n) && !/\b(SELF CHQ|CHQ WDL)\b/.test(n)) out.add('own_transfer')
  return [...out]
}

/** True when the narration names the statement's own masked account (XX + last four), e.g. "TRF FROM XX2381". */
export function namesOwnAccount(narration: string, accountMasked: string | null): boolean {
  if (!accountMasked) return false
  const last4 = accountMasked.slice(-4)
  if (!/^[A-Za-z0-9]{1,4}$/.test(last4)) return false
  return new RegExp(`\\b(X{2,}|\\*{2,})${last4}\\b`, 'i').test(narration)
}

const MONTHS = /\b(JAN(UARY)?|FEB(RUARY)?|MAR(CH)?|APR(IL)?|MAY|JUN(E)?|JUL(Y)?|AUG(UST)?|SEP(T(EMBER)?)?|OCT(OBER)?|NOV(EMBER)?|DEC(EMBER)?)\b/g

/**
 * The narration with month names removed, so "ACME SALARY APR" and "ACME SALARY MAY" give the same
 * digit-free counterparty token (the shared counterpartyToken drops digits, not words).
 */
export const withoutMonthNames = (narration: string): string => narration.toUpperCase().replace(MONTHS, ' ')

/** Flags that come from the classifier's answer, not from a narration pattern. */
export const CLASSIFIER_FLAGS = ['recurring', 'emi'] as const
export type RowFlag = StatementFlag | typeof CLASSIFIER_FLAGS[number]
