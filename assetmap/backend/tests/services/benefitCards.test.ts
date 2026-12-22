import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import type { Pool } from 'pg';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { buildApiApp } from '../../src/runtime/httpApp';
import {
  benefitsReport, getBenefitsView, hideCard, isBenefitCard, showCard, suggestedCards, type BenefitsReport,
} from '../../src/accounts/benefitCards';
import { eraseUserData } from '../../src/accounts/userErasure';

// "Not for me" on the Govt. Benefits suggestions, and the counts behind "Measure, then widen"
// (src/accounts/benefitCards.ts, migration 070).

const MOCK_USER = '00000000-0000-4000-a000-000000000001';
const TODAY = '2026-12-21';
const age30 = { ageOf: async () => ({ min: 30, max: 30 }) };

const events = async (uid: string) => (await pool.query(
  'SELECT card, event, times, first_at, last_at FROM accounts.benefit_events WHERE user_id = $1 ORDER BY card, event', [uid],
)).rows as Array<{ card: string; event: string; times: number; first_at: Date; last_at: Date }>;
const times = async (uid: string, card: string, event: string) =>
  (await events(uid)).find(e => e.card === card && e.event === event)?.times ?? 0;

const cardOf = (r: BenefitsReport, card: string) => r.cards.find(c => c.card === card)!;

export function registerBenefitCardsTests() {
  describe('benefit suggestions (pure)', () => {
    const kisan = (status: string) => ({ status } as any);
    const apy = (status: string) => ({ status } as any);

    it('one card per situation: PM-KISAN may qualify or stopped, the pension can join', () => {
      expect(suggestedCards({ kisan: kisan('MAY_QUALIFY'), apy: apy('CAN_JOIN') })).toEqual(['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN']);
      expect(suggestedCards({ kisan: kisan('STOPPED'), apy: apy('UNKNOWN') })).toEqual(['KISAN_STOPPED']);
      expect(suggestedCards({ kisan: kisan('RECEIVING'), apy: apy('HAS_IT') })).toEqual([]);
      expect(suggestedCards({ kisan: kisan('NO_FARM_LAND'), apy: apy('OUTSIDE_JOINING_AGE') })).toEqual([]);
    });

    it('accepts only known card ids', () => {
      expect(isBenefitCard('APY_CAN_JOIN')).toBe(true);
      for (const bad of ['PAGE', 'apy_can_join', 'APY', '', null, undefined, 42, ['APY_CAN_JOIN']]) {
        expect(isBenefitCard(bad)).toBe(false);
      }
    });
  });

  describe('"Not for me" and suggestion counts (database)', () => {
    let mine: string;   // farm land, a bank account, aged 30: both suggestions
    let theirs: string; // the same situation, another user
    let before: BenefitsReport;

    const mkUser = async () => (await pool.query(
      'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id',
      [crypto.randomBytes(16).toString('hex'), encryptPII('Suggestion Tester')],
    )).rows[0].id as string;
    const setUp = async (uid: string) => {
      await pool.query(
        `INSERT INTO land_records (user_id, survey_number_enc, owner_name_enc, district, state, state_code, area_value, area_unit,
                                   land_type, ownership_type, source, source_record_id)
         VALUES ($1, $2, $3, 'Nashik', 'Maharashtra', 'MH', 2.5, 'acres', 'Agricultural', 'self', 'manual', $4)`,
        [uid, encryptPII('SUR-1'), encryptPII('Owner Name'), crypto.randomUUID()],
      );
      await pool.query(
        `INSERT INTO asset_snapshots_aa (user_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted)
         VALUES ($1, 'DEPOSIT', 'HDFC Bank', $2, $3)`,
        [uid, encryptPII('XXXX1234'), encryptPII('1000.00')],
      );
    };
    const cleanUp = async (uid: string) => {
      for (const t of ['accounts.benefit_events', 'accounts.benefit_dismissals', 'land_records', 'asset_snapshots_aa', 'users']) {
        await pool.query(`DELETE FROM ${t} WHERE ${t === 'users' ? 'id' : 'user_id'} = $1`, [uid]).catch(() => {});
      }
    };

    beforeAll(async () => {
      before = await benefitsReport(pool);
      mine = await mkUser();
      theirs = await mkUser();
      await setUp(mine);
      await setUp(theirs);
    });

    afterAll(async () => {
      for (const uid of [mine, theirs].filter(Boolean)) await cleanUp(uid);
    });

    it('shows both suggestions and counts the page view and each suggestion shown', async () => {
      const v = await getBenefitsView(pool, mine, TODAY, age30);
      expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN']);
      expect(v.hidden).toEqual([]);
      expect(v.kisan.status).toBe('MAY_QUALIFY');
      expect(v.apy.status).toBe('CAN_JOIN');
      expect((await events(mine)).map(e => `${e.card}:${e.event}:${e.times}`))
        .toEqual(['APY_CAN_JOIN:shown:1', 'KISAN_MAY_QUALIFY:shown:1', 'PAGE:viewed:1']);
    });

    it('a second view adds to the count and keeps the first time', async () => {
      const [first] = (await events(mine)).filter(e => e.card === 'PAGE');
      await getBenefitsView(pool, mine, TODAY, age30);
      const [again] = (await events(mine)).filter(e => e.card === 'PAGE');
      expect(again.times).toBe(2);
      expect(again.first_at.getTime()).toBe(first.first_at.getTime());
      expect(again.last_at.getTime() >= first.last_at.getTime()).toBe(true);
    });

    it('"Not for me" hides the suggestion on every later view and stops counting it as shown', async () => {
      await hideCard(pool, mine, 'APY_CAN_JOIN');
      for (let i = 0; i < 2; i++) {
        const v = await getBenefitsView(pool, mine, TODAY, age30);
        expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY']);
        expect(v.hidden).toEqual(['APY_CAN_JOIN']);
        // The check itself is unchanged: hiding a suggestion doesn't change what we found
        expect(v.apy.status).toBe('CAN_JOIN');
      }
      expect(await times(mine, 'APY_CAN_JOIN', 'shown')).toBe(2);
      expect(await times(mine, 'KISAN_MAY_QUALIFY', 'shown')).toBe(4);
      expect(await times(mine, 'APY_CAN_JOIN', 'dismissed')).toBe(1);
    });

    it('pressing "Not for me" twice is one dismissal', async () => {
      await hideCard(pool, mine, 'APY_CAN_JOIN');
      expect(await times(mine, 'APY_CAN_JOIN', 'dismissed')).toBe(1);
      const n = await pool.query('SELECT COUNT(*)::int AS n FROM accounts.benefit_dismissals WHERE user_id = $1', [mine]);
      expect(n.rows[0].n).toBe(1);
    });

    it("one user's choice never hides or shows anything for another user", async () => {
      const v = await getBenefitsView(pool, theirs, TODAY, age30);
      expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN']);
      expect(v.hidden).toEqual([]);
      // The other user pressing "Show again" on the same card leaves my choice alone
      await showCard(pool, theirs, 'APY_CAN_JOIN');
      expect((await getBenefitsView(pool, mine, TODAY, age30)).hidden).toEqual(['APY_CAN_JOIN']);
      expect(await times(theirs, 'APY_CAN_JOIN', 'restored')).toBe(0);
      expect(await times(theirs, 'APY_CAN_JOIN', 'dismissed')).toBe(0);
    });

    it('hiding one situation does not hide another (may qualify vs payments stopped)', async () => {
      await hideCard(pool, mine, 'KISAN_STOPPED');
      const v = await getBenefitsView(pool, mine, TODAY, age30);
      expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY']);
      // Only suggestions that apply now are listed as hidden
      expect(v.hidden).toEqual(['APY_CAN_JOIN']);
      await showCard(pool, mine, 'KISAN_STOPPED');
    });

    it('"Show again" brings the suggestion back and is counted', async () => {
      await showCard(pool, mine, 'APY_CAN_JOIN');
      const v = await getBenefitsView(pool, mine, TODAY, age30);
      expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN']);
      expect(v.hidden).toEqual([]);
      expect(await times(mine, 'APY_CAN_JOIN', 'restored')).toBe(1);
      // Showing a card that isn't hidden changes nothing
      await showCard(pool, mine, 'APY_CAN_JOIN');
      expect(await times(mine, 'APY_CAN_JOIN', 'restored')).toBe(1);
    });

    it('the report counts users, not page loads, and contains no user id', async () => {
      await hideCard(pool, theirs, 'KISAN_MAY_QUALIFY');
      const after = await benefitsReport(pool);
      const diff = (card: string, key: 'shown' | 'openedLink' | 'dismissed' | 'restored' | 'hiddenNow') =>
        cardOf(after, card)[key] - cardOf(before, card)[key];
      expect(after.pageViewers - before.pageViewers).toBe(2);
      expect(diff('APY_CAN_JOIN', 'shown')).toBe(2);
      expect(diff('KISAN_MAY_QUALIFY', 'shown')).toBe(2);
      expect(diff('APY_CAN_JOIN', 'dismissed')).toBe(1);
      expect(diff('APY_CAN_JOIN', 'restored')).toBe(1);
      expect(diff('APY_CAN_JOIN', 'hiddenNow')).toBe(0);
      expect(diff('KISAN_MAY_QUALIFY', 'dismissed')).toBe(1);
      expect(diff('KISAN_MAY_QUALIFY', 'hiddenNow')).toBe(1);
      expect(diff('KISAN_STOPPED', 'dismissed')).toBe(1);
      expect(diff('KISAN_STOPPED', 'hiddenNow')).toBe(0);
      const json = JSON.stringify(after);
      expect(json.includes(mine) || json.includes(theirs)).toBe(false);
    });

    it('a window counts only users active since its start', async () => {
      const future = await benefitsReport(pool, new Date(Date.now() + 86_400_000));
      expect(future.pageViewers).toBe(0);
      expect(future.cards.every(c => c.shown === 0 && c.dismissed === 0)).toBe(true);
      expect(future.since).toBeTruthy();
    });

    it('a failed count never breaks the page', async () => {
      const failing = new Proxy(pool, {
        get(target, prop) {
          if (prop === 'query') {
            return (sql: string, params?: unknown[]) => (typeof sql === 'string' && sql.includes('INSERT INTO accounts.benefit_events')
              ? Promise.reject(Object.assign(new Error('count failed'), { code: '53300' }))
              : target.query(sql, params as any[]));
          }
          const v = (target as any)[prop];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as Pool;
      const before = await times(mine, 'PAGE', 'viewed');
      const v = await getBenefitsView(failing, mine, TODAY, age30);
      expect(v.suggestions).toEqual(['KISAN_MAY_QUALIFY', 'APY_CAN_JOIN']);
      expect(await times(mine, 'PAGE', 'viewed')).toBe(before);
    });

    it('account deletion removes the choices and the counts', async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await eraseUserData(client, theirs);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      expect(await events(theirs)).toHaveLength(0);
      const d = await pool.query('SELECT COUNT(*)::int AS n FROM accounts.benefit_dismissals WHERE user_id = $1', [theirs]);
      expect(d.rows[0].n).toBe(0);
      // Nobody else's rows went with them
      expect((await events(mine)).length > 0).toBe(true);
    });
  });

  describe('benefit suggestion routes (MOCK_MODE)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const mockMode = process.env.MOCK_MODE;
    const clear = async () => {
      await pool.query('DELETE FROM accounts.benefit_events WHERE user_id = $1', [MOCK_USER]);
      await pool.query('DELETE FROM accounts.benefit_dismissals WHERE user_id = $1', [MOCK_USER]);
    };

    beforeAll(async () => {
      process.env.MOCK_MODE = 'true';
      app = await buildApiApp({ services: ['accounts'], logger: false });
      await clear();
    });

    afterAll(async () => {
      await app?.close();
      await clear().catch(() => {});
      if (mockMode === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = mockMode;
    });

    it('GET lists the suggestions and the hidden ones, and counts the view', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/benefits' });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(Array.isArray(data.suggestions)).toBe(true);
      expect(data.hidden).toEqual([]);
      expect(await times(MOCK_USER, 'PAGE', 'viewed')).toBe(1);
    });

    it('"Not for me" and "Show again" take only known suggestions', async () => {
      for (const card of ['PAGE', 'apy_can_join', '', 'DROP TABLE']) {
        const res = await app.inject({ method: 'POST', url: '/api/benefits/dismissals', payload: { card } });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe('GENERAL_001');
      }
      expect((await app.inject({ method: 'POST', url: '/api/benefits/dismissals', payload: {} })).statusCode).toBe(400);
      expect((await app.inject({ method: 'DELETE', url: '/api/benefits/dismissals/PAGE' })).statusCode).toBe(400);
    });

    it('"Not for me" hides the suggestion and "Show again" brings it back', async () => {
      const hide = await app.inject({ method: 'POST', url: '/api/benefits/dismissals', payload: { card: 'KISAN_MAY_QUALIFY' } });
      expect(hide.statusCode).toBe(200);
      expect(hide.json().data).toEqual({ card: 'KISAN_MAY_QUALIFY', hidden: true });
      const rows = await pool.query('SELECT card FROM accounts.benefit_dismissals WHERE user_id = $1', [MOCK_USER]);
      expect(rows.rows.map((r: any) => r.card)).toEqual(['KISAN_MAY_QUALIFY']);

      const show = await app.inject({ method: 'DELETE', url: '/api/benefits/dismissals/KISAN_MAY_QUALIFY' });
      expect(show.statusCode).toBe(200);
      expect(show.json().data).toEqual({ card: 'KISAN_MAY_QUALIFY', hidden: false });
      const left = await pool.query('SELECT COUNT(*)::int AS n FROM accounts.benefit_dismissals WHERE user_id = $1', [MOCK_USER]);
      expect(left.rows[0].n).toBe(0);
    });

    it('counts a link open, and only link opens come from the browser', async () => {
      const ok = await app.inject({ method: 'POST', url: '/api/benefits/events', payload: { card: 'APY_CAN_JOIN', event: 'opened_link' } });
      expect(ok.statusCode).toBe(200);
      expect(await times(MOCK_USER, 'APY_CAN_JOIN', 'opened_link')).toBe(1);
      for (const payload of [
        { card: 'APY_CAN_JOIN', event: 'shown' }, { card: 'APY_CAN_JOIN', event: 'dismissed' },
        { card: 'APY_CAN_JOIN', event: 'answered_yes' }, { card: 'PAGE', event: 'opened_link' }, {},
      ]) {
        expect((await app.inject({ method: 'POST', url: '/api/benefits/events', payload })).statusCode).toBe(400);
      }
      expect(await times(MOCK_USER, 'APY_CAN_JOIN', 'shown')).toBe(0);
    });
  });
}
