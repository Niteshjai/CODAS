import 'dotenv/config'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tenantContext } from '../tenancy/context.js'
import {
  ItemRejected, accountIdentity, assertDateInRange, classify, counterpartyHash, counterpartyToken, normaliseDetails,
  parseAmount, parseDate, parseDirection, parseMode, transactionFingerprint,
} from './normalise.js'
import { textPdf } from '../consent/pdf.js'

const code = (fn: () => unknown) => { try { fn(); return 'OK' } catch (e) { return e instanceof ItemRejected ? e.code : `UNEXPECTED ${(e as Error).message}` } }
const ctxA = tenantContext('00000000-0000-4000-8000-00000000000a', 'sandbox')
const ctxB = tenantContext('00000000-0000-4000-8000-00000000000b', 'sandbox')

test('amounts: Indian grouping, currency marks, Dr/Cr suffixes, accounting negatives', () => {
  assert.deepEqual(parseAmount(1234.5), { value: 1234.5, negative: false })
  assert.deepEqual(parseAmount('1,23,456.50'), { value: 123456.5, negative: false })
  assert.deepEqual(parseAmount('Rs. 500'), { value: 500, negative: false })
  assert.deepEqual(parseAmount('₹ 2,000'), { value: 2000, negative: false })
  assert.deepEqual(parseAmount('INR 75.50'), { value: 75.5, negative: false })
  assert.deepEqual(parseAmount('(1,000.00)'), { value: 1000, negative: true })
  assert.deepEqual(parseAmount('-250'), { value: 250, negative: true })
  assert.deepEqual(parseAmount('999.00 Dr'), { value: 999, negative: false })
  for (const bad of ['abc', '', '1.2.3', null, {}, '1e400', Number.NaN]) assert.equal(code(() => parseAmount(bad)), 'INVALID_AMOUNT', String(bad))
})

test('dates: ISO, day-first numeric, month names, two-digit years; impossible dates rejected', () => {
  assert.equal(parseDate('2026-04-05'), '2026-04-05')
  assert.equal(parseDate('2026-04-05T10:30:00+05:30'), '2026-04-05')
  assert.equal(parseDate('05/04/2026'), '2026-04-05')
  assert.equal(parseDate('5-4-2026'), '2026-04-05')
  assert.equal(parseDate('05.04.26'), '2026-04-05')
  assert.equal(parseDate('05-Apr-2026'), '2026-04-05')
  assert.equal(parseDate('5 Sept 2026'), '2026-09-05')
  for (const bad of ['31/02/2026', '2026-13-01', 'yesterday', '04/05', 20260405]) assert.equal(code(() => parseDate(bad)), 'INVALID_DATE', String(bad))
  assert.equal(code(() => assertDateInRange('2099-01-01')), 'DATE_OUT_OF_RANGE')
  assert.equal(code(() => assertDateInRange('1989-12-31', { notBefore: '1990-01-01' })), 'DATE_OUT_OF_RANGE')
})

test('direction from type codes, or from the sign when there is no type', () => {
  assert.equal(parseDirection('CR', false), 'credit')
  assert.equal(parseDirection('Dr.', false), 'debit')
  assert.equal(parseDirection('withdrawal', false), 'debit')
  assert.equal(parseDirection(undefined, true), 'debit')
  assert.equal(parseDirection(undefined, false), 'credit')
  assert.equal(parseDirection('  ', true), 'debit')
  assert.equal(code(() => parseDirection('X', false)), 'INVALID_DIRECTION')
})

test('classification from narration and mode', () => {
  const c = (dir: 'credit' | 'debit', narration: string, mode?: string) => classify(dir, parseMode(mode, narration), narration)
  assert.equal(c('credit', 'NEFT-SALARY FOR MAR 2026-ACME TECH'), 'salary')
  assert.equal(c('credit', 'SB INT PD 01-04-2026'), 'interest')
  assert.equal(c('debit', 'ACH D- HDFC LTD HOME LOAN EMI 778899'), 'emi')
  assert.equal(c('debit', 'UPI/412345678901/SWIGGY/swiggy@icici'), 'food')
  assert.equal(c('debit', 'NACH DR SOMEFIN 123'), 'mandate_debit')
  assert.equal(c('debit', 'ATM WDL 12345 MUMBAI'), 'cash_withdrawal')
  assert.equal(c('debit', 'LIC PREMIUM 998877'), 'insurance_premium')
  assert.equal(c('debit', 'IMPS/P2A/ramesh kumar'), 'transfer_out')
  assert.equal(c('credit', 'SOMETHING ODD'), 'other_income')
  assert.equal(c('credit', 'BY TRANSFER-NEFT*PENSION NOV CPAO--'), 'pension')
  assert.equal(c('credit', 'SWIFT/INWARD REMITTANCE DESERTLINK/123'), 'remittance')
  assert.equal(c('credit', 'BY CLG PM KISAN DBT'), 'government_benefit')
  assert.equal(c('credit', 'RTGS/APMC LASALGAON/99'), 'agri_produce_sale')
  assert.equal(c('debit', 'ACH RTN CHRGS ZENITH PERSONAL LOAN'), 'fees_charges')
  assert.equal(c('debit', 'SIP BLUEHILL AMC MUTUAL FUND'), 'investment')
  assert.equal(c('debit', 'MMT/IMPS/412345678901/RAVI SHARMA/KONK'), 'transfer_out')
  assert.equal(parseMode('Cheque', ''), 'cheque')
  assert.equal(parseMode(undefined, 'NEFT CR XYZ'), 'neft')
})

test('counterparty token drops digits (account, card, mobile numbers) and noise words; hash is per tenant', () => {
  assert.equal(counterpartyToken('UPI/9876543210/RAMESH KUMAR/ramesh@okaxis'), 'RAMESH KUMAR RAMESH')
  assert.equal(counterpartyToken('NEFT 123456789012 ACME CORP'), 'ACME CORP')
  assert.equal(counterpartyToken('12345 67890'), null)
  assert.ok(!/\d/.test(counterpartyToken('IMPS 50100234567890 TO SHARMA 9988776655') ?? ''))
  assert.notEqual(counterpartyHash(ctxA, 'NEFT ACME CORP'), counterpartyHash(ctxB, 'NEFT ACME CORP'))
  assert.equal(counterpartyHash(ctxA, 'NEFT ACME CORP 1'), counterpartyHash(ctxA, 'NEFT ACME CORP 2'))
})

test('account identity: keyed hash for de-duplication, only the last 4 characters kept', () => {
  const a = accountIdentity(ctxA, 'HDFC Bank', '5010-0234-5678-90')
  assert.equal(a.maskedRef, 'XX7890')
  assert.match(a.refHash, /^[0-9a-f]{64}$/)
  assert.equal(accountIdentity(ctxA, ' hdfc  bank ', '50100234567890').refHash, a.refHash, 'formatting does not matter')
  assert.notEqual(accountIdentity(ctxB, 'HDFC Bank', '50100234567890').refHash, a.refHash, 'per tenant')
  assert.equal(code(() => accountIdentity(ctxA, 'Bank', '---')), 'INVALID_ACCOUNT_REF')
})

test('transaction fingerprints: bank id when given; identical same-day transactions stay distinct', () => {
  const t = { date: '2026-04-01', direction: 'debit' as const, amount: 20, narration: 'UPI TEA STALL' }
  assert.notEqual(transactionFingerprint('h', t, 0), transactionFingerprint('h', t, 1))
  assert.equal(transactionFingerprint('h', t, 0), transactionFingerprint('h', { ...t }, 0))
  assert.equal(transactionFingerprint('h', { ...t, txnId: 'T1' }, 0), transactionFingerprint('h', { ...t, amount: 99, txnId: 'T1' }, 3))
})

test('account details: known fields only, each in its type', () => {
  const r = normaliseDetails({ interestRate: '7.25', maturityDate: '01/04/2030', premiumFrequency: 'Half-Yearly', tenureMonths: '240', units: 10.5, holderPan: 'x', emiAmount: -5 })
  assert.deepEqual(r.attributes, { interestRate: 7.25, maturityDate: '2030-04-01', premiumFrequency: 'half_yearly', tenureMonths: 240, units: 10.5 })
  assert.deepEqual(r.ignored, ['holderPan'])
  assert.deepEqual(r.invalid, ['emiAmount'])
})

test('PDF writer: valid structure, correct xref offsets, page breaks, ASCII only', () => {
  const lines = Array.from({ length: 120 }, (_, i) => ({ text: `Line ${i} (with parens) \\ and ₹ and ü` }))
  const pdf = textPdf(lines, { title: 'T', creationDate: new Date('2026-01-01T00:00:00Z') }).toString('latin1')
  assert.ok(pdf.startsWith('%PDF-1.4'))
  assert.ok(pdf.trimEnd().endsWith('%%EOF'))
  const startxref = Number(/startxref\n(\d+)/.exec(pdf)![1])
  assert.ok(pdf.slice(startxref).startsWith('xref'))
  const entries = [...pdf.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map(m => Number(m[1]))
  entries.forEach((off, i) => assert.ok(pdf.slice(off).startsWith(`${i + 1} 0 obj`), `object ${i + 1} offset`))
  assert.match(pdf, /\/Count [2-9]/, 'more than one page')
  assert.ok(pdf.includes('\\(with parens\\)'))
  assert.ok(pdf.includes('Rs.') && !pdf.includes('ü'))
})
