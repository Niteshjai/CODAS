import { balanceContinuity, balanceReconciliation, periodGaps } from './detectors/balances.js'
import { cashSurge, windowDressing } from './detectors/timing.js'
import { chequeHoliday, dateOrder, dateValidity } from './detectors/dates.js'
import { duplicateRows } from './detectors/duplicates.js'
import { templatedAmounts } from './detectors/amounts.js'
import { narrationFormat } from './detectors/narration.js'
import { salaryPattern } from './detectors/salary.js'
import { circularFlow, roundTrip } from './detectors/flows.js'
import { pdfDates, pdfFonts, pdfIncremental, pdfOverlap, pdfPageImages, pdfPageMargins, pdfPageSize, pdfProducer } from './detectors/pdf.js'
import { evidenceIsClean } from './define.js'
import { INTEGRITY_METHODOLOGY_LABEL, STATEMENT_INTEGRITY_METHODOLOGY as M } from './methodology.js'
import { summarise } from './summary.js'
import type { Detector, DetectorRun, IntegrityInput, IntegrityResult, IntegritySignal, SignalSpec } from './types.js'

// The registry of detectors and the runner. Each detector is independent and pure: it gets the
// input and returns signals or "not evaluated" with a reason. The runner never lets one detector
// fail the run: an exception becomes "not evaluated: DETECTOR_ERROR" (the error code only: an error
// message could quote a value), and a signal whose evidence is not clean (see evidenceIsClean) is
// refused the same way.

export const DETECTORS: Detector[] = [
  // PDF-level
  pdfProducer, pdfDates, pdfIncremental, pdfFonts, pdfOverlap, pdfPageSize, pdfPageMargins, pdfPageImages,
  // data-level
  balanceContinuity, balanceReconciliation, dateOrder, dateValidity, chequeHoliday, duplicateRows, periodGaps, templatedAmounts,
  narrationFormat, salaryPattern, roundTrip, circularFlow, windowDressing, cashSurge,
]

export interface CatalogueEntry extends SignalSpec { signal_code: string; detector: string; detector_version: string; group: 'pdf' | 'data'; possible_benign_causes: string[] }

/** Every signal code with what it means and its benign causes (documented in docs/statement-integrity.md). */
export function signalCatalogue(detectors: Detector[] = DETECTORS): CatalogueEntry[] {
  return detectors.flatMap(d => Object.entries(d.signals).map(([code, spec]) => ({ ...spec, signal_code: code, detector: d.id, detector_version: d.version, group: d.group, possible_benign_causes: spec.benign })))
}

export function runIntegrity(input: IntegrityInput, detectors: Detector[] = DETECTORS): IntegrityResult {
  const signals: IntegritySignal[] = []
  const runs: DetectorRun[] = []
  for (const d of detectors) {
    const base = { detector: d.id, version: d.version, group: d.group }
    try {
      const out = d.run(input)
      if ('notEvaluated' in out) { runs.push({ ...base, status: 'not_evaluated', reason: out.notEvaluated }); continue }
      if (!out.signals.every(s => evidenceIsClean(s.evidence) && s.possible_benign_causes.length > 0)) { runs.push({ ...base, status: 'not_evaluated', reason: 'EVIDENCE_NOT_CLEAN' }); continue }
      signals.push(...out.signals)
      runs.push({ ...base, status: 'evaluated', signal_count: out.signals.length })
    } catch {
      runs.push({ ...base, status: 'not_evaluated', reason: 'DETECTOR_ERROR' })
    }
  }
  return {
    methodology: { id: M.id, version: M.version },
    reference: input.referenceKind === 'application_date'
      ? { kind: 'application_date', time: input.referenceTime, note: 'The application date sent with the upload is the reference for future dates and for the cash-deposit window.' }
      : { kind: 'upload_time', time: input.referenceTime, note: 'No application date was sent with the upload: the statement\'s upload time is the reference for future dates and for the cash-deposit window.' },
    integrity_summary: summarise(signals, runs, detectors), signals, detector_runs: runs,
  }
}

export { INTEGRITY_METHODOLOGY_LABEL }
