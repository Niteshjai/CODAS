import { createHash } from 'node:crypto'

// Sample pack responses for the docs, produced by running the REAL pack functions (lending,
// estate, wealth) on the deterministic sandbox personas, offline: no database, no network, no
// LLM. The persona's ingest payload is normalised with the same parsers the ingest pipeline uses
// (src/ingest/normalise.ts), minus the database and the keyed hashes, so the numbers match what a
// sandbox customer would produce. Narratives are the deterministic template text (source
// "template"). Ids are derived from the persona, so the output is stable.

export const SAMPLE_AS_OF = '2026-11-30'
const CUSTOMER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const CONSENT_ID = '1fbdf851-192a-4765-ad85-27de70e804c1'
const RESULT_ID = '0b8f3a52-6d1e-4c7a-9a0e-5b2d4f6e8a10'
const CREATED = '2026-11-30T09:30:00.000Z'
const COMPLETED = '2026-11-30T09:30:04.000Z'

const uuidOf = (seed: string) => {
  const h = createHash('sha256').update(seed).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Shorten long arrays so a sample stays readable; the docs say so wherever it is used. */
export function trimArrays(v: unknown, n = 2): unknown {
  if (Array.isArray(v)) return v.slice(0, n).map(x => trimArrays(x, n))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimArrays(x, n)]))
  return v
}

async function personaData(personaId: string) {
  const [{ generatePersona }, norm, vocab, { computeCashflow }] = await Promise.all([
    import('../sandbox/personas.js'), import('../ingest/normalise.js'), import('../consent/vocabulary.js'), import('../insights/cashflow.js'),
  ])
  const gen = generatePersona(personaId, { asOf: SAMPLE_AS_OF, consentId: CONSENT_ID })
  const holdings: import('../packs/format.js').HoldingLike[] = []
  const txns: import('../insights/cashflow.js').TxnRow[] = []
  for (const payload of gen.payloads) {
    payload.accounts.forEach((acc, i) => {
      const scope = vocab.scopeOfAssetType(acc.type)
      if (!scope) return
      const ref = acc.accountRef.toUpperCase().replace(/[^A-Z0-9]/g, '')
      let value: number | null = null
      try { if (acc.currentValue !== undefined) value = norm.parseAmount(acc.currentValue).value } catch { /* unreadable value */ }
      holdings.push({
        id: uuidOf(`${personaId}|${payload.source}|${i}|${acc.type}|${ref}`), data_scope: scope, asset_type: acc.type, institution_name: acc.institution.trim(),
        masked_ref: `XX${ref.slice(-4)}`, holding: acc.holding ?? 'unknown', nominee_status: acc.nominee ?? 'unknown', current_value: value,
        value_source: payload.source === 'self_declared' ? 'self_declared' : 'reported', valued_at: acc.valuedAt ? norm.parseDate(acc.valuedAt) : SAMPLE_AS_OF,
        attributes: norm.normaliseDetails(acc.details).attributes,
      })
      for (const t of acc.transactions?.items ?? []) {
        try {
          const amount = norm.parseAmount(t.amount)
          if (amount.value === 0) continue
          const direction = norm.parseDirection(t.type, amount.negative)
          const narration = typeof t.narration === 'string' ? t.narration : ''
          const mode = norm.parseMode(t.mode, narration)
          const token = norm.counterpartyToken(narration)
          txns.push({
            booked_on: norm.parseDate(t.date), direction, amount: amount.value, category: norm.classify(direction, mode, narration),
            counterparty_hash: token ? createHash('sha256').update(token).digest('hex') : null,
          })
        } catch { /* an unreadable row, rejected by the real pipeline too */ }
      }
    })
  }
  const cashflow = txns.length ? computeCashflow(txns, { months: 12, today: SAMPLE_AS_OF }) : null
  return { holdings, cashflow, persona: gen.persona }
}

export interface PackSample { pack: string; title: string; persona: string; personaLabel: string; request: string; note: string; response: unknown; excerpt?: boolean }

export async function packSamples(): Promise<PackSample[]> {
  const [{ computeLendingAssessment, lendingTemplate }, { computeEstateReport, estateTemplate }, { computeWealthSummary }] = await Promise.all([
    import('../packs/lending.js'), import('../packs/estate.js'), import('../packs/wealth.js'),
  ])
  const consent = { id: CONSENT_ID, purpose: 'wealth_advisory', expiresAt: '2027-11-29T10:00:00.000Z' }
  const out: PackSample[] = []

  const lend = async (personaId: string, request: { amount: number; tenureMonths: number; annualRatePct?: number }) => {
    const d = await personaData(personaId)
    const result = computeLendingAssessment({ cashflow: d.cashflow, holdings: d.holdings, liabilitiesConsented: true, request, asOf: SAMPLE_AS_OF })
    return {
      d, response: {
        success: true,
        data: {
          id: RESULT_ID, customerId: CUSTOMER_ID, consentId: CONSENT_ID, status: 'completed', createdAt: CREATED, completedAt: COMPLETED, failureCode: null,
          humanReview: { required: result.humanReview.required, disputed: false },
          result: {
            ...result, asOf: SAMPLE_AS_OF,
            narrative: { text: lendingTemplate(result), source: 'template', model: null, promptVersion: 'lending-narrative/1' },
            inputs: { consentId: CONSENT_ID, scopesUsed: ['accounts', 'investments', 'insurance', 'liabilities', 'property', 'transactions'], scopesNotConsented: [], holdingsConsidered: d.holdings.length, transactionMonths: d.cashflow?.period.months ?? 0 },
          },
        },
      },
    }
  }
  const steady = await lend('salaried_it_bengaluru', { amount: 500_000, tenureMonths: 36, annualRatePct: 11 })
  out.push({
    pack: 'lending', title: 'Lending assessment: steady salaried borrower', persona: steady.d.persona.id, personaLabel: steady.d.persona.label,
    request: 'GET /v1/assessments/{assessmentId}  (after POST /v1/customers/{customerId}/assessments with loan 5,00,000 over 36 months at 11%)',
    note: 'Decision support: a score band, reason codes and data-quality flags. It never approves or rejects.', response: trimArrays(steady.response, 3), excerpt: true,
  })
  const stressed = await lend('heavily_indebted_mumbai', { amount: 200_000, tenureMonths: 24 })
  out.push({
    pack: 'lending', title: 'Lending assessment: heavily indebted borrower (low band, human review)', persona: stressed.d.persona.id, personaLabel: stressed.d.persona.label,
    request: 'GET /v1/assessments/{assessmentId}  (loan 2,00,000 over 24 months)', note: 'A low band, overdue amounts and a human-review flag with its reasons.',
    response: trimArrays(stressed.response, 3), excerpt: true,
  })

  const estate = await personaData('unclaimed_assets_kolkata')
  const report = computeEstateReport(estate.holdings, SAMPLE_AS_OF)
  out.push({
    pack: 'estate', title: 'Estate and asset-discovery report', persona: estate.persona.id, personaLabel: estate.persona.label,
    request: 'GET /v1/estate-reports/{reportId}  (add ?format=pdf for the PDF)',
    note: 'Every probable-unclaimed entry is a lead with a rule and a confidence label, never proof.',
    response: trimArrays({
      success: true,
      data: {
        id: RESULT_ID, customerId: CUSTOMER_ID, consentId: CONSENT_ID, status: 'completed', createdAt: CREATED, completedAt: COMPLETED, failureCode: null,
        humanReview: { required: false, disputed: false },
        result: {
          ...report, narrative: { text: estateTemplate(report), source: 'template', model: null, promptVersion: 'estate-narrative/1' },
          inputs: { consentId: CONSENT_ID, scopesUsed: ['accounts', 'investments', 'insurance', 'liabilities', 'property', 'transactions'], scopesNotConsented: [], holdingsConsidered: estate.holdings.length },
        },
      },
    }, 3), excerpt: true,
  })

  const wealth = await personaData('hni_gurugram')
  let monthlyOutgoings: number | null = null
  if (wealth.cashflow && wealth.cashflow.period.fullMonths >= 3) monthlyOutgoings = wealth.cashflow.summary.averageMonthlyObligations + wealth.cashflow.summary.averageMonthlySpending
  const liabilities = wealth.holdings.filter(h => h.data_scope === 'liabilities').reduce((s, h) => s + Number(h.current_value ?? 0), 0)
  const w = computeWealthSummary(wealth.holdings, { monthlyOutgoings, liabilities })
  out.push({
    pack: 'wealth', title: 'Wealth summary', persona: wealth.persona.id, personaLabel: wealth.persona.label,
    request: 'GET /v1/customers/{customerId}/wealth?purpose=wealth_advisory',
    note: 'Synchronous. Allocation, concentration and liquidity flags; decision support, not advice.',
    response: trimArrays({
      success: true,
      data: {
        customerId: CUSTOMER_ID, consent, scopes: { included: ['accounts', 'investments', 'insurance', 'liabilities', 'property', 'transactions'], omitted: [] }, ...w,
        dataFreshness: { lastUpdatedAt: '2026-11-30T09:00:00.000Z' },
      },
    }, 3), excerpt: true,
  })
  return out
}
