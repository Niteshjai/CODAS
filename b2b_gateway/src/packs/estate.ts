import { textPdf, type PdfLine } from '../consent/pdf.js'
import { inrText, round2, valueOf, type HoldingLike } from './format.js'

// Legal / estate pack: an asset inventory, nominee status, and leads to possibly unclaimed
// assets. Leads are LEADS, NOT PROOF: each carries a confidence label and the rule that raised it.
// Anything from land records, property or self-declared values is labelled as unverified.

export const ESTATE_METHODOLOGY = { id: 'estate-report', version: '1.0.0' } as const
export const LEAD_DISCLAIMER = 'Lead, not proof: confirm with the institution, registry or record holder before relying on it.'
export const PROPERTY_DISCLAIMER = 'Property and land details are as reported or self-declared and have not been verified against land records. Lead, not proof.'

type Confidence = 'high' | 'medium' | 'low'

export function computeEstateReport(holdings: HoldingLike[], asOf: string) {
  const assets = holdings.filter(h => h.data_scope !== 'liabilities')
  const liabilities = holdings.filter(h => h.data_scope === 'liabilities')
  const item = (h: HoldingLike) => ({
    holdingId: h.id, category: h.data_scope, type: h.asset_type, institution: h.institution_name, maskedRef: h.masked_ref,
    ownership: h.holding ?? 'unknown', nominee: h.nominee_status, value: h.current_value === null ? null : valueOf(h),
    valueSource: h.value_source, asOf: h.valued_at,
    verification: h.value_source === 'self_declared' || h.data_scope === 'property' ? 'unverified' : 'reported_by_institution',
  })

  const leads: { holdingId: string; type: string; institution: string | null; maskedRef: string | null; rule: string; confidence: Confidence; estimatedValue: number | null; explanation: string; disclaimer: string }[] = []
  const rank: Record<Confidence, number> = { low: 0, medium: 1, high: 2 }
  // One lead per holding: further rules on the same holding add to its explanation
  const lead = (h: HoldingLike, rule: string, confidence: Confidence, estimatedValue: number | null, explanation: string) => {
    const c: Confidence = h.value_source === 'self_declared' ? 'low' : confidence
    const existing = leads.find(l => l.holdingId === h.id)
    if (existing) {
      existing.explanation = `${existing.explanation} ${explanation}`
      if (rank[c] > rank[existing.confidence]) existing.confidence = c
      return
    }
    leads.push({ holdingId: h.id, type: h.asset_type, institution: h.institution_name, maskedRef: h.masked_ref, rule, confidence: c, estimatedValue, explanation, disclaimer: LEAD_DISCLAIMER })
  }

  for (const h of assets) {
    const a = h.attributes
    if (a.accountStatus === 'dormant') {
      lead(h, 'DORMANT_ACCOUNT', 'high', valueOf(h) || null, `The ${h.asset_type.replace(/_/g, ' ')} is marked dormant; balances in long-dormant accounts may need a claim to the bank.`)
    }
    if (h.asset_type === 'term_deposit' && typeof a.maturityDate === 'string' && a.maturityDate < asOf) {
      lead(h, 'MATURED_DEPOSIT_NOT_RENEWED', 'high', valueOf(h) || null, `The deposit matured on ${a.maturityDate} and still shows a balance.`)
    }
    if (h.data_scope === 'insurance' && typeof a.policyEndDate === 'string' && a.policyEndDate < asOf && typeof a.maturityAmount === 'number') {
      lead(h, 'POLICY_ENDED_WITH_MATURITY_AMOUNT', 'medium', a.maturityAmount, `The policy ended on ${a.policyEndDate} with a maturity amount; it may or may not have been paid out.`)
    }
    if (h.asset_type === 'equity' && /physical|registrar/i.test(h.institution_name ?? '')) {
      lead(h, 'PHYSICAL_SHARES', 'medium', valueOf(h) || null, 'Shares held in physical form: unclaimed dividends or shares may have been transferred to the Investor Education and Protection Fund.')
    }
  }

  const noNominee = assets.filter(h => h.nominee_status !== 'registered')
  const total = assets.reduce((s, h) => s + valueOf(h), 0)
  const debt = liabilities.reduce((s, h) => s + valueOf(h), 0)
  const hasProperty = assets.some(h => h.data_scope === 'property')

  return {
    methodology: { ...ESTATE_METHODOLOGY },
    asOf,
    summary: {
      assets: round2(total), liabilities: round2(debt), netEstate: round2(total - debt), holdings: assets.length,
      withoutRegisteredNominee: noNominee.length, valueWithoutRegisteredNominee: round2(noNominee.reduce((s, h) => s + valueOf(h), 0)),
      leads: leads.length,
    },
    inventory: assets.map(item),
    liabilities: liabilities.map(item),
    nomineeGaps: noNominee.map(item),
    probableUnclaimed: leads,
    disclaimers: [LEAD_DISCLAIMER, ...(hasProperty ? [PROPERTY_DISCLAIMER] : []),
      'This report lists only what the customer consented to share. It is not a legal opinion or a valuation.'],
  }
}

export type EstateResult = ReturnType<typeof computeEstateReport>

export function estateFacts(r: EstateResult) {
  return {
    headline: `Estate inventory of ${r.summary.holdings} holdings worth about ${inrText(r.summary.assets)}, with liabilities of ${inrText(r.summary.liabilities)}.`,
    reasons: [
      r.summary.withoutRegisteredNominee ? `${r.summary.withoutRegisteredNominee} holdings worth about ${inrText(r.summary.valueWithoutRegisteredNominee)} have no registered nominee.` : 'Every holding has a registered nominee.',
      ...(r.probableUnclaimed.length ? [`${r.probableUnclaimed.length} possible unclaimed or forgotten assets were found; each is a lead to verify, not proof.`] : []),
      ...r.probableUnclaimed.slice(0, 4).map(l => l.explanation),
    ],
  }
}

export const estateTemplate = (r: EstateResult) => [estateFacts(r).headline, ...estateFacts(r).reasons].join(' ')

export function estatePdf(r: EstateResult & { narrative: { text: string; source: string; model?: string | null } }, meta: { reportId: string; organisation: string; customerId: string; issuedAt: Date }): Buffer {
  const lines: PdfLine[] = [
    { text: 'Estate and asset discovery report', size: 18, bold: true, gap: 6 },
    { text: `Prepared for: ${meta.organisation}`, bold: true },
    { text: `Report ${meta.reportId}, customer reference ${meta.customerId}, as of ${r.asOf}`, size: 9 },
    { text: `Methodology ${r.methodology.id} ${r.methodology.version}`, size: 9, gap: 10 },
    { text: 'Summary', size: 12, bold: true },
    { text: r.narrative.text, gap: 4 },
    { text: `Assets ${inrText(r.summary.assets)}; liabilities ${inrText(r.summary.liabilities)}; net ${inrText(r.summary.netEstate)}.`, gap: 10 },
    { text: 'Inventory', size: 12, bold: true },
    ...r.inventory.map(i => ({ text: `- ${i.type.replace(/_/g, ' ')} at ${i.institution ?? 'unknown'} ${i.maskedRef ?? ''}: ${i.value === null ? 'value unknown' : inrText(i.value)}; nominee ${i.nominee.replace(/_/g, ' ')}; ${i.verification.replace(/_/g, ' ')}` })),
    { text: '', gap: 6 },
    { text: 'Possible unclaimed or forgotten assets (leads)', size: 12, bold: true },
    ...(r.probableUnclaimed.length ? r.probableUnclaimed.map(l => ({ text: `- [${l.confidence} confidence] ${l.explanation}${l.estimatedValue ? ` About ${inrText(l.estimatedValue)}.` : ''}` })) : [{ text: 'None found in the shared data.' }]),
    { text: '', gap: 6 },
    { text: 'Liabilities', size: 12, bold: true },
    ...(r.liabilities.length ? r.liabilities.map(i => ({ text: `- ${i.type.replace(/_/g, ' ')} at ${i.institution ?? 'unknown'}: ${i.value === null ? 'unknown' : inrText(i.value)} outstanding` })) : [{ text: 'None in the shared data.' }]),
    { text: '', gap: 10 },
    ...r.disclaimers.map(d => ({ text: d, size: 8 })),
    { text: `Summary text: ${r.narrative.source === 'llm' ? `written by ${r.narrative.model ?? 'an AI model'} from the computed figures only` : 'generated from fixed templates'}. Issued ${meta.issuedAt.toISOString()}.`, size: 8 },
  ]
  return textPdf(lines, { title: `Estate report ${meta.reportId}`, creationDate: meta.issuedAt })
}
