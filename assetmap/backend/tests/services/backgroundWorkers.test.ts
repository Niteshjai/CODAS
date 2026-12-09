import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { alertService } from '../../src/services/alertService';
import { snapshotUserNetWorth } from '../../src/workers/netWorthSnapshotWorker';
import { compareAndAlert } from '../../src/workers/assetChangeWorker';
import { insertLandRecord } from '../../src/db/queries/landRecords';

// The daily net worth snapshot feeds the 8AM alert job, which sends "check your accounts
// immediately" SMS. Both must count the same accounts the dashboard shows and must not raise
// fraud-style alerts for changes the user made themselves (new / renewed / revoked consent).
export function registerBackgroundWorkerTests() {
  describe('background workers (net worth snapshot + asset change alerts)', () => {
    let userId: string;
    const mobileEnc = encryptPII('+919812345678');
    const originals = { sms: alertService.sendSMS, push: alertService.sendPushNotification, email: alertService.sendEmail };
    const sent: string[] = [];

    const consent = async (status: string, createdDaysAgo: number) => (await pool.query(
      `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status, created_at)
       VALUES ($1, $2, ARRAY['DEPOSIT']::fi_type[], 'Worker test consent', CURRENT_DATE - 365, CURRENT_DATE + 30,
               $3::consent_status, NOW() - make_interval(days => $4::int))
       RETURNING id`,
      [userId, crypto.randomUUID(), status, createdDaysAgo]
    )).rows[0].id as string;
    const account = (consentId: string, fiType: string, rupees: string) => pool.query(
      `INSERT INTO asset_snapshots_aa (user_id, consent_id, fi_type, institution_name, balance_encrypted)
       VALUES ($1, $2, $3, 'Test Bank', $4)`,
      [userId, consentId, fiType, encryptPII(rupees)]
    );
    const daySnapshot = (daysAgo: number, totalPaise: number, accounts: number) => pool.query(
      `INSERT INTO asset_snapshots (user_id, snapshot_date, total_balance_paise, total_accounts)
       VALUES ($1, CURRENT_DATE - $2::int, $3, $4)
       ON CONFLICT (user_id, snapshot_date) DO UPDATE SET total_balance_paise = EXCLUDED.total_balance_paise, total_accounts = EXCLUDED.total_accounts`,
      [userId, daysAgo, totalPaise, accounts]
    );
    const alerts = async (type: string) =>
      (await pool.query('SELECT count(*)::int AS n FROM user_alerts WHERE user_id = $1 AND alert_type = $2', [userId, type])).rows[0].n as number;
    const userRow = () => ({ id: userId, mobile_encrypted: mobileEnc, email_encrypted: null });

    beforeAll(async () => {
      userId = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1, $2, $3) RETURNING id',
        [crypto.randomBytes(16).toString('hex'), encryptPII('Worker Test'), mobileEnc]
      )).rows[0].id;
      alertService.sendSMS = (async (_u: string, _to: string, body: string) => { sent.push(`sms:${body}`); return true }) as any;
      alertService.sendPushNotification = (async (_p: any, _u: string, title: string) => { sent.push(`push:${title}`); return true }) as any;
      alertService.sendEmail = (async () => true) as any;
    });

    afterAll(async () => {
      alertService.sendSMS = originals.sms;
      alertService.sendPushNotification = originals.push;
      alertService.sendEmail = originals.email;
      if (!userId) return;
      for (const t of ['user_alerts', 'asset_snapshots', 'asset_snapshots_aa', 'consents', 'land_records']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
      }
      await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    });

    it('counts each account once across active consents (no double count, no revoked accounts)', async () => {
      const older = await consent('ACTIVE', 3);
      const newer = await consent('ACTIVE', 0);     // a renewal: same account under both
      const revoked = await consent('REVOKED', 10);
      await account(older, 'DEPOSIT', '1000.00');
      await account(newer, 'DEPOSIT', '1000.00');
      await account(newer, 'MUTUAL_FUND', '500.50');
      await account(revoked, 'DEPOSIT', '700.00');

      await snapshotUserNetWorth(pool, userId);
      const s = (await pool.query(
        'SELECT total_balance_paise, total_accounts FROM asset_snapshots WHERE user_id = $1 AND snapshot_date = CURRENT_DATE', [userId]
      )).rows[0];
      expect(Number(s.total_balance_paise)).toBe(150050);
      expect(Number(s.total_accounts)).toBe(2);
    });

    it('raises no balance/account alert when a consent changed since yesterday', async () => {
      await daySnapshot(1, 1_000_000_00, 2);
      await daySnapshot(0, 100_000_00, 2);           // 90% drop, but a consent was created today
      await compareAndAlert(pool, userRow());
      expect(await alerts('balance_drop')).toBe(0);
      expect(sent.length).toBe(0);
    });

    it('raises a balance-drop alert for a like-for-like drop with no consent change', async () => {
      await pool.query(`UPDATE consents SET created_at = NOW() - INTERVAL '5 days' WHERE user_id = $1`, [userId]);
      await compareAndAlert(pool, userRow());
      expect(await alerts('balance_drop')).toBe(1);
      expect(sent.some(m => m.startsWith('sms:') && m.includes('balance dropped'))).toBe(true);
    });

    it('does not call it a balance drop when accounts left the scope; flags genuinely new accounts', async () => {
      await pool.query('DELETE FROM user_alerts WHERE user_id = $1', [userId]);
      sent.length = 0;
      await daySnapshot(0, 100_000_00, 1);           // one account gone: not a drop in balance
      await compareAndAlert(pool, userRow());
      expect(await alerts('balance_drop')).toBe(0);
      expect(await alerts('new_account_linked')).toBe(0);

      await daySnapshot(0, 1_200_000_00, 3);         // a new account appeared without a new consent
      await compareAndAlert(pool, userRow());
      expect(await alerts('new_account_linked')).toBe(1);
      expect(await alerts('balance_drop')).toBe(0);
    });

    it('land alert: not on first fetch or a routine re-sync, only on a real registry change', async () => {
      await pool.query('DELETE FROM user_alerts WHERE user_id = $1', [userId]);
      sent.length = 0;
      const record = {
        source: 'zoop', sourceRecordId: `worker-test-${userId}`, ownerName: 'Worker Test',
        state: 'Maharashtra', stateCode: 'MH', titleStatus: 'clear', mutationStatus: 'completed', syncFrequencyDays: 30,
      };
      await insertLandRecord(pool, userId, record, {});               // first fetch
      await compareAndAlert(pool, userRow());
      expect(await alerts('land_ownership_change')).toBe(0);

      await insertLandRecord(pool, userId, record, {});               // routine re-sync, same data
      await compareAndAlert(pool, userRow());
      expect(await alerts('land_ownership_change')).toBe(0);

      await insertLandRecord(pool, userId, { ...record, mutationStatus: 'pending' }, {});  // registry changed
      await compareAndAlert(pool, userRow());
      expect(await alerts('land_ownership_change')).toBe(1);
      expect(sent.some(m => m.startsWith('sms:') && m.includes('land record'))).toBe(true);
    });
  });
}
