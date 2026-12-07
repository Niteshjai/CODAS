// Accounts-owned alert creation and out-of-app delivery (email / push / SMS per alert_preferences).
// Other services (spend) ask for an alert through /internal/accounts/users/:id/alerts and then for
// its delivery; they never touch user_alerts or alert_preferences. Delivery behaviour is exactly
// what spend/spendAlerts.ts did before the split: the in-app row always exists, the topic switch
// gates everything out-of-app, email needs email_enabled, push needs push_enabled !== false, SMS
// needs sms_enabled !== false AND the separate spend_alert_sms opt-in AND the sms_alerts plan feature.
import type { Pool, PoolClient } from 'pg'
import { alertService } from '../services/alertService'
import { canAccess } from '../platform/entitlements'
import { getUserContact } from '../platform/identityClient'
import { decryptPII } from '../utils/encryption'
import { logger } from '../utils/logger'

export type AlertTopic = 'budget' | 'bill'

export interface AlertDeliveryDeps {
  sendSMS: (userId: string, mobile: string, message: string) => Promise<boolean>
  sendEmail: (o: { to: string; subject: string; html: string }) => Promise<boolean>
  sendPush: (pool: Pool, userId: string, title: string, body: string) => Promise<boolean>
}
const defaultDeps: AlertDeliveryDeps = {
  sendSMS: (u, m, t) => alertService.sendSMS(u, m, t),
  sendEmail: (o) => alertService.sendEmail(o),
  sendPush: (p, u, t, b) => alertService.sendPushNotification(p, u, t, b),
}
let deps: AlertDeliveryDeps = defaultDeps
/** Tests swap the channels for recorders; pass null to restore the real ones. */
export function setAlertDeliveryDepsForTests(d: AlertDeliveryDeps | null): void { deps = d ?? defaultDeps }

export interface CreateAlertInput {
  type: string
  severity: 'info' | 'warning' | 'critical'
  title: string
  body: string
  metadata?: Record<string, unknown>
  /** Same key for the same user and type returns the existing alert instead of creating another. */
  dedupeKey?: string
}

/** Creates the in-app alert; `created: false` when `dedupeKey` already produced one. */
export async function createUserAlert(pool: Pool, userId: string, input: CreateAlertInput): Promise<{ alertId: string; created: boolean }> {
  if (!input.dedupeKey) {
    return { alertId: await alertService.createAlert(pool, { userId, ...input }), created: true }
  }
  const client: PoolClient = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`user_alert:${userId}:${input.type}:${input.dedupeKey}`])
    const existing = await client.query(
      `SELECT id FROM user_alerts WHERE user_id = $1 AND alert_type = $2 AND metadata->>'dedupeKey' = $3 LIMIT 1`,
      [userId, input.type, input.dedupeKey])
    if (existing.rows[0]) { await client.query('ROLLBACK'); return { alertId: existing.rows[0].id, created: false } }
    const alertId = await alertService.createAlert(client as unknown as Pool, {
      userId, type: input.type, severity: input.severity, title: input.title, body: input.body,
      metadata: { ...(input.metadata ?? {}), dedupeKey: input.dedupeKey },
    })
    await client.query('COMMIT')
    return { alertId, created: true }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

interface Contact {
  mobile_encrypted: string | null
  email_encrypted: string | null
  sms_enabled: boolean | null
  email_enabled: boolean | null
  push_enabled: boolean | null
  alert_budget_projection: boolean | null
  alert_bill_reminder: boolean | null
  spend_alert_sms: boolean | null
}

async function loadContact(pool: Pool, userId: string): Promise<Contact> {
  const [contact, prefs] = await Promise.all([
    getUserContact(userId, { as: 'accounts' }),
    pool.query(`
      SELECT ap.sms_enabled, ap.email_enabled, ap.push_enabled,
             ap.alert_budget_projection, ap.alert_bill_reminder, ap.spend_alert_sms
        FROM alert_preferences ap WHERE ap.user_id = $1`, [userId]),
  ])
  // A user that no longer exists had no row before: an empty contact
  if (!contact) return {} as Contact
  return { mobile_encrypted: contact.mobileEnc, email_encrypted: contact.emailEnc, ...(prefs.rows[0] ?? {}) } as Contact
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export interface DeliveryResult { email: boolean; push: boolean; sms: boolean }

/** Out-of-app channels for an existing alert, as the user's settings allow. Never throws for a channel failure. */
export async function deliverAlert(pool: Pool, userId: string, alertId: string, topic: AlertTopic): Promise<DeliveryResult | null> {
  const alert = await pool.query('SELECT title, body FROM user_alerts WHERE id = $1 AND user_id = $2', [alertId, userId])
  if (!alert.rows[0]) return null
  const { title, body } = alert.rows[0] as { title: string; body: string }
  const result: DeliveryResult = { email: false, push: false, sms: false }
  const contact = await loadContact(pool, userId)

  const topicOn = topic === 'budget' ? contact.alert_budget_projection !== false : contact.alert_bill_reminder !== false
  if (!topicOn) return result

  if (contact.email_enabled === true && contact.email_encrypted) {
    try {
      const to = decryptPII(contact.email_encrypted)
      const ok = await deps.sendEmail({
        to, subject: `AssetMap: ${title}`,
        html: `<p>${escapeHtml(body)}</p><p>Open the Spend Analyser in AssetMap for details. You can change these emails in Account Settings.</p>`,
      })
      if (ok) {
        await pool.query('UPDATE user_alerts SET email_sent = true, email_sent_at = NOW() WHERE id = $1', [alertId])
        result.email = true
      }
    } catch (err) { logger.warn('[AlertDelivery] email failed', { error: (err as Error).message }) }
  }

  if (contact.push_enabled !== false) {
    try {
      if (await deps.sendPush(pool, userId, title, body)) {
        await pool.query('UPDATE user_alerts SET push_sent = true, push_sent_at = NOW() WHERE id = $1', [alertId])
        result.push = true
      }
    } catch (err) { logger.warn('[AlertDelivery] push failed', { error: (err as Error).message }) }
  }

  // SMS needs the master SMS switch AND the separate "text me spend alerts" opt-in (off by default)
  if (contact.sms_enabled !== false && contact.spend_alert_sms === true && contact.mobile_encrypted) {
    try {
      if (!(await canAccess(userId, 'sms_alerts', { as: 'accounts' })).allowed) return result
      const mobile = decryptPII(contact.mobile_encrypted)
      if (mobile && await deps.sendSMS(userId, mobile, `AssetMap: ${body} Reply STOP to opt out.`)) {
        await pool.query('UPDATE user_alerts SET sms_sent = true, sms_sent_at = NOW() WHERE id = $1', [alertId])
        result.sms = true
      }
    } catch (err) { logger.warn('[AlertDelivery] sms failed', { error: (err as Error).message }) }
  }
  return result
}
