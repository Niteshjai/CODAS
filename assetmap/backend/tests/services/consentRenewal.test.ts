import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { classifyConsent, getConsentHealth } from '../../src/services/consentHealth';
import { createConsentRequest, fetchFinancialData, handleConsentCallback } from '../../src/services/accountAggregator';

const day = (offsetDays: number, from: Date = new Date()): string =>
  new Date(from.getTime() + offsetDays * 86400000).toISOString().slice(0, 10);

export function registerConsentRenewalTests() {
  describe('consent renewal (health + replaces_consent_id)', () => {
    let userId: string;

    const insertConsent = async (opts: { status?: string; createdDaysAgo?: number; rangeEndOffset: number; fiTypes?: string[]; replaces?: string }) => {
      const consentId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status, created_at, replaces_consent_id)
         VALUES ($1, $2, $3::fi_type[], 'Renewal test consent purpose', $4, $5, $6::consent_status, NOW() - make_interval(days => $7::int), $8)`,
        [userId, consentId, opts.fiTypes ?? ['DEPOSIT'], day(-365), day(opts.rangeEndOffset), opts.status ?? 'ACTIVE', opts.createdDaysAgo ?? 0, opts.replaces ?? null]
      );
      return consentId;
    };
    const statusOf = async (consentId: string) =>
      (await pool.query('SELECT status FROM consents WHERE consent_id = $1', [consentId])).rows[0]?.status as string;

    beforeAll(async () => {
      userId = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, NULL) RETURNING id',
        [crypto.randomBytes(16).toString('hex')]
      )).rows[0].id;
    });

    afterAll(async () => {
      if (!userId) return;
      // let background fetches/agent enqueues from the tests settle before deleting rows
      await new Promise((r) => setTimeout(r, 500));
      for (const t of ['asset_snapshots_aa', 'transactions', 'agent_runs', 'consents']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]).catch(() => {});
      }
      await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    });

    it('classifies a consent whose data window ended on its creation day as needs_renewal', () => {
      const now = new Date();
      const r = classifyConsent({ status: 'ACTIVE', createdAt: day(-3, now), dateRangeEnd: day(-3, now) }, now);
      expect(r.health).toBe('needs_renewal');
      expect(r.reason.includes('new transactions')).toBe(true);
    });

    it('classifies a window ending within 14 days as needs_renewal, beyond as healthy', () => {
      const now = new Date();
      expect(classifyConsent({ status: 'ACTIVE', createdAt: day(-5, now), dateRangeEnd: day(10, now) }, now).health).toBe('needs_renewal');
      expect(classifyConsent({ status: 'ACTIVE', createdAt: day(-5, now), dateRangeEnd: day(60, now) }, now).health).toBe('healthy');
    });

    it('classifies expiring soon, healthy, revoked, expired and pending', () => {
      const now = new Date();
      // created just under 12 months ago: the 12-month duration ends in ~20 days, window still open
      const created = new Date(now);
      created.setUTCMonth(created.getUTCMonth() - 12);
      created.setUTCDate(created.getUTCDate() + 20);
      expect(classifyConsent({ status: 'ACTIVE', createdAt: created.toISOString(), dateRangeEnd: day(20, now) }, now).health).toBe('expiring_soon');
      expect(classifyConsent({ status: 'ACTIVE', createdAt: day(-1, now), dateRangeEnd: day(364, now) }, now).health).toBe('healthy');
      expect(classifyConsent({ status: 'REVOKED', createdAt: day(-1, now), dateRangeEnd: day(-1, now) }, now).health).toBe('revoked');
      expect(classifyConsent({ status: 'EXPIRED', createdAt: day(-400, now), dateRangeEnd: day(-30, now) }, now).health).toBe('expired');
      expect(classifyConsent({ status: 'ACTIVE', createdAt: day(-400, now), dateRangeEnd: day(-30, now) }, now).health).toBe('expired');
      expect(classifyConsent({ status: 'PENDING', createdAt: day(0, now), dateRangeEnd: day(300, now) }, now).health).toBe('pending');
    });

    it('getConsentHealth counts only needs_renewal toward needsAttention', async () => {
      const stale = await insertConsent({ createdDaysAgo: 5, rangeEndOffset: -5 });
      const healthy = await insertConsent({ createdDaysAgo: 1, rangeEndOffset: 360 });
      await insertConsent({ status: 'REVOKED', createdDaysAgo: 9, rangeEndOffset: -9 });
      const res = await getConsentHealth(userId);
      expect(res.needsAttention).toBe(1);
      expect(res.consents.find((c) => c.consentId === stale)!.health).toBe('needs_renewal');
      expect(res.consents.find((c) => c.consentId === healthy)!.health).toBe('healthy');
      expect(/^\d{4}-\d{2}-\d{2}$/.test(res.consents[0].dateRangeEnd)).toBe(true);
      await pool.query('DELETE FROM consents WHERE user_id = $1', [userId]);
    });

    it('links replaces_consent_id on the renewal consent and leaves the old one active', async () => {
      // createConsentRequest calls Setu outside MOCK_MODE: runAllTests points it at a refusing
      // local port, so this takes the mock fallback instead of reaching Setu's sandbox
      expect(new URL(process.env.SETU_AA_BASE_URL ?? 'https://fiu-sandbox.setu.co').hostname).toBe('127.0.0.1');
      const stale = await insertConsent({ createdDaysAgo: 5, rangeEndOffset: -5 });
      const created = await createConsentRequest(userId, ['DEPOSIT'], 'Renewal test consent purpose', day(-365), '', '', stale);
      const row = await pool.query('SELECT replaces_consent_id, status FROM consents WHERE consent_id = $1', [created.consentId]);
      expect(row.rows[0].replaces_consent_id).toBe(stale);
      expect(row.rows[0].status).toBe('PENDING');
      expect(await statusOf(stale)).toBe('ACTIVE');
    });

    it('revokes the replaced consent only after the new consent fetched data', async () => {
      const stale = await insertConsent({ createdDaysAgo: 5, rangeEndOffset: -5 });
      const fresh = await insertConsent({ status: 'PENDING', rangeEndOffset: 360, replaces: stale });
      await handleConsentCallback(fresh, 'ACTIVE');
      // handleConsentCallback returns once the status is ACTIVE; the fetch runs in the background
      let state = await statusOf(stale);
      const deadline = Date.now() + 8000;
      while (state !== 'REVOKED' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        state = await statusOf(stale);
      }
      expect(state).toBe('REVOKED');
      expect(await statusOf(fresh)).toBe('ACTIVE');
    });

    it('keeps the replaced consent when the new consent fetch fails', async () => {
      const stale = await insertConsent({ createdDaysAgo: 5, rangeEndOffset: -5 });
      const fresh = await insertConsent({ status: 'PENDING', rangeEndOffset: 360, replaces: stale });
      // not approved: fetchFinancialData rejects with "No active consent found"
      let threw = false;
      try { await fetchFinancialData(fresh, userId); } catch { threw = true; }
      expect(threw).toBe(true);
      expect(await statusOf(stale)).toBe('ACTIVE');
    });

    it('does not revoke when the new consent delivers no data', async () => {
      const stale = await insertConsent({ createdDaysAgo: 5, rangeEndOffset: -5 });
      // LAND_RECORDS is not an AA type: the sandbox returns no items for it
      const fresh = await insertConsent({ rangeEndOffset: 360, fiTypes: ['LAND_RECORDS'], replaces: stale });
      const items = await fetchFinancialData(fresh, userId);
      expect(items.length).toBe(0);
      expect(await statusOf(stale)).toBe('ACTIVE');
    });
  });
}
