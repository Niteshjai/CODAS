// Alert (notification) preferences: an accounts-owned table (alert_preferences) read by the
// alert workers and delivery code. Identity's settings page reaches it through the accounts
// internal API; accounts' own engagement routes call these functions directly.
import type { Pool } from 'pg'
import { SettingsError } from '../utils/settingsError'
import { getUserContact } from '../platform/identityClient'
import { getUserPlan } from '../platform/commerceClient'

// Every preference here is read by something real:
//   sms / push / email          -> assetChangeWorker channels (push also gates all FCM sends)
//   balanceDrop/newAccount/land -> which alerts assetChangeWorker raises
//   budgetAlerts / billReminders / spendAlertSms -> email/push/SMS delivery of spendAlerts (in-app items always show)
//   marketing                   -> recorded opt-in consent (off by default)

/** API field -> alert_preferences column. Only these can ever reach SQL. */
export const NOTIFICATION_COLUMNS = {
  email:       'email_enabled',
  sms:         'sms_enabled',
  push:        'push_enabled',
  marketing:   'marketing_opt_in',
  balanceDrop: 'alert_balance_drop',
  newAccount:  'alert_new_account',
  landChange:  'alert_land_change',
  budgetAlerts:  'alert_budget_projection',
  billReminders: 'alert_bill_reminder',
  spendAlertSms: 'spend_alert_sms',
} as const
export type NotificationKey = keyof typeof NOTIFICATION_COLUMNS
export type NotificationPrefs = Record<NotificationKey, boolean>

export async function getNotificationPrefs(pool: Pool, userId: string): Promise<NotificationPrefs> {
  await pool.query('INSERT INTO alert_preferences (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId])
  const r = await pool.query(
    `SELECT ${Object.values(NOTIFICATION_COLUMNS).join(', ')} FROM alert_preferences WHERE user_id = $1`, [userId]
  )
  const row = r.rows[0] ?? {}
  return Object.fromEntries(
    Object.entries(NOTIFICATION_COLUMNS).map(([key, col]) => [key, row[col] === true])
  ) as NotificationPrefs
}

/**
 * Saves the changed preferences. Turning a channel ON has prerequisites (an email on file, a plan
 * that includes SMS/push), checked through identity and commerce; turning anything OFF is always
 * allowed. If one of those services is unreachable the change is refused (an error is thrown)
 * rather than skipping the check.
 */
export async function updateNotificationPrefs(pool: Pool, userId: string, changes: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
  const entries = (Object.keys(NOTIFICATION_COLUMNS) as NotificationKey[])
    .filter(k => typeof changes[k] === 'boolean')
    .map(k => [k, changes[k] as boolean] as const)
  if (!entries.length) return getNotificationPrefs(pool, userId)

  const turningOn = new Set(entries.filter(([, v]) => v).map(([k]) => k))
  if (turningOn.has('email')) {
    const contact = await getUserContact(userId, { as: 'accounts' })
    if (!contact?.emailEnc) {
      throw new SettingsError('Add and verify an email address first to get email alerts.', 400, 'EMAIL_REQUIRED')
    }
  }
  const gated = ([['sms', 'sms_alerts'], ['spendAlertSms', 'sms_alerts'], ['push', 'push_alerts']] as const)
    .filter(([key]) => turningOn.has(key))
  if (gated.length) {
    const plan = await getUserPlan(userId, { as: 'accounts', features: [...new Set(gated.map(([, f]) => f))] })
    for (const [key, feature] of gated) {
      if (!plan.features[feature]?.allowed) {
        throw new SettingsError(`${key === 'push' ? 'Push' : 'SMS'} alerts are available on the Plus plan and above.`, 402, 'UPGRADE_REQUIRED')
      }
    }
  }

  const cols = entries.map(([k]) => NOTIFICATION_COLUMNS[k])
  const vals = entries.map(([, v]) => v)
  const marketingChanged = entries.some(([k]) => k === 'marketing')
  // Column names come only from the NOTIFICATION_COLUMNS whitelist above
  await pool.query(`
    INSERT INTO alert_preferences (user_id, ${cols.join(', ')}${marketingChanged ? ', marketing_updated_at' : ''})
    VALUES ($1, ${vals.map((_, i) => `$${i + 2}`).join(', ')}${marketingChanged ? ', NOW()' : ''})
    ON CONFLICT (user_id) DO UPDATE SET
      ${cols.map(c => `${c} = EXCLUDED.${c}`).join(', ')},
      ${marketingChanged ? 'marketing_updated_at = NOW(),' : ''}
      updated_at = NOW()
  `, [userId, ...vals])

  return getNotificationPrefs(pool, userId)
}
