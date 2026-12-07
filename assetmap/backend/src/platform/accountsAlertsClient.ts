// Typed client for accounts' alert and AA-transaction internal API (accounts/alertRoutes.ts,
// accounts/aaTransactionRoutes.ts). Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

const userPath = (id: string, leaf: string) => `/internal/accounts/users/${encodeURIComponent(id)}/${leaf}`

export interface RaiseAlertInput {
  type: string
  severity: 'info' | 'warning' | 'critical'
  title: string
  body: string
  metadata?: Record<string, unknown>
  /** A repeat with the same key (per user and type) returns the first alert with created: false */
  dedupeKey?: string
}
export interface DeliveryResult { email: boolean; push: boolean; sms: boolean }

/** Creates the in-app alert in accounts. Idempotent when `dedupeKey` is given. */
export async function raiseAlert(userId: string, input: RaiseAlertInput, opts: { as: string }): Promise<{ alertId: string; created: boolean }> {
  return serviceClient.call('accounts', 'POST', userPath(userId, 'alerts'), {
    as: opts.as, body: input, idempotent: Boolean(input.dedupeKey),
  })
}

/** Email / push / SMS for an alert, as the user's alert preferences allow. */
export async function deliverAlert(userId: string, alertId: string, topic: 'budget' | 'bill', opts: { as: string }): Promise<DeliveryResult> {
  return serviceClient.call('accounts', 'POST', userPath(userId, `alerts/${encodeURIComponent(alertId)}/deliver`), {
    as: opts.as, body: { topic }, timeoutMs: 20000,
  })
}

/** Push notification to the user's device (their push preference applies). false when not sent. */
export async function sendPush(userId: string, title: string, body: string, opts: { as: string }): Promise<boolean> {
  const r = await serviceClient.call<{ sent: boolean }>('accounts', 'POST', userPath(userId, 'push'), {
    as: opts.as, body: { title, body }, timeoutMs: 15000,
  })
  return r.sent
}

/** SMS to a number, counted against the user's daily SMS limit. false when not sent. */
export async function sendSms(userId: string, mobile: string, message: string, opts: { as: string }): Promise<boolean> {
  const r = await serviceClient.call<{ sent: boolean }>('accounts', 'POST', userPath(userId, 'sms'), {
    as: opts.as, body: { mobile, message }, timeoutMs: 15000,
  })
  return r.sent
}

export interface AaTransaction {
  id: string
  date: string
  type: string
  amount: string
  narration?: string
  reference?: string | null
  institutionName?: string | null
}

/**
 * Classifiable AA transactions (narration present, amount > 0), oldest first, one page per call.
 * Pass the returned nextCursor to continue. Narrations are included unless `slim`; never log them.
 */
export async function listAaTransactionsPage(userId: string, opts: {
  as: string; cursor?: string; limit?: number; since?: string; slim?: boolean; excludeNarrations?: readonly string[]
}): Promise<{ transactions: AaTransaction[]; nextCursor: string | null }> {
  return serviceClient.call('accounts', 'GET', userPath(userId, 'aa-transactions'), {
    as: opts.as, timeoutMs: 15000,
    query: {
      cursor: opts.cursor, limit: opts.limit, since: opts.since, slim: opts.slim ? 'true' : undefined,
      excludeNarrations: opts.excludeNarrations?.length ? opts.excludeNarrations.join(',') : undefined,
    },
  })
}

/** Async iteration over all pages of listAaTransactionsPage. */
export async function* iterateAaTransactions(userId: string, opts: {
  as: string; pageSize?: number; since?: string; slim?: boolean; excludeNarrations?: readonly string[]
}): AsyncGenerator<AaTransaction[]> {
  let cursor: string | undefined
  do {
    const page = await listAaTransactionsPage(userId, { ...opts, cursor, limit: opts.pageSize ?? 1000 })
    if (page.transactions.length) yield page.transactions
    cursor = page.nextCursor ?? undefined
  } while (cursor)
}

export async function countAaAccounts(userId: string, fiType: string, opts: { as: string }): Promise<number> {
  const r = await serviceClient.call<{ count: number }>('accounts', 'GET', userPath(userId, 'aa-accounts/count'), {
    as: opts.as, query: { fiType },
  })
  return r.count
}
