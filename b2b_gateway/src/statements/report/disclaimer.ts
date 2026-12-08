// Fixed wording shown with every analysis result (ADR 0014, Phase 4). DECISION SUPPORT ONLY: nothing in an
// API response, report or document says that a customer or a document is, or is not, acceptable. Changing this
// text is a documentation change (docs/statement-report.md); a test fails the build if any output contains
// words that would turn a measurement or a risk signal into a verdict.

/** The disclaimer of the report (JSON and PDF), of the analysis and of statement sets. */
export const STATEMENT_DISCLAIMER =
  'This report is decision support. It contains measurements and risk signals computed from a document the customer provided, and every figure rests on the assumptions listed with it. ' +
  'It is not a credit decision, not a recommendation and not a statement about the genuineness of the document or the person who supplied it. ' +
  'Results require review by a qualified person before they inform any decision, and a statement that is incomplete, unclassified or only partly read limits what they can show.'

/** The short, fixed notice of the integrity endpoint. */
export const INTEGRITY_DISCLAIMER =
  'Risk signals for human review, not conclusions. Each signal lists innocent causes that can produce the same pattern, and a result of "clear" only means no signal reached its threshold. No decision is made or implied.'

/** Words that must never appear in an API response, a report or an institution document (checked by tests). */
export const FORBIDDEN_WORDING = /fraud|fake|forg(?:e|ed|ery|eries)|verdict|approv|reject/i
