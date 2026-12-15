import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { alertService } from '../../src/services/alertService';
import { pool } from '../../src/db/connection';
import crypto from 'crypto';

export function registerAlertServiceTests() {
  describe('alertService (Alerts, Emails & Preferences)', () => {
    let testUserId: string;

    beforeAll(async () => {
      const res = await pool.query(`
        INSERT INTO users (aadhaar_hash, name_encrypted)
        VALUES ($1, $2)
        RETURNING id
      `, [crypto.randomBytes(16).toString('hex'), 'Alert Test User']);
      testUserId = res.rows[0].id;
    });

    afterAll(async () => {
      if (testUserId) {
        await pool.query('DELETE FROM user_alerts WHERE user_id = $1', [testUserId]);
        await pool.query('DELETE FROM alert_preferences WHERE user_id = $1', [testUserId]);
        await pool.query('DELETE FROM users WHERE id = $1', [testUserId]);
      }
    });

    it('creates a new user alert notification in database', async () => {
      const alertId = await alertService.createAlert(pool, {
        userId: testUserId,
        type: 'new_account_linked',
        severity: 'warning',
        title: 'New Account Linked',
        body: 'A bank account was linked to your profile.',
        metadata: { ip: '192.168.1.1' }
      });

      expect(typeof alertId).toBe('string');

      const alerts = await alertService.getUserAlerts(pool, testUserId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].title).toBe('New Account Linked');
      expect(alerts[0].severity).toBe('warning');
    });

    it('tracks unread alert counts and marks alerts as read', async () => {
      const unreadBefore = await alertService.getUnreadCount(pool, testUserId);
      expect(unreadBefore).toBeGreaterThanOrEqual(1);

      await alertService.markAllRead(pool, testUserId);

      const unreadAfter = await alertService.getUnreadCount(pool, testUserId);
      expect(unreadAfter).toBe(0);
    });

    it('retrieves and updates user alert preferences', async () => {
      const prefs = await alertService.getPreferences(pool, testUserId);
      expect(prefs).toBeDefined();

      await alertService.updatePreferences(pool, testUserId, {
        email_enabled: true,
        sms_enabled: false
      });

      const updated = await alertService.getPreferences(pool, testUserId);
      expect(updated.email_enabled).toBe(true);
      expect(updated.sms_enabled).toBe(false);
    });

    it('builds the push client with firebase-admin\'s modular API, without a network call', () => {
      const saved = { id: process.env.FIREBASE_PROJECT_ID, email: process.env.FIREBASE_CLIENT_EMAIL, key: process.env.FIREBASE_PRIVATE_KEY };
      try {
        delete process.env.FIREBASE_PROJECT_ID;
        expect(alertService.getPushMessaging()).toBe(null);
        // A throwaway key, written the way .env holds it: one line with literal \n
        const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        process.env.FIREBASE_PROJECT_ID = 'push-test-project';
        process.env.FIREBASE_CLIENT_EMAIL = 'push-test@push-test-project.iam.gserviceaccount.com';
        process.env.FIREBASE_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/\n/g, '\\n');
        const messaging = alertService.getPushMessaging();
        expect(typeof messaging?.send).toBe('function');
        expect(alertService.getPushMessaging() === messaging).toBe(true);   // one app, reused
      } finally {
        for (const [k, v] of [['FIREBASE_PROJECT_ID', saved.id], ['FIREBASE_CLIENT_EMAIL', saved.email], ['FIREBASE_PRIVATE_KEY', saved.key]] as const) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
      }
    });

    it('sends a push to the user\'s device token and respects the push setting', async () => {
      const sent: any[] = [];
      const original = alertService.getPushMessaging;
      alertService.getPushMessaging = () => ({ send: async (m: any) => { sent.push(m); return 'msg-id'; } }) as any;
      try {
        expect(await alertService.sendPushNotification(pool, testUserId, 'T', 'B')).toBe(false);   // no device token
        await pool.query('UPDATE users SET fcm_token = $1 WHERE id = $2', ['test-device-token', testUserId]);
        await alertService.updatePreferences(pool, testUserId, { push_enabled: true } as any);
        expect(await alertService.sendPushNotification(pool, testUserId, 'Balance dropped', 'Check your account')).toBe(true);
        expect(sent.length).toBe(1);
        expect(sent[0].token).toBe('test-device-token');
        expect(sent[0].notification.title).toBe('Balance dropped');

        await alertService.updatePreferences(pool, testUserId, { push_enabled: false } as any);
        expect(await alertService.sendPushNotification(pool, testUserId, 'T', 'B')).toBe(false);
        expect(sent.length).toBe(1);
      } finally {
        alertService.getPushMessaging = original;
      }
    });

    it('sends email or console fallback without crashing', async () => {
      // In dev mode / test, sendEmail handles delivery
      const sent = await alertService.sendEmail({
        to: 'delivered@resend.dev',
        subject: 'Test Notification',
        html: '<p>This is a test notification</p>'
      });
      expect(typeof sent).toBe('boolean');
    });

  });
}
