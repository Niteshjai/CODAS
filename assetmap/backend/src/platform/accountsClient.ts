// Typed client for the accounts service's internal API (src/accounts/internalRoutes.ts).
// Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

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
