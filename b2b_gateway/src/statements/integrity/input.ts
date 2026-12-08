import type { ClassifiedTransaction } from '../store.js'
import type { StatementAnalysis } from '../analysis/engine.js'
import type { PdfExtract } from '../types.js'
import type { PdfStructure } from './pdfStructure.js'
import { narrationShape } from './shape.js'
import type { InputKind, IntegrityInput, IntegrityRow, ReferenceKind } from './types.js'

// Builds the detectors' input from what the analysis job already has: the classified rows, the
// narrations (in memory only: they are reduced to a shape and dropped here), the analysis result and,
// for a PDF, the stored extract and the structure counts.

export interface IntegrityInputSources {
  /** Rows in the order the statement lists them */
  rows: ClassifiedTransaction[]
  /** Row id to narration, decrypted (optional: without it the narration check is not evaluated) */
  narrations: Map<string, string> | null
  order: 'oldest_first' | 'newest_first'
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  bankId: string | null
  inputKind: InputKind
  referenceTime: string
  referenceKind?: ReferenceKind
  rejections: { code: string; pageNo: number; rowNo: number }[]
  analysis: StatementAnalysis | null
  pdf: { extract: PdfExtract; structure: PdfStructure | null } | null
  extraHolidays?: string[]
}

export function buildIntegrityInput(s: IntegrityInputSources): IntegrityInput {
  const listed = s.order === 'newest_first' ? [...s.rows].reverse() : s.rows
  const rows: IntegrityRow[] = listed.map(r => ({
    id: r.id, date: r.date, debitPaise: r.debitPaise, creditPaise: r.creditPaise, balancePaise: r.balancePaise, mode: r.mode, pageNo: r.pageNo, rowNo: r.rowNo,
    category: r.category, categoryGroup: r.categoryGroup, classifiedBy: r.classifiedBy, flags: r.flags, counterpartyHash: r.counterpartyHash,
    shape: s.narrations?.has(r.id) ? narrationShape(s.narrations.get(r.id)!, r.mode) : null,
  }))
  return {
    rows, periodStart: s.periodStart, periodEnd: s.periodEnd, openingBalancePaise: s.openingBalancePaise, closingBalancePaise: s.closingBalancePaise,
    bankId: s.bankId, inputKind: s.inputKind, referenceTime: s.referenceTime, referenceKind: s.referenceKind ?? 'upload_time', rejections: s.rejections,
    salaryGroups: s.analysis ? s.analysis.salary.sources.map(x => ({ payerRef: x.payerRef, transactionIds: x.evidence.transactionIds })) : null,
    pdf: s.pdf, extraHolidays: s.extraHolidays ?? [],
  }
}
