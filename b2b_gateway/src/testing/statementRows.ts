import { createHash } from 'node:crypto'
import { counterpartyToken } from '../ingest/normalise.js'
import { TRUTH, type PersonaRow, type StatementPersona, type TruthLabel } from '../sandbox/statementPersonas.js'
import { statementFlags, withoutMonthNames, type RowFlag } from '../statements/rules.js'
import type { AnalysisRow } from '../statements/analysis/engine.js'

// Pure helpers for the analysis tests: turn a persona into the classified rows the engine receives,
// using the persona's answer key as the classifier and the real statement rules for flags. The
// counterparty "hash" is a plain SHA-256 of the digit-free token (the real one is keyed; the engine treats it as opaque).

export const rowId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`

export interface RowOptions {
  /** Override the label of rows of these kinds (e.g. to make them AI-labelled) */
  override?: Partial<Record<PersonaRow['kind'], Partial<AnalysisRow> & { label?: Partial<TruthLabel> }>>
  withBalances?: boolean
}

export function personaRows(p: StatementPersona, o: RowOptions = {}): AnalysisRow[] {
  let bal = p.script.openingPaise
  return p.rows.map((r, i) => {
    bal += (r.creditPaise ?? 0) - (r.debitPaise ?? 0)
    const t = TRUTH[r.kind]
    const dir = r.creditPaise ? 'credit' : 'debit'
    const flags: RowFlag[] = statementFlags(r.narration, dir, r.mode)
    if (t.isRecurring) flags.push('recurring')
    if (t.isEmi) flags.push('emi')
    const ov = o.override?.[r.kind]
    const row: AnalysisRow = {
      id: rowId(i), date: r.date, debitPaise: r.debitPaise ?? null, creditPaise: r.creditPaise ?? null, balancePaise: o.withBalances === false ? null : bal,
      mode: r.mode, pageNo: 1, rowNo: i + 1, category: t.category, subcategory: t.subcategory, categoryGroup: t.categoryGroup, confidence: t.confidence,
      classifiedBy: t.layer, needsReview: t.confidence < 70, flags, counterpartyHash: createHash('sha256').update(counterpartyToken(withoutMonthNames(r.narration)) ?? '').digest('hex'),
    }
    return ov ? { ...row, ...ov } : row
  })
}

export const DEFAULT_SETTINGS = { largeTxnThresholdPaise: null, lowBalanceThresholdPaise: null, countPossibleOwnTransfersAsIncome: false } as const

/** A bare row for hand-made fixtures */
export function fixtureRow(i: number, date: string, dir: 'credit' | 'debit', amountPaise: number, o: Partial<AnalysisRow> = {}): AnalysisRow {
  return {
    id: rowId(1000 + i), date, debitPaise: dir === 'debit' ? amountPaise : null, creditPaise: dir === 'credit' ? amountPaise : null, balancePaise: null, mode: 'OTHER',
    pageNo: 1, rowNo: i, category: dir === 'credit' ? 'OTHER_INCOME' : 'OTHER_EXPENSE', subcategory: 'Other', categoryGroup: dir === 'credit' ? 'revenue' : 'expense', confidence: 90,
    classifiedBy: 'rules', needsReview: false, flags: [], counterpartyHash: null, ...o,
  }
}
