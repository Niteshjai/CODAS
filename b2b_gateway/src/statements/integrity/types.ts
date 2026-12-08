import type { PdfExtract } from '../types.js'
import type { PdfStructure } from './pdfStructure.js'

// Types of the document-integrity detectors (ADR 0014, Phase 3).
//
// RISK SIGNALS FOR HUMAN REVIEW: a signal is an inconsistency to look at, never a verdict. Output
// keys are snake_case because this is the shape stored and (from Phase 4) returned to institutions.

export type Severity = 'low' | 'medium' | 'high'
export const SEVERITIES: Severity[] = ['low', 'medium', 'high']
export type OverallLevel = 'clear' | 'review_suggested' | 'review_strongly_suggested'

/** One integrity signal. `evidence` holds ids, dates, amounts, page numbers, positions, counts and hashes: never text from the document. */
export interface IntegritySignal {
  signal_code: string
  severity: Severity
  evidence: Record<string, unknown>
  /** Plain language: what is inconsistent. Never says why. */
  explanation: string
  /** Innocent reasons that produce the same pattern */
  possible_benign_causes: string[]
  detector: string
  detector_version: string
}

export type DetectorOutcome = { signals: IntegritySignal[] } | { notEvaluated: string }

/** What a signal code means, shown in the catalogue and used for the "what to check manually" list. */
export interface SignalSpec {
  title: string
  /** What a reviewer should look at (one sentence, no verdict) */
  check: string
  benign: string[]
  /** How the severity is chosen (documented in statement-integrity.md) */
  severity_rule: string
}

export interface Detector {
  id: string
  version: string
  group: 'pdf' | 'data'
  /** One line: what it looks at */
  summary: string
  /** When it cannot run, in words (documented) */
  requires: string
  signals: Record<string, SignalSpec>
  run(input: IntegrityInput): DetectorOutcome
}

/** A row as the detectors see it: oldest first, no narration (only a derived, hashed shape key). */
export interface IntegrityRow {
  id: string
  /** YYYY-MM-DD */
  date: string
  debitPaise: number | null
  creditPaise: number | null
  balancePaise: number | null
  mode: string
  pageNo: number
  rowNo: number
  category: string | null
  categoryGroup: string | null
  classifiedBy: 'rules' | 'global_map' | 'ai' | 'fallback' | 'reviewer' | null
  flags: string[]
  counterpartyHash: string | null
  /** Shape of the narration (see shape.ts), never the narration */
  shape: NarrationShape | null
}

export interface NarrationShape {
  /** short hash of the shape key (the key itself is a structure like "-|4|N", no words) */
  key: string
  delimiter: string
  segments: number
  tail: 'N' | 'W' | 'M'
  /** the narration starts with the mode word followed directly by the delimiter */
  modePrefixed: boolean
}

export type ReferenceKind = 'upload_time' | 'application_date'

export type InputKind = 'digital_pdf' | 'scanned_pdf' | 'csv' | 'xlsx'

export interface IntegrityInput {
  rows: IntegrityRow[]
  periodStart: string | null
  periodEnd: string | null
  openingBalancePaise: number | null
  closingBalancePaise: number | null
  /** Template id of the detected bank ('generic' when none matched) */
  bankId: string | null
  inputKind: InputKind
  /** The reference instant (ISO 8601) for "future" dates and the cash-surge window: the application date when the institution sent one (methodology 1.1.0), otherwise the upload time. */
  referenceTime: string
  /** Which of the two referenceTime is; absent means the upload time */
  referenceKind?: ReferenceKind
  /** Rows the parser rejected: code and position only */
  rejections: { code: string; pageNo: number; rowNo: number }[]
  /** Payers Phase 2 labelled as salary: the ids of their credits */
  salaryGroups: { payerRef: string; transactionIds: string[] }[] | null
  /** Digital PDFs only */
  pdf: { extract: PdfExtract; structure: PdfStructure | null } | null
  /** Extra non-banking days (YYYY-MM-DD). Starts empty: no holiday list is shipped. */
  extraHolidays: string[]
}

export interface DetectorRun { detector: string; version: string; group: 'pdf' | 'data'; status: 'evaluated' | 'not_evaluated'; reason?: string; signal_count?: number }

export interface IntegritySummary {
  overall_level: OverallLevel
  rule: string
  counts_by_severity: Record<Severity, number>
  signal_count: number
  top_signals: { signal_code: string; severity: Severity; detector: string; explanation: string }[]
  what_to_check_manually: { signal_code: string; check: string }[]
  detectors_evaluated: number
  detectors_not_evaluated: number
  limited_coverage: boolean
  notice: string
}

export interface IntegrityResult {
  methodology: { id: string; version: string }
  reference: { kind: ReferenceKind; time: string; note: string }
  integrity_summary: IntegritySummary
  signals: IntegritySignal[]
  detector_runs: DetectorRun[]
}
