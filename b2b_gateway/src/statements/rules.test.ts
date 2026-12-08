// Statement-specific flags (ADR 0014, Phase 2): cheques, bounces and returns, charges, interest, cash, own transfers.
// TODO(verify with real sample): patterns are checked against the fictional sandbox bank styles and generic wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import { statementFlags, namesOwnAccount, withoutMonthNames } from './rules.js'
import { BANK_STYLES, type Kind, type RawTxn } from '../sandbox/bankStyles.js'
import { Rng } from '../sandbox/rng.js'
import { counterpartyToken } from '../ingest/normalise.js'

const f = (n: string, dir: 'credit' | 'debit', mode?: string) => statementFlags(n, dir, mode).sort()

test('cheques: clearing and cheque wording, and the cheque mode', () => {
  assert.deepEqual(f('CHQ DEP CLG 123456 BHARAT TRADERS', 'credit', 'CHEQUE'), ['cheque'])
  assert.deepEqual(f('TRF LAKSHMI STORES CHQ 998877', 'debit'), ['cheque'])
  assert.deepEqual(f('IMPS-ANITA', 'debit'), [])
})

test('bounces and returns: cheque, mandate and EMI returns are told apart from the fee charged for them', () => {
  assert.deepEqual(f('CHQ RTN INWARD CLG UNPAID', 'debit', 'CHEQUE'), ['cheque', 'cheque_bounce'])
  assert.deepEqual(f('INWARD CHEQUE RETURNED DISHONOURED', 'debit'), ['cheque', 'cheque_bounce'])
  assert.deepEqual(f('ACH D RTN HDFC HOME LOAN EMI INSUFFICIENT FUNDS', 'credit'), ['emi_bounce', 'mandate_bounce'])
  assert.deepEqual(f('ECS RETURN NO FUNDS', 'debit'), ['mandate_bounce'])
  assert.deepEqual(f('NACH MANDATE REJECTED', 'debit'), ['mandate_bounce'])
  // the fee for a return is a return charge, not another bounce
  assert.deepEqual(f('CHQ RTN CHGS', 'debit'), ['cheque', 'return_charge'])
  assert.deepEqual(f('ACH RTN CHRGS HDFC', 'debit'), ['return_charge'])
  assert.deepEqual(f('RETURN CHARGES', 'debit'), ['return_charge'])
  // ordinary rows are not bounces
  assert.deepEqual(f('ACH D- HDFC HOME LOAN EMI-123456', 'debit'), [])
  assert.deepEqual(f('UPI-SWIGGY-123456789012-PAYMENT', 'debit'), [])
})

test('minimum-balance and penalty charges', () => {
  assert.deepEqual(f('MIN BAL CHRGS', 'debit'), ['min_balance_charge'])
  assert.deepEqual(f('MINIMUM BALANCE PENALTY', 'debit'), ['min_balance_charge', 'penalty_charge'])
  assert.deepEqual(f('NON MAINTENANCE OF AMB CHGS', 'debit'), ['min_balance_charge'])
  assert.deepEqual(f('LATE FEE CREDIT CARD', 'debit'), ['penalty_charge'])
  assert.deepEqual(f('PENAL INTEREST ON OVERDUE', 'debit'), ['penalty_charge'])
  assert.deepEqual(f('SMS ALERT CHRGS', 'debit'), [])
})

test('interest credits (a credit side only) and cash deposits and withdrawals', () => {
  assert.deepEqual(f('INT PD SB INTEREST', 'credit'), ['interest_credit'])
  assert.deepEqual(f('CREDIT INTEREST--INT PD', 'credit'), ['interest_credit'])
  assert.deepEqual(f('INTEREST CHARGED ON OVERDRAFT', 'debit'), [])
  assert.deepEqual(f('CASH DEPOSIT CDM 123456', 'credit'), ['cash_deposit'])
  assert.deepEqual(f('BY CASH', 'credit'), ['cash_deposit'])
  assert.deepEqual(f('ATM WDL MG ROAD 1234', 'debit', 'ATM'), ['cash_withdrawal'])
  assert.deepEqual(f('CASH WDL ATM', 'debit'), ['cash_withdrawal'])
  assert.deepEqual(f('SELF CHQ 123456', 'debit'), ['cash_withdrawal', 'cheque'])
  assert.deepEqual(f('ATW/1234/ATM CASH', 'debit'), ['cash_withdrawal'])
})

test('own-account wording, rent and SIP hints', () => {
  assert.deepEqual(f('TRF TO SELF A/C', 'debit'), ['own_transfer'])
  assert.deepEqual(f('NEFT-OWN ACCOUNT TRANSFER-SELF', 'credit'), ['own_transfer'])
  assert.deepEqual(f('UPI-RAVI KUMAR-RENT APR', 'debit'), ['rent_hint'])
  assert.deepEqual(f('UPI-TENANT-RENT MAY', 'credit'), ['rent_hint'])
  assert.deepEqual(f('NACH DR MUTUAL FUND SIP 1234', 'debit'), ['sip_hint'])
  assert.equal(namesOwnAccount('TRF FROM XX2381 SAVINGS', 'XX2381'), true)
  assert.equal(namesOwnAccount('TRF FROM XX9999', 'XX2381'), false)
  assert.equal(namesOwnAccount('TRF FROM XX2381', null), false)
})

test('the fictional sandbox bank styles: the same kinds are flagged in every layout', () => {
  const expectations: [Kind, 'credit' | 'debit', string[]][] = [
    ['bounce_charge', 'debit', ['return_charge']],
    ['cash_deposit', 'credit', ['cash_deposit']],
    ['interest', 'credit', ['interest_credit']],
    ['atm', 'debit', ['cash_withdrawal']],
    ['rent_out', 'debit', ['rent_hint']],
    ['rent_in', 'credit', ['rent_hint']],
  ]
  for (const style of Object.values(BANK_STYLES)) {
    for (const [kind, dir, expected] of expectations) {
      const t: RawTxn = { date: '2026-05-05', amount: 1234, dir, kind, cp: 'ACME' }
      const row = style.render(t, new Rng(`rules:${style.id}:${kind}`))
      // a style that does not print a narration for the kind (konkan prints the mode and the body) still carries the wording
      const flags = statementFlags(row.narration ?? '', dir, row.mode ?? null)
      for (const e of expected) assert.ok(flags.includes(e as never), `${style.id}/${kind}: "${(row.narration ?? '').replace(/\d{4,}/g, '#')}" should be ${e}, got ${flags.join(',')}`)
    }
  }
})

test('month names are removed so a payer token is the same every month (digits are already dropped by the shared token)', () => {
  const a = counterpartyToken(withoutMonthNames('NEFT-BLUEHILL SYSTEMS PVT LTD-SALARY APR-123456789012'))
  const b = counterpartyToken(withoutMonthNames('NEFT-BLUEHILL SYSTEMS PVT LTD-SALARY SEPTEMBER-987654321098'))
  assert.equal(a, b)
  assert.equal(a, 'BLUEHILL SYSTEMS SALARY')
  assert.notEqual(counterpartyToken('ACME SALARY APR'), counterpartyToken('ACME SALARY MAY'), 'without the month filter the token would differ')
  assert.equal(counterpartyToken(withoutMonthNames('ACME SALARY APR')), counterpartyToken(withoutMonthNames('ACME SALARY MAY')))
})
