import type { Detection, StatementDoc } from '../types.js'
import { detectHeader, parseTable, type Role, type TableResult } from './table.js'

// Bank templates. A template recognises a document (detect: a score in [0, 1] and the non-sensitive
// reasons) and reads it (parse). The registry holds ONE template per fictional sandbox bank style
// (src/sandbox/bankStyles.ts: saffron, deccan, konkan, indus_coop, zenith) plus a generic
// table-based fallback.
//
// NO real-bank templates exist: no real bank's statement layout is described here, and none may be
// invented. Support for a real bank is added only from real sample statements the institution
// provides, and `verifiedAgainstRealSamples` stays false until a template has been checked against
// them. Every template below is therefore marked TODO(verify with real sample).

export interface BankTemplate {
  id: string
  version: string
  bankName: string
  /** Always false for now: no template has been checked against real statements */
  verifiedAgainstRealSamples: false
  detect(doc: StatementDoc): Detection
  parse(doc: StatementDoc, opts: { maxRows: number }): TableResult & { templateWarnings: string[] }
}

/** Text of the lines at the top of the first pages: where a bank prints its name. */
function topText(doc: StatementDoc): string {
  return doc.pages.slice(0, 2).flatMap(p => p.lines.slice(0, 25)).map(l => l.cells.map(c => c.text).join(' ')).join('\n')
}

function firstHeaderRoles(doc: StatementDoc): Role[] | null {
  for (const p of doc.pages.slice(0, 3)) for (const l of p.lines) {
    const h = detectHeader(l)
    if (h) return h.roles
  }
  return null
}

interface TableTemplateSpec {
  id: string
  bankName: string
  /** What the bank prints at the top of its statements */
  markers: RegExp[]
  /** The column roles the layout is expected to have */
  expectedRoles: Role[]
}

function tableTemplate(spec: TableTemplateSpec): BankTemplate {
  return {
    id: spec.id, version: '1.0.0', bankName: spec.bankName, verifiedAgainstRealSamples: false,
    detect(doc) {
      const evidence: string[] = []
      let score = 0
      if (spec.markers.some(m => m.test(topText(doc)))) { score += 0.6; evidence.push('bank_marker') }
      const roles = firstHeaderRoles(doc)
      if (roles) {
        const have = spec.expectedRoles.filter(r => roles.includes(r)).length
        const extra = roles.filter(r => !spec.expectedRoles.includes(r)).length
        const sim = have / (spec.expectedRoles.length + extra)
        score += 0.4 * sim
        evidence.push(`header_roles:${have}/${spec.expectedRoles.length}`)
      }
      return { score: Math.round(score * 1000) / 1000, evidence }
    },
    parse(doc, opts) {
      const result = parseTable(doc, opts)
      const templateWarnings = spec.expectedRoles.some(r => !result.headerRoles.includes(r)) && !result.noHeader ? ['TEMPLATE_HEADER_MISMATCH'] : []
      return { ...result, templateWarnings }
    },
  }
}

export const GENERIC_TEMPLATE: BankTemplate = {
  id: 'generic', version: '1.0.0', bankName: 'Generic table', verifiedAgainstRealSamples: false,
  detect(doc) {
    const roles = firstHeaderRoles(doc)
    return roles ? { score: Math.min(0.5, roles.length / 14), evidence: ['generic_table', `header_roles:${roles.length}`] } : { score: 0, evidence: ['no_header'] }
  },
  parse(doc, opts) { return { ...parseTable(doc, opts), templateWarnings: [] } },
}

// TODO(verify with real sample): all five. The layouts below are the invented ones the synthetic
// statement generator (src/sandbox/statementFiles.ts) renders for the fictional sandbox banks.
export const BANK_TEMPLATES: BankTemplate[] = [
  // DD/MM/YY, separate withdrawal / deposit columns, balance with Cr / Dr // TODO(verify with real sample)
  tableTemplate({ id: 'saffron', bankName: 'Saffron Bank', markers: [/\bSAFFRON\s+BANK\b/i], expectedRoles: ['date', 'narration', 'ref', 'debit', 'credit', 'balance'] }),
  // DD Mon YYYY, one amount plus a Debit / Credit type column // TODO(verify with real sample)
  tableTemplate({ id: 'deccan', bankName: 'Deccan State Bank', markers: [/\bDECCAN\s+STATE\s+BANK\b/i], expectedRoles: ['date', 'narration', 'amount', 'type', 'balance'] }),
  // DD-MM-YYYY, one signed amount, no type column // TODO(verify with real sample)
  tableTemplate({ id: 'konkan', bankName: 'Konkan Bank', markers: [/\bKONKAN\s+BANK\b/i], expectedRoles: ['date', 'narration', 'ref', 'amount', 'balance'] }),
  // DD.MM.YYYY, accounting brackets for debits, balance with Cr / Dr // TODO(verify with real sample)
  tableTemplate({ id: 'indus_coop', bankName: 'Indus Valley Co-operative Bank', markers: [/\bINDUS\s+VALLEY\s+CO-?OPERATIVE\s+BANK\b/i], expectedRoles: ['date', 'narration', 'amount', 'balance'] }),
  // ISO dates, "Rs." amounts, D / C type and a mode column // TODO(verify with real sample)
  tableTemplate({ id: 'zenith', bankName: 'Zenith Bank', markers: [/\bZENITH\s+BANK\b/i], expectedRoles: ['date', 'value_date', 'narration', 'mode', 'amount', 'type', 'balance'] }),
]

export const TEMPLATES: BankTemplate[] = [...BANK_TEMPLATES, GENERIC_TEMPLATE]
export const templateById = (id: string): BankTemplate | undefined => TEMPLATES.find(t => t.id === id)

/** Below this a bank template is not trusted and the generic parser is used. */
export const TEMPLATE_MIN_SCORE = 0.6

export function detectTemplate(doc: StatementDoc): { template: BankTemplate; detection: Detection } {
  let best: { template: BankTemplate; detection: Detection } | null = null
  for (const t of BANK_TEMPLATES) {
    const detection = t.detect(doc)
    if (!best || detection.score > best.detection.score) best = { template: t, detection }
  }
  if (best && best.detection.score >= TEMPLATE_MIN_SCORE) return best
  return { template: GENERIC_TEMPLATE, detection: GENERIC_TEMPLATE.detect(doc) }
}
