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

// ── Nominee, recovery, ancestral and agent-run calls for the legacy and family services ──

export interface NomineeCandidate {
  id: string
  asset_class: string
  institution_name: string | null
  has_nominee: boolean | null
  current_value_paise: string | null
  last_synced_at: string | null
  /** Encrypted as stored; only present for `encrypted: true` (legacy only) */
  account_ref_enc?: string | null
  folio_number_enc?: string | null
  nominee_name_enc?: string | null
}

/**
 * Active assets of the nominee classes whose nominee is missing (has_nominee false) or unverified
 * (null), optionally only `assetIds`. `encrypted: true` adds the encrypted account/folio references
 * and nominee name (legacy only; the caller decrypts with the shared key).
 */
export async function getNomineeCandidates(userId: string, opts: {
  as: string; assetIds?: readonly string[]; encrypted?: boolean; order?: 'value' | 'class'
}): Promise<NomineeCandidate[]> {
  const r = await serviceClient.call<{ assets: NomineeCandidate[] }>('accounts', 'GET', userPath(userId, 'assets/nominee-candidates'), {
    as: opts.as,
    query: {
      assetIds: opts.assetIds?.length ? opts.assetIds.join(',') : undefined,
      encrypted: opts.encrypted ? 'true' : undefined,
      order: opts.order,
    },
  })
  return r.assets
}

export interface NomineeState { id: string; userId: string; hasNominee: boolean | null; nomineeNameEnc: string | null }

/** Nominee flag and encrypted nominee name of assets (any users), for the verification cron. Legacy only. */
export async function getNomineeStates(assetIds: readonly string[], opts: { as: string }): Promise<NomineeState[]> {
  if (!assetIds.length) return []
  const r = await serviceClient.call<{ assets: NomineeState[] }>('accounts', 'POST', '/internal/accounts/assets/nominee-states', {
    as: opts.as, body: { assetIds }, idempotent: true,
  })
  return r.assets
}

/** Encrypted DigiLocker document URI of the user's document of that subtype (e.g. ADHAR), or null. Legacy only. */
export async function getDigilockerUriEnc(userId: string, subtype: string, opts: { as: string }): Promise<string | null> {
  const r = await serviceClient.call<{ uriEnc: string | null }>('accounts', 'GET', userPath(userId, 'assets/digilocker-uri'), {
    as: opts.as, query: { subtype },
  })
  return r.uriEnc
}

export interface AncestralLandInput {
  resultId: string; village: string; district: string; state: string
  surveyNumber: string | null; ownerName: string | null; landAreaAcres: number | null
  confidence: number | null; portalUrl: string | null; searchId: string | null
}

/** Records a confirmed ancestral-search lead as a manual land asset. Idempotent per resultId. */
export async function addAncestralLandAsset(
  userId: string, input: AncestralLandInput, opts: { as: string },
): Promise<{ assetId: string; created: boolean }> {
  return serviceClient.call('accounts', 'POST', userPath(userId, 'assets/ancestral-land'), {
    as: opts.as, body: input, idempotent: true,
  })
}

export type AgentRunTrigger = 'consent_granted' | 'data_updated' | 'user_refresh'

/**
 * Asks accounts to queue an asset-orchestration run (a user with a queued run gets that run back,
 * deduped = true). Never throws, like enqueueAgentRun did when callers invoked it directly: triggers
 * sit on data paths that must not fail because the agent or accounts is unavailable; the agent's
 * daily catch-up run covers a missed trigger. Returns null when the hand-off failed.
 */
export async function requestAgentRun(
  userId: string, triggerType: AgentRunTrigger, opts: { as: string; metadata?: Record<string, string | number | boolean> },
): Promise<{ runId: string; deduped: boolean } | null> {
  try {
    const r = await serviceClient.call<{ enqueued: boolean; runId: string | null; deduped: boolean }>(
      'accounts', 'POST', userPath(userId, 'agent-runs'),
      { as: opts.as, body: { triggerType, metadata: opts.metadata ?? {} }, idempotent: true },
    )
    return r.enqueued && r.runId ? { runId: r.runId, deduped: r.deduped } : null
  } catch (err) {
    const { logger } = await import('../utils/logger')
    logger.warn('[Agent] Run request to accounts failed; the daily catch-up will cover it', { error: (err as Error).message })
    return null
  }
}

export interface LandParcelRef {
  id: string
  /** Encrypted as stored; legacy decrypts with ENCRYPTION_KEY */
  surveyNumberEnc: string | null
  khasraNumberEnc: string | null
  village: string | null
  taluka: string | null
  district: string | null
  state: string | null
  digilockerDocAvailable: boolean
  /** Encrypted: the DigiLocker document last matched or pulled for the parcel */
  digilockerDocUriEnc: string | null
}

/** The user's land parcels with encrypted survey/khasra numbers (legacy only). */
export async function listLandParcelRefs(userId: string, opts: { as: string }): Promise<LandParcelRef[]> {
  const r = await serviceClient.call<{ parcels: LandParcelRef[] }>('accounts', 'GET', userPath(userId, 'land-records/refs'), { as: opts.as })
  return r.parcels
}

/** Marks parcels a DigiLocker land document was matched to (legacy only). Returns how many changed. */
export async function markLandDigilockerDocs(
  userId: string, matches: Array<{ landRecordId: string; uriEnc: string }>, opts: { as: string },
): Promise<number> {
  const r = await serviceClient.call<{ updated: number }>('accounts', 'POST', userPath(userId, 'land-records/digilocker-docs'), {
    as: opts.as, body: { matches }, idempotent: true, // repeating it changes nothing more
  })
  return r.updated
}
