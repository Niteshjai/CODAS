import { Pool } from 'pg'
import crypto from 'crypto'
import { kvStore } from '../db/connection'
import { decryptPII, encryptPII, hashEmail } from '../utils/encryption'
import { sendEmail } from '../utils/mailer'
import { logger } from '../utils/logger'
import { SettingsError } from '../utils/settingsError'
import { ServiceCallError } from '../platform/serviceClient'
import { getUserPlan, getUserPlanOrFree } from '../platform/commerceClient'
import { getNotificationPrefs, updateNotificationPrefs, getAccountsDataExport } from '../platform/accountsClient'

export { SettingsError }

// ─────────────────────────────────────────────────────
// Account Settings — the data behind /settings.
// The account itself (name, mobile, email, email change) is identity's. Notification
// preferences live in accounts (alert_preferences, read by the alert workers) and the plan in
// commerce; both are reached through their internal APIs (platform/accountsClient.ts,
// platform/commerceClient.ts).
// ─────────────────────────────────────────────────────

export type NotificationPrefs = Record<string, boolean>

const PLAN_NAMES: Record<string, string> = { free: 'Free', plus: 'Plus', pro: 'Pro', b2b: 'Business' }

const EMAIL_OTP_TTL_S   = 10 * 60
const EMAIL_OTP_MAX_TRY = 5
const emailOtpKey = (userId: string) => `settings:email-otp:${userId}`
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

function safeDecrypt(v: string | null | undefined): string | null {
  if (!v) return null
  try { return decryptPII(v) } catch { return null }
}

export function maskMobile(mobile: string | null): string | null {
  if (!mobile) return null
  const digits = mobile.replace(/[^0-9]/g, '')
  if (digits.length < 4) return null
  const cc = mobile.startsWith('+') && digits.length > 10 ? `+${digits.slice(0, digits.length - 10)} ` : ''
  return `${cc}••••••${digits.slice(-4)}`
}

export function maskEmail(email: string | null): string | null {
  if (!email) return null
  const [user, domain] = email.split('@')
  if (!user || !domain) return null
  const visible = user.length <= 2 ? user[0] : user.slice(0, 2)
  return `${visible}${'•'.repeat(Math.max(2, Math.min(6, user.length - visible.length)))}@${domain}`
}

const hashOtp = (otp: string) => crypto.createHash('sha256').update(`settings-email:${otp}`).digest('hex')

export const accountSettings = {

  async getPreferences(_pool: Pool, userId: string): Promise<NotificationPrefs> {
    return getNotificationPrefs(userId, { as: 'identity' })
  },

  async getSettings(pool: Pool, userId: string) {
    const u = await pool.query(`
      SELECT name_encrypted, mobile_encrypted, email_encrypted, fcm_token,
             COALESCE(registered_at, created_at) AS member_since
        FROM users WHERE id = $1
    `, [userId])
    if (!u.rows[0]) throw new SettingsError('Account not found', 404, 'NOT_FOUND')
    const row = u.rows[0]

    // If commerce is unreachable the page still renders, on the free plan (nothing allowed), with a warning logged
    const [plan, notifications] = await Promise.all([
      getUserPlanOrFree(userId, { as: 'identity', features: ['sms_alerts', 'push_alerts'] }),
      this.getPreferences(pool, userId),
    ])
    const planId = plan.planId
    const smsCheck = plan.features['sms_alerts'] ?? { allowed: false }
    const pushCheck = plan.features['push_alerts'] ?? { allowed: false }
    const email = safeDecrypt(row.email_encrypted)

    return {
      account: {
        name:        safeDecrypt(row.name_encrypted) || 'AssetMap user',
        mobile:      maskMobile(safeDecrypt(row.mobile_encrypted)),
        email:       maskEmail(email),
        memberSince: row.member_since,
        plan:        { id: planId, name: PLAN_NAMES[planId] ?? planId },
      },
      notifications,
      channels: {
        emailOnFile:     !!email,
        smsAllowed:      smsCheck.allowed,
        pushAllowed:     pushCheck.allowed,
        requiredPlan:    smsCheck.allowed ? null : (smsCheck.requiredPlan ?? 'plus'),
        pushRegistered:  !!row.fcm_token,
      },
    }
  },

  async updateNotifications(_pool: Pool, userId: string, changes: Partial<NotificationPrefs>): Promise<NotificationPrefs> {
    // Accounts applies the changes and runs the prerequisite checks (email on file, plan); a failed
    // check comes back as a 4xx with its error code, which becomes the SettingsError it always was.
    const clean = Object.fromEntries(Object.entries(changes).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>
    try {
      return await updateNotificationPrefs(userId, clean, { as: 'identity' })
    } catch (err) {
      if (err instanceof ServiceCallError && [400, 402, 404, 409, 429].includes(err.status) && err.code !== 'GENERAL_001') {
        throw new SettingsError(err.message, err.status as 400 | 402 | 404 | 409 | 429, err.code)
      }
      throw err
    }
  },

  /** Step 1 of adding/changing the account email: send a 6-digit code to the new address. */
  async startEmailChange(pool: Pool, userId: string, rawEmail: string): Promise<{ maskedEmail: string; expiresInSeconds: number }> {
    const email = rawEmail.trim().toLowerCase()
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new SettingsError('Enter a valid email address')

    const current = await pool.query('SELECT email_encrypted FROM users WHERE id = $1', [userId])
    if (safeDecrypt(current.rows[0]?.email_encrypted)?.toLowerCase() === email) {
      throw new SettingsError('This is already your account email')
    }

    const otp = String(crypto.randomInt(100000, 1000000))
    await kvStore.setex(emailOtpKey(userId), EMAIL_OTP_TTL_S, JSON.stringify({
      emailEnc: encryptPII(email), otpHash: hashOtp(otp), attempts: 0,
    }))

    // Never print codes outside local mock runs — logs are shipped and retained
    if (process.env.NODE_ENV === 'development' && process.env.MOCK_MODE === 'true') {
      console.log(`[Settings] Email verification code: ${otp}`)
    }
    const sent = await sendEmail({
      to:      email,
      subject: 'Verify your email for AssetMap',
      html:    `<p>Your AssetMap verification code is <strong style="font-size:20px;letter-spacing:2px">${otp}</strong>.</p>` +
               `<p>It expires in 10 minutes. If you didn't request this, you can ignore this email.</p>`,
    }).catch((err: Error) => { logger.warn('[Settings] Verification email failed', { error: err.message }); return false })

    if (!sent && process.env.NODE_ENV === 'production') {
      await kvStore.del(emailOtpKey(userId))
      throw new SettingsError("We couldn't send the verification email. Check the address and try again.", 400, 'EMAIL_SEND_FAILED')
    }
    return { maskedEmail: maskEmail(email)!, expiresInSeconds: EMAIL_OTP_TTL_S }
  },

  /** Step 2: confirm the code and save the email (encrypted + salted hash only). */
  async confirmEmailChange(pool: Pool, userId: string, otp: string): Promise<{ email: string }> {
    const raw = await kvStore.get(emailOtpKey(userId))
    if (!raw) throw new SettingsError('This code has expired. Request a new one.', 400, 'OTP_EXPIRED')
    const pending = JSON.parse(raw) as { emailEnc: string; otpHash: string; attempts: number }

    if (pending.attempts >= EMAIL_OTP_MAX_TRY) {
      await kvStore.del(emailOtpKey(userId))
      throw new SettingsError('Too many incorrect attempts. Request a new code.', 429, 'OTP_LOCKED')
    }

    const given = Buffer.from(hashOtp(String(otp).trim()), 'hex')
    const expected = Buffer.from(pending.otpHash, 'hex')
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      pending.attempts += 1
      await kvStore.setex(emailOtpKey(userId), EMAIL_OTP_TTL_S, JSON.stringify(pending))
      const left = EMAIL_OTP_MAX_TRY - pending.attempts
      throw new SettingsError(left > 0 ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Too many incorrect attempts. Request a new code.', 400, 'OTP_INVALID')
    }

    await kvStore.del(emailOtpKey(userId))
    const email = decryptPII(pending.emailEnc)
    try {
      await pool.query(
        'UPDATE users SET email_encrypted = $2, email_hash = $3 WHERE id = $1',
        [userId, encryptPII(email), hashEmail(email)]
      )
    } catch (err: any) {
      // Unique email_hash: don't reveal whether another account owns the address
      if (err?.code === '23505') throw new SettingsError("This email can't be used. Try a different address.", 409, 'EMAIL_UNAVAILABLE')
      throw err
    }
    return { email: maskEmail(email)! }
  },

  /** Everything we hold about the user, for the DPDP right of access ("Download my data"). */
  async exportData(pool: Pool, userId: string) {
    // Fail the whole export rather than silently hand back a partial copy
    const q = async (sql: string) => (await pool.query(sql, [userId])).rows

    const [user] = await q(`
      SELECT name_encrypted, mobile_encrypted, email_encrypted, dob_encrypted, nationality,
             country_code, created_at, registered_at, last_login_at
        FROM users WHERE id = $1`)
    const decrypted = user ? {
      name:         safeDecrypt(user.name_encrypted),
      mobile:       safeDecrypt(user.mobile_encrypted),
      email:        safeDecrypt(user.email_encrypted),
      dateOfBirth:  safeDecrypt(user.dob_encrypted),
      nationality:  user.nationality,
      countryCode:  user.country_code,
      accountCreatedAt: user.created_at,
      registeredAt: user.registered_at,
      lastLoginAt:  user.last_login_at,
      aadhaar:      'Not stored — only a one-way salted hash is kept for identity matching',
    } : null

    const [plan, notificationPreferences, accountsData] = await Promise.all([
      getUserPlan(userId, { as: 'identity' }),
      this.getPreferences(pool, userId),
      getAccountsDataExport(userId, { as: 'identity' }),
    ])

    return {
      exportedAt: new Date().toISOString(),
      notice:     'This file contains your personal and financial data. Store it securely.',
      profile:    decrypted,
      plan:       plan.planId,
      notificationPreferences,
      consents:   accountsData.consents,
      assets:     accountsData.assets,
      landRecords: accountsData.landRecords,
      alerts:     accountsData.alerts,
      auditTrail: await q(`
        SELECT action, entity_type, "timestamp" AS at
          FROM audit_logs WHERE user_id = $1 ORDER BY "timestamp" DESC LIMIT 1000`),
    }
  },
}

/** Test hooks — lets tests plant a known code without exposing it through the API */
export const __testing = { hashOtp, emailOtpKey }
