// Typed client for the accounts service's internal API (src/accounts/internalRoutes.ts).
// Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

// Wire types of the scoring/read inputs (computed in accounts/scoringInputs.ts).
export interface InternalAsset {
  id: string
  asset_class: string
  asset_subtype: string | null
  asset_name: string | null
  institution_name: string | null
  institution_type: string | null
  source: string | null
  current_value_paise: string | null
  has_nominee: boolean | null
  title_status: string | null
  ownership_type: string | null
  ai_anomaly_flag: boolean | null
  ai_liquidity_score: number | null
  is_active: boolean
  opened_date: string | null
  created_at: string
  last_synced_at: string | null
}

export interface AnomalySummary { openCount: number; types: string[]; assetFlagsWithoutAnomaly: number }

export interface AlertsSummary { days: number; total: number; bySeverity: Record<string, number> }

export interface TransactionSummary {
  /** Salary-like credits per calendar month over 12 months, newest first */
  incomeMonths: Array<{ month: string; incomePaise: number; creditCount: number }>
  /** EMI/loan/repay debits over the last 3 months (total paise) */
  emiDebits3mPaise: number
  /** Distinct loans (by letters-only narration) with EMI/loan/repay/ecs debits over 3 months, and their total */
  loans3m: { count: number; totalPaise: number }
  /** Bounced/returned payments over 12 months */
  bounces12m: number
  /** 12-month behaviour totals */
  behaviour12m: {
    totalTx: number; activeMonths: number; creditsPaise: number; debitsPaise: number
    bounceCount: number; investmentTxCount: number
  }
}

export type NotificationPrefsMap = Record<string, boolean>

const userPath = (id: string, leaf: string) => `/internal/accounts/users/${encodeURIComponent(id)}/${leaf}`

export async function getNotificationPrefs(userId: string, opts: { as: string }): Promise<NotificationPrefsMap> {
  return serviceClient.call<NotificationPrefsMap>('accounts', 'GET', userPath(userId, 'notification-preferences'), { as: opts.as })
}

/**
 * Applies the changes after accounts' own prerequisite checks. Rejects with a ServiceCallError
 * carrying the 400/402 status and the error code of the failed check.
 */
export async function updateNotificationPrefs(
  userId: string, changes: Record<string, boolean>, opts: { as: string },
): Promise<NotificationPrefsMap> {
  return serviceClient.call<NotificationPrefsMap>('accounts', 'PUT', userPath(userId, 'notification-preferences'), {
    as: opts.as, body: { changes }, idempotent: true,
  })
}

/**
 * The accounts-owned part of a DPDP data export: consents, assets, land records and alerts. The
 * response carries decrypted references because it goes straight into the user's own download;
 * it only travels over the authenticated internal channel and is never logged.
 */
export async function getAccountsDataExport(userId: string, opts: { as: string }): Promise<{
  consents: any[]; assets: any[]; landRecords: any[]; alerts: any[]
}> {
  return serviceClient.call('accounts', 'GET', userPath(userId, 'data-export'), { as: opts.as, timeoutMs: 15000 })
}


/**
 * A user's canonical assets as stored (bigint values as strings; no account references or other
 * encrypted columns). Filters: activeOnly, and asset classes.
 */
export async function getUserAssets(
  userId: string, opts: { as: string; activeOnly?: boolean; classes?: readonly string[] },
): Promise<InternalAsset[]> {
  const r = await serviceClient.call<{ assets: InternalAsset[] }>('accounts', 'GET', userPath(userId, 'assets'), {
    as: opts.as,
    query: { activeOnly: opts.activeOnly ? 'true' : undefined, classes: opts.classes?.length ? opts.classes.join(',') : undefined },
  })
  return r.assets
}

export async function getNewBankAccountCount(userId: string, opts: { as: string; days?: number }): Promise<number> {
  const r = await serviceClient.call<{ count: number }>('accounts', 'GET', userPath(userId, 'assets/new-bank-accounts'), {
    as: opts.as, query: { days: opts.days },
  })
  return r.count
}

export async function getAnomalySummary(userId: string, opts: { as: string; days?: number }): Promise<AnomalySummary> {
  return serviceClient.call<AnomalySummary>('accounts', 'GET', userPath(userId, 'anomalies/summary'), { as: opts.as, query: { days: opts.days } })
}

export async function getAlertsSummary(userId: string, opts: { as: string; days?: number }): Promise<AlertsSummary> {
  return serviceClient.call<AlertsSummary>('accounts', 'GET', userPath(userId, 'alerts/summary'), { as: opts.as, query: { days: opts.days } })
}

/** Aggregates over the user's AA transactions, computed in accounts; narrations never leave it. */
export async function getTransactionSummary(userId: string, opts: { as: string }): Promise<TransactionSummary> {
  return serviceClient.call<TransactionSummary>('accounts', 'GET', userPath(userId, 'transactions/summary'), { as: opts.as, timeoutMs: 15000 })
}
