import type { Rng } from './rng.js'
import type { IngestTransaction } from '../ingest/ingest.js'

// How different (fictional) banks format the same transaction. Real exports differ in date
// format, amount format, debit/credit markers, whether a transaction id or mode is given, and in
// narration layout; the ingest normaliser has to cope with all of them. Bank names are invented.

export type Kind =
  | 'salary' | 'pension' | 'neft_in' | 'p2p_in' | 'settlement' | 'remittance' | 'interest' | 'dividend' | 'rent_in'
  | 'pm_kisan' | 'crop_sale' | 'cash_deposit' | 'refund'
  | 'emi' | 'sip' | 'insurance' | 'utility' | 'food' | 'shopping' | 'travel' | 'p2p_out' | 'atm' | 'cc_bill'
  | 'rent_out' | 'tax' | 'charges' | 'bounce_charge' | 'gst' | 'school_fee'

export interface RawTxn {
  date: string            // YYYY-MM-DD
  amount: number          // rupees, positive
  dir: 'credit' | 'debit'
  kind: Kind
  cp: string              // counterparty label (fictional)
}

// The keyword-bearing middle of a narration; banks wrap it differently
function phrase(t: RawTxn, mon: string): string {
  switch (t.kind) {
    case 'salary': return `${t.cp} SALARY ${mon}`
    case 'pension': return `PENSION ${mon} ${t.cp}`
    case 'neft_in': return t.cp
    case 'p2p_in': case 'p2p_out': return t.cp
    case 'settlement': return `${t.cp} SETTLEMENT`
    case 'remittance': return `INWARD REMITTANCE ${t.cp}`
    case 'interest': return 'INT PD'
    case 'dividend': return `${t.cp} DIV`
    case 'rent_in': case 'rent_out': return `${t.cp} RENT ${mon}`
    case 'pm_kisan': return 'PM KISAN DBT'
    case 'crop_sale': return `APMC ${t.cp}`
    case 'cash_deposit': return 'CASH DEPOSIT'
    case 'refund': return `REFUND ${t.cp}`
    case 'emi': return `${t.cp} LOAN EMI`
    case 'sip': return `SIP ${t.cp} MUTUAL FUND`
    case 'insurance': return `${t.cp} PREMIUM`
    case 'utility': return `${t.cp} ELECTRICITY BBPS`
    case 'food': case 'shopping': case 'travel': return t.cp
    case 'atm': return 'ATM CASH'
    case 'cc_bill': return `${t.cp} CREDIT CARD PAYMENT`
    case 'tax': return 'ADVANCE TAX CHALLAN'
    case 'gst': return 'GST PAYMENT CBIC'
    case 'charges': return 'SMS ALERT CHRGS'
    case 'bounce_charge': return `ACH RTN CHRGS ${t.cp}`
    case 'school_fee': return `${t.cp} SCHOOL TUITION`
  }
}

const MODE: Record<Kind, string> = {
  salary: 'NEFT', pension: 'NEFT', neft_in: 'NEFT', p2p_in: 'IMPS', settlement: 'NEFT', remittance: 'SWIFT', interest: 'INT',
  dividend: 'ACH', rent_in: 'UPI', pm_kisan: 'NEFT', crop_sale: 'RTGS', cash_deposit: 'CASH', refund: 'UPI',
  emi: 'NACH', sip: 'NACH', insurance: 'NACH', utility: 'UPI', food: 'UPI', shopping: 'UPI', travel: 'UPI', p2p_out: 'IMPS',
  atm: 'ATM', cc_bill: 'NEFT', rent_out: 'UPI', tax: 'NEFT', gst: 'NEFT', charges: 'CHG', bounce_charge: 'CHG', school_fee: 'NEFT',
}
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const MonTitle = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** Indian digit grouping: 1,23,45,678.00 */
export function inr(v: number): string {
  const [int, dec] = v.toFixed(2).split('.')
  const last3 = int.slice(-3)
  const rest = int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')
  return `${rest ? `${rest},` : ''}${last3}.${dec}`
}

const parts = (iso: string) => { const [y, m, d] = iso.split('-'); return { y, m, d, mi: Number(m) - 1 } }

export interface BankStyle {
  id: string
  bank: string
  render(t: RawTxn, rng: Rng): IngestTransaction
}

export const BANK_STYLES: Record<string, BankStyle> = {
  // DD/MM/YY, "12,345.00", DR/CR, hyphenated narrations, a transaction id
  saffron: {
    id: 'saffron', bank: 'Saffron Bank',
    render(t, r) {
      const p = parts(t.date)
      const ref = r.digits(12)
      const mode = MODE[t.kind]
      const body = phrase(t, MON[p.mi])
      const narration = mode === 'UPI' ? `UPI-${body}-${body.split(' ')[0].toLowerCase()}@oksaffron-SAFR0000${r.digits(3)}-${ref}-UPI`
        : mode === 'NACH' ? `ACH D- ${body}-${ref}`
        : mode === 'ATM' ? `NWD-${r.digits(4)}-ATM ${body}`
        : mode === 'CHG' || mode === 'INT' ? body
        : `${mode} ${t.dir === 'credit' ? 'CR' : 'DR'}-SAFR0000${r.digits(3)}-${body}-${ref}`
      return { txnId: `S${ref}`, date: `${p.d}/${p.m}/${p.y.slice(2)}`, amount: inr(t.amount), type: t.dir === 'credit' ? 'CR' : 'DR', narration }
    },
  },
  // "05 Apr 2026", plain numbers, Debit/Credit, BY/TO TRANSFER narrations, no id
  deccan: {
    id: 'deccan', bank: 'Deccan State Bank',
    render(t, r) {
      const p = parts(t.date)
      const ref = r.digits(10)
      const mode = MODE[t.kind]
      const body = phrase(t, MON[p.mi])
      const narration = t.dir === 'credit'
        ? (mode === 'INT' ? `CREDIT INTEREST--${body}` : `BY TRANSFER-${mode}*DECB000${r.digits(4)}*${ref}*${body}--`)
        : mode === 'ATM' ? `ATM WDL-ATM ${body} ${ref}`
        : mode === 'CHG' ? `DEBIT-${body}`
        : `TO TRANSFER-${mode}/DR/${ref}/${body}/DECB--`
      return { date: `${p.d} ${MonTitle[p.mi]} ${p.y}`, amount: t.amount, type: t.dir === 'credit' ? 'Credit' : 'Debit', narration }
    },
  },
  // DD-MM-YYYY, signed amounts and NO type column, slash narrations
  konkan: {
    id: 'konkan', bank: 'Konkan Bank',
    render(t, r) {
      const p = parts(t.date)
      const ref = r.digits(12)
      const mode = MODE[t.kind]
      const body = phrase(t, MON[p.mi])
      const narration = mode === 'IMPS' ? `MMT/IMPS/${ref}/${body}/KONK`
        : mode === 'ATM' ? `ATW/${r.digits(4)}/${body}`
        : `${mode}/${body}/${ref}`
      const signed = t.dir === 'debit' ? -t.amount : t.amount
      return { txnId: `K${ref}`, date: `${p.d}-${p.m}-${p.y}`, amount: signed.toFixed(2), narration }
    },
  },
  // DD.MM.YYYY, accounting negatives "(1,000.00)" for debits, no type, terse narrations, no id
  indus_coop: {
    id: 'indus_coop', bank: 'Indus Valley Co-operative Bank',
    render(t, r) {
      const p = parts(t.date)
      const mode = MODE[t.kind]
      const body = phrase(t, MON[p.mi])
      const narration = mode === 'ATM' ? 'CASH WDL ATM'
        : mode === 'CASH' ? 'BY CASH'
        : t.dir === 'credit' ? `BY CLG ${body}` : `TRF ${body} CHQ ${r.digits(6)}`
      return { date: `${p.d}.${p.m}.${p.y}`, amount: t.dir === 'debit' ? `(${inr(t.amount)})` : inr(t.amount), narration }
    },
  },
  // ISO dates, "Rs. 1,234.50", D/C, an explicit mode column, clean narrations, an id
  zenith: {
    id: 'zenith', bank: 'Zenith Bank',
    render(t, r) {
      const ref = r.digits(10)
      const mode = MODE[t.kind]
      const p = parts(t.date)
      return {
        txnId: `Z${ref}`, date: t.date, amount: `Rs. ${inr(t.amount)}`, type: t.dir === 'credit' ? 'C' : 'D',
        mode: mode === 'CHG' || mode === 'INT' ? undefined : mode, narration: `${mode}/${phrase(t, MON[p.mi])}/${ref}`,
      }
    },
  },
}

/**
 * Messy-export defects, injected deterministically at a rate set by the persona:
 *   * an unreadable row (impossible date or garbled amount): the ingest rejects it
 *   * an identical repeated payment on the same day: legitimately two transactions
 *   * odd spacing and case in the type column
 * Returns the rendered rows and how many are unreadable (the expected rejections).
 */
export function renderStatement(style: BankStyle, txns: RawTxn[], r: Rng, messiness: number): { items: IngestTransaction[]; unreadable: number } {
  const items: IngestTransaction[] = []
  let unreadable = 0
  for (const t of txns) {
    const row = style.render(t, r)
    if (row.type && r.chance(messiness * 0.3)) row.type = ` ${row.type.toLowerCase()} `
    items.push(row)
    if (t.dir === 'debit' && t.amount < 500 && r.chance(messiness * 0.15)) items.push({ ...style.render(t, r), txnId: undefined, narration: row.narration })
    if (r.chance(messiness * 0.02)) {
      unreadable++
      items.push(r.chance(0.5)
        ? { ...row, txnId: undefined, date: '31/02/2026' }
        : { ...row, txnId: undefined, amount: '--' })
    }
  }
  return { items, unreadable }
}
