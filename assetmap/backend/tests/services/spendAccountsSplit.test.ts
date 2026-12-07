import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { serviceClient, ServiceCallError } from '../../src/platform/serviceClient';
import { signServiceToken } from '../../src/platform/serviceToken';
import {
  raiseAlert, deliverAlert, listAaTransactionsPage, iterateAaTransactions, countAaAccounts,
} from '../../src/platform/accountsAlertsClient';
import { getNetFlowByMonth } from '../../src/platform/spendClient';
import { setAlertDeliveryDepsForTests } from '../../src/accounts/alertDelivery';
import { countPendingTransactions, classifyPendingTransactions } from '../../src/spend/spendOrchestrator';
import { netWorthTracker } from '../../src/services/netWorthTracker';
import { buildApiApp } from '../../src/runtime/httpApp';

// Spend, accounts and family no longer share tables: alerts and AA transactions go through
// accounts' internal API, net-flow through spend's. These tests cover those routes and callers.

async function makeUser(label: string, opts: { email?: boolean } = {}): Promise<string> {
  const res = await pool.query(
    `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted, email_encrypted) VALUES ($1,$2,$3,$4) RETURNING id`,
    [crypto.randomBytes(16).toString('hex'), encryptPII(label), encryptPII('+919876543210'),
     opts.email ? encryptPII('split@example.com') : null]);
  return res.rows[0].id as string;
}

const addAaTx = (userId: string, accountId: string, date: string, narration: string | null, amount: number, k: string, type = 'DEBIT') =>
  pool.query(`INSERT INTO transactions (account_id, user_id, date, narration, type, amount, account_key, dedupe_key)
              VALUES ($1,$2,$3::timestamptz,$4,$5,$6,$7,$8)`,
    [accountId, userId, `${date}T06:00:00Z`, narration, type, amount, `ak-${userId}`, `${userId}-${k}`]);

export function registerSpendAccountsSplitTests() {
  describe('spend / accounts / family over internal APIs', () => {
    const users: string[] = [];
    let u: string;
    const sent = { emails: [] as string[], pushes: [] as string[], sms: [] as string[] };

    beforeAll(async () => {
      u = await makeUser('Split User', { email: true });
      users.push(u);
      setAlertDeliveryDepsForTests({
        sendSMS: async (_u, _m, t) => { sent.sms.push(t); return true; },
        sendEmail: async (o) => { sent.emails.push(o.subject); return true; },
        sendPush: async (_p, _u, t) => { sent.pushes.push(t); return true; },
      });
    });
    afterAll(async () => {
      setAlertDeliveryDepsForTests(null);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    });

    it('creates an alert once per dedupe key and returns the first one on a repeat', async () => {
      const input = { type: 'bill_due_soon', severity: 'info' as const, title: 'Bill due soon: X', body: 'X is due.', metadata: { a: 1 }, dedupeKey: 'k1' };
      const first = await raiseAlert(u, input, { as: 'spend' });
      expect(first.created).toBe(true);
      const again = await raiseAlert(u, input, { as: 'spend' });
      expect(again.created).toBe(false);
      expect(again.alertId).toBe(first.alertId);
      const other = await raiseAlert(u, { ...input, dedupeKey: 'k2' }, { as: 'spend' });
      expect(other.created).toBe(true);
      const row = (await pool.query('SELECT metadata FROM user_alerts WHERE id = $1', [first.alertId])).rows[0];
      expect(row.metadata.dedupeKey).toBe('k1');
      expect(row.metadata.a).toBe(1);
    });

    it('rejects a malformed alert and a service token for another audience', async () => {
      let status = 0;
      try { await serviceClient.call('accounts', 'POST', `/internal/accounts/users/${u}/alerts`, { as: 'spend', body: { type: 'x' } }); }
      catch (e) { status = (e as ServiceCallError).status; }
      expect(status).toBe(400);
      const app = await buildApiApp({ services: ['accounts'], logger: false });
      try {
        const res = await app.inject({
          method: 'POST', url: `/internal/accounts/users/${u}/alerts`, payload: {},
          headers: { 'x-service-token': signServiceToken({ from: 'spend', to: 'legacy' }) },
        });
        expect(res.statusCode).toBe(401);
      } finally { await app.close(); }
    });

    it('delivers per the alert preferences: topic off means nothing, on means email + push, SMS only after its opt-in', async () => {
      await pool.query(`INSERT INTO alert_preferences (user_id, email_enabled, sms_enabled, push_enabled, alert_budget_projection, alert_bill_reminder, spend_alert_sms)
                        VALUES ($1,true,true,true,false,true,false) ON CONFLICT (user_id) DO UPDATE SET
                        email_enabled = true, sms_enabled = true, push_enabled = true, alert_budget_projection = false,
                        alert_bill_reminder = true, spend_alert_sms = false`, [u]);
      const a = await raiseAlert(u, { type: 'budget_exceeded', severity: 'warning', title: 'Food budget exceeded', body: 'Over.' }, { as: 'spend' });
      const off = await deliverAlert(u, a.alertId, 'budget', { as: 'spend' });
      expect(off).toEqual({ email: false, push: false, sms: false });
      expect(sent.emails).toHaveLength(0);

      const b = await raiseAlert(u, { type: 'bill_due_soon', severity: 'info', title: 'Bill due soon: Y', body: 'Y is due.' }, { as: 'spend' });
      const on = await deliverAlert(u, b.alertId, 'bill', { as: 'spend' });
      expect(on).toEqual({ email: true, push: true, sms: false });
      expect(sent.emails).toEqual(['AssetMap: Bill due soon: Y']);
      const flags = (await pool.query('SELECT email_sent, push_sent, sms_sent FROM user_alerts WHERE id = $1', [b.alertId])).rows[0];
      expect(flags.email_sent).toBe(true);
      expect(flags.push_sent).toBe(true);
      expect(flags.sms_sent).toBe(false);
    });

    it('answers 404 for delivery of an alert that is not the user\'s', async () => {
      let status = 0;
      try { await deliverAlert(u, crypto.randomUUID(), 'bill', { as: 'spend' }); } catch (e) { status = (e as ServiceCallError).status; }
      expect(status).toBe(404);
    });

    it('pages classifiable AA transactions in (date, id) order, with a slim form and exclusions', async () => {
      const acct = crypto.randomUUID();
      await addAaTx(u, acct, '2026-01-01', 'UPI ONE', 10, 't1');
      await addAaTx(u, acct, '2026-01-02', 'UPI TWO', 20.5, 't2', 'CREDIT');
      await addAaTx(u, acct, '2026-01-03', 'Incremental Sync Debit', 5, 't3');
      await addAaTx(u, acct, '2026-01-04', 'UPI THREE', 30, 't4');
      await addAaTx(u, acct, '2026-01-05', null, 40, 't5');         // no narration: not classifiable
      await addAaTx(u, acct, '2026-01-06', 'ZERO', 0, 't6');        // zero amount: not classifiable
      await addAaTx(u, acct, '2026-01-07', 'UPI FOUR', 50, 't7');

      const p1 = await listAaTransactionsPage(u, { as: 'spend', limit: 2 });
      expect(p1.transactions.map(t => t.narration)).toEqual(['UPI ONE', 'UPI TWO']);
      expect(p1.nextCursor === null).toBe(false);
      expect(p1.transactions[1].amount).toBe('20.50');
      expect(p1.transactions[1].date).toBe('2026-01-02');
      const p2 = await listAaTransactionsPage(u, { as: 'spend', limit: 2, cursor: p1.nextCursor! });
      expect(p2.transactions.map(t => t.narration)).toEqual(['Incremental Sync Debit', 'UPI THREE']);
      const p3 = await listAaTransactionsPage(u, { as: 'spend', limit: 2, cursor: p2.nextCursor! });
      expect(p3.transactions.map(t => t.narration)).toEqual(['UPI FOUR']);
      expect(p3.nextCursor).toBeNull();

      const all: string[] = [];
      for await (const page of iterateAaTransactions(u, { as: 'spend', pageSize: 2, excludeNarrations: ['Incremental Sync Debit'] })) {
        all.push(...page.map(t => t.narration as string));
      }
      expect(all).toEqual(['UPI ONE', 'UPI TWO', 'UPI THREE', 'UPI FOUR']);

      const slim = await listAaTransactionsPage(u, { as: 'spend', slim: true, since: '2026-01-04' });
      expect(slim.transactions).toHaveLength(2);
      expect(slim.transactions[0].narration === undefined).toBe(true);

      // several transactions on one day page without gaps or repeats
      const day = crypto.randomUUID();
      const u2 = await makeUser('Same Day');
      users.push(u2);
      for (let i = 0; i < 5; i++) await addAaTx(u2, day, '2026-02-01', `SAME ${i}`, 1 + i, `s${i}`);
      const seen: string[] = [];
      for await (const page of iterateAaTransactions(u2, { as: 'spend', pageSize: 2 })) seen.push(...page.map(t => t.narration as string));
      expect(seen.length).toBe(5);
      expect(new Set(seen).size).toBe(5);

      let status = 0;
      try { await listAaTransactionsPage(u, { as: 'spend', cursor: 'not-a-cursor' }); } catch (e) { status = (e as ServiceCallError).status; }
      expect(status).toBe(400);
    });

    it('counts linked AA accounts by type', async () => {
      expect(await countAaAccounts(u, 'DEPOSIT', { as: 'spend' })).toBe(0);
      const consent = (await pool.query(
        `INSERT INTO consents (user_id, consent_id, fi_types, purpose, date_range_start, date_range_end, status)
         VALUES ($1,$2,ARRAY['DEPOSIT']::fi_type[],'t',CURRENT_DATE - 30,CURRENT_DATE + 30,'ACTIVE') RETURNING id`,
        [u, crypto.randomUUID()])).rows[0].id;
      await pool.query(`INSERT INTO asset_snapshots_aa (user_id, consent_id, fi_type, institution_name, balance_encrypted)
                        VALUES ($1,$2,'DEPOSIT','Test Bank',$3)`, [u, consent, encryptPII('100')]);
      expect(await countAaAccounts(u, 'DEPOSIT', { as: 'spend' })).toBe(1);
      expect(await countAaAccounts(u, 'MUTUAL_FUNDS', { as: 'spend' })).toBe(0);
    });

    it('spend classifies pending transactions read from accounts, once', async () => {
      // the four classifiable, non-simulated rows from the paging test are pending
      expect(await countPendingTransactions(pool, u)).toBe(4);
      const first = await classifyPendingTransactions(pool, u, null);
      expect(first.classified).toBe(4);
      expect(await countPendingTransactions(pool, u)).toBe(0);
      const again = await classifyPendingTransactions(pool, u, null);
      expect(again.classified).toBe(0);
      const n = Number((await pool.query('SELECT COUNT(*) FROM classified_transactions WHERE user_id = $1', [u])).rows[0].count);
      expect(n).toBe(4);
    });

    it('serves net-flow sums per month and type, and net-worth history counts credits as inflows', async () => {
      const user = await makeUser('Net Flow');
      users.push(user);
      const hash = (k: string) => crypto.createHash('sha256').update(`${user}:${k}`).digest('hex');
      const ins = (amountPaise: number, type: string, k: string) => pool.query(`
        INSERT INTO classified_transactions (user_id, transaction_date, narration, amount_paise, transaction_type, merchant_name,
          category, category_group, confidence, classified_by, needs_review, dedup_hash)
        VALUES ($1, CURRENT_DATE, 'x', $2, $3, 'M', 'FOOD', 'expense', 90, 'rule_engine', false, $4)`,
        [user, amountPaise, type, hash(k)]);
      await ins(10050, 'debit', 'a');   // 100 whole rupees
      await ins(5099, 'debit', 'b');    // 50
      await ins(20000, 'credit', 'c');  // 200
      const month = (await pool.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM') AS m`)).rows[0].m as string;

      const flows = await getNetFlowByMonth(user, '12m', { as: 'accounts' });
      const get = (type: string) => Number(flows.find(f => f.month === month && f.type === type)?.units);
      expect(get('debit')).toBe(150);
      expect(get('credit')).toBe(200);

      await pool.query(`INSERT INTO networth_monthly (user_id, month, total_paise, bank_paise, investments_paise, land_paise)
                        VALUES ($1, date_trunc('month', CURRENT_DATE), 5000000, 1000000, 2000000, 2000000)`, [user]);
      const history = await netWorthTracker.getNetWorthHistory(pool, user, '12m');
      expect(history.monthly).toHaveLength(13);
      // This month's net flow is +200 (credit) - 150 (debits) = +50 rupees, so the month before held 50 less.
      // (Before the fix the type was compared to 'CREDIT' while rows store lowercase, so every row was an outflow
      // and the previous month came out 350 rupees higher.)
      const prev = history.monthly[history.monthly.length - 2];
      expect(parseInt(prev.bank_paise)).toBe(1000000 - 50 * 100);
      expect(parseInt(prev.total_paise)).toBe(5000000 - 50 * 100);
    });
  });
}
