// The consent vocabulary shared by consent records, enforcement, ingestion and receipts.
// Each list matches a CHECK constraint in migrations 045/046: change both together.

/** What a consent lets the institution use the data for. */
export const PURPOSES = ['credit_assessment', 'wealth_advisory', 'estate_planning', 'insurance_advisory', 'bank_statement_analysis'] as const
export type Purpose = typeof PURPOSES[number]

export const PURPOSE_LABELS: Record<Purpose, string> = {
  credit_assessment: 'Assessing an application for credit',
  wealth_advisory: 'Wealth management and investment advice',
  estate_planning: 'Estate planning and asset discovery',
  insurance_advisory: 'Insurance needs and coverage review',
  bank_statement_analysis: 'Analysing bank statements the customer provided',
}

/** Categories of data a consent can cover. Responses and stored data are limited to these. */
export const DATA_SCOPES = ['accounts', 'investments', 'insurance', 'liabilities', 'property', 'transactions', 'statements'] as const
export type DataScope = typeof DATA_SCOPES[number]

export const DATA_SCOPE_LABELS: Record<DataScope, string> = {
  accounts: 'Bank deposit accounts and balances',
  investments: 'Investments (mutual funds, shares, bonds, retirement schemes and similar)',
  insurance: 'Insurance policies, cover and nominees',
  liabilities: 'Loans and credit cards',
  property: 'Land and property',
  transactions: 'Transactions, as categorised monthly totals and recurring payments',
  statements: 'Bank statement files the customer provided, and the transactions read from them (ADR 0014)',
}

/** How the institution collected the consent (it holds the evidence). */
export const COLLECTED_BY = ['institution_digital', 'institution_assisted', 'account_aggregator'] as const
export type CollectedBy = typeof COLLECTED_BY[number]

export const REVOCATION_REASONS = ['customer_request', 'institution_request', 'artifact_revoked', 'other'] as const
export type RevocationReason = typeof REVOCATION_REASONS[number]

/** Holding data scopes (everything except transactions) and the asset types in each. */
export const ASSET_TYPES = {
  accounts: ['savings', 'current', 'term_deposit', 'recurring_deposit'],
  investments: ['mutual_fund', 'equity', 'bond', 'etf', 'reit', 'invit', 'sovereign_gold_bond', 'government_security',
    'nps', 'ppf', 'epf', 'aif', 'gold', 'other_investment'],
  insurance: ['life_insurance', 'health_insurance', 'general_insurance'],
  liabilities: ['home_loan', 'personal_loan', 'vehicle_loan', 'education_loan', 'gold_loan', 'business_loan',
    'loan_against_property', 'credit_card', 'other_loan'],
  property: ['land', 'residential_property', 'commercial_property'],
} as const satisfies Record<Exclude<DataScope, 'transactions' | 'statements'>, readonly string[]>

export type HoldingScope = keyof typeof ASSET_TYPES
export type AssetType = typeof ASSET_TYPES[HoldingScope][number]
export const ALL_ASSET_TYPES: readonly AssetType[] = Object.values(ASSET_TYPES).flat()

export function scopeOfAssetType(type: string): HoldingScope | null {
  for (const [scope, types] of Object.entries(ASSET_TYPES) as [HoldingScope, readonly string[]][]) {
    if (types.includes(type)) return scope
  }
  return null
}
