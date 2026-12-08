import { Info } from 'lucide-react'
import { StatusPill, type Tone } from '../ui'

// Shared pieces of the statement pages. DECISION SUPPORT: nothing on these pages decides anything about a customer.
// Reviewer outcomes are "Reviewed: benign", "Reviewed: concern" and "Escalated".

export type ReviewOutcome = 'reviewed_benign' | 'reviewed_concern' | 'escalated'
export const OUTCOME_LABEL: Record<ReviewOutcome, string> = {
  reviewed_benign: 'Reviewed: benign', reviewed_concern: 'Reviewed: concern', escalated: 'Escalated',
}
const OUTCOME_TONE: Record<ReviewOutcome, Tone> = { reviewed_benign: 'green', reviewed_concern: 'amber', escalated: 'blue' }
export const SEVERITY_TONE: Record<string, Tone> = { low: 'grey', medium: 'amber', high: 'red' }

export function OutcomePill({ outcome }: { outcome: string }) {
  const o = outcome as ReviewOutcome
  return <StatusPill status={OUTCOME_LABEL[o] ?? outcome} tone={OUTCOME_TONE[o] ?? 'grey'} />
}

export function DecisionSupportNotice() {
  return (
    <div role="note" className="mb-4 flex items-start gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-foreground">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-600 dark:text-sky-300" aria-hidden="true" />
      <p>Decision support, requires human review. These are signals for a person to look at, with possible innocent explanations; they are not findings and make no decision about the customer.</p>
    </div>
  )
}

export interface ConsoleStatementListItem {
  statementId: string; customerId: string; status: string; sourceFormat: string; inputKind: string; bankDetected: string | null; accountMasked: string | null
  period: { start: string | null; end: string | null }; pageCount: number | null; parseConfidence: number | null; receivedAt: string
  integrityLevel: string | null; signalCount: number | null; unreviewedSignals: number; revision: number | null
}

export interface ReviewHistoryItem { outcome: ReviewOutcome; label: string; note: string | null; memberId: string; at: string }
export interface DetailSignal {
  signalKey: string; detector: string; signalCode: string; severity: string; evidence: Record<string, unknown>; explanation: string
  possibleBenignCauses: string[]; rows: string[]; pages: number[]
  review: { outcome: ReviewOutcome; label: string; reviewedAt?: string; at?: string } | null
  history: ReviewHistoryItem[]
}
export interface PageGeometry { pageNo: number; width: number; height: number; hasImage: boolean }
export interface StatementDetailData {
  statement: {
    statementId: string; customerId: string; status: string; sourceFormat: string; inputKind: string; bankDetected: string | null; accountMasked: string | null
    period: { start: string | null; end: string | null }; pageCount: number | null; parseConfidence: number | null; applicationDate: string | null; failureCode: string | null
    receivedAt: string; updatedAt: string
  }
  quality: Record<string, unknown> | null
  pages: PageGeometry[]
  analysis: {
    analysedAt: string; revision: number; overrideCount: number; methodology: { version?: string } | string | null
    monthsCovered: number; fullMonths: number; verifiedIncomeMonthlyPaise: number | null; salaryDetected: boolean; salaryMonthlyPaise: number | null
    foir: number | null; obligationsMonthlyPaise: number | null; averageMonthEndBalancePaise: number | null; unverifiedCandidates: number
    unclassifiedShare: number; needsReviewShare: number; aiLabelledShare: number
  } | null
  integrity: {
    computedAt: string; methodology: { version?: string } | string | null; summary: { overall_level?: string; signal_counts?: Record<string, number> } & Record<string, unknown>
    signals: DetailSignal[]
  } | null
  disclaimer: string
}
export interface ConsoleRow {
  id: string; pageNo: number; rowNo: number; date: string; valueDate: string | null
  debitPaise: number | null; creditPaise: number | null; balancePaise: number | null; mode: string
  category: string | null; subcategory: string | null; categoryGroup: string | null; classifiedBy: string | null; confidence: number | null; needsReview: boolean; flags: string[]
  merchant: string | null; narration?: string; yTop: number | null; yBottom: number | null
  override: { overrideId: string; kind: string; category: string | null; subcategory: string | null; categoryGroup: string | null; createdAt: string } | null
}
export interface TaxonomyCategory { id: string; label: string; group: string; subcategories: string[] }
export interface DetectorStat { month: string; detector: string; signalCode: string; reviewedBenign: number; reviewedConcern: number; escalated: number; unreviewed: number; total: number; benignShare: number | null }

export const OVERRIDE_KIND_LABEL: Record<string, string> = {
  reclassify: 'Reclassified', non_income: 'Marked not income', confirm_income: 'Confirmed as income', own_transfer: 'Marked own transfer', revert: 'Reverted',
}
