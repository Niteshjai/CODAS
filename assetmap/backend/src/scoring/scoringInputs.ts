// Everything the loan-scoring dimensions read from accounts, fetched once per scoring run through
// accounts' internal API (platform/accountsClient). Dimensions are pure functions of this object.
import {
  getUserAssets, getAnomalySummary, getAlertsSummary, getNewBankAccountCount, getTransactionSummary,
  type InternalAsset, type AnomalySummary, type AlertsSummary, type TransactionSummary,
} from '../platform/accountsClient'

export interface ScoringInputs {
  /** The user's active canonical assets (every dimension looks at active ones only) */
  assets: InternalAsset[]
  /** Open anomalies not seen for 30 days are ignored */
  anomalies: AnomalySummary
  /** Alerts over the last 90 days */
  alerts: AlertsSummary
  /** New bank accounts in the last 30 days */
  newBankAccounts: number
  transactions: TransactionSummary
}

const AS = 'commerce'

export async function loadScoringInputs(userId: string): Promise<ScoringInputs> {
  const [assets, anomalies, alerts, newBankAccounts, transactions] = await Promise.all([
    getUserAssets(userId, { as: AS, activeOnly: true }),
    getAnomalySummary(userId, { as: AS, days: 30 }),
    getAlertsSummary(userId, { as: AS, days: 90 }),
    getNewBankAccountCount(userId, { as: AS, days: 30 }),
    getTransactionSummary(userId, { as: AS }),
  ])
  return { assets, anomalies, alerts, newBankAccounts, transactions }
}
