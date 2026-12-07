import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { buildFeed } from '../../src/services/notificationCenter';
import {
  runSpendAlertJob, findDueBills, projectedExhaustionDate, istDate,
} from '../../src/spend/spendAlerts';
import type { AnalysisTx, BudgetBurn } from '../../src/spend/spendAnalysis';
import { setAlertDeliveryDepsForTests, AlertDeliveryDeps } from '../../src/accounts/alertDelivery';

// "Today" is injected: 18 Nov 2026, 10:30 IST (day 18 of 30)
const NOW = new Date('2026-11-18T05:00:00Z');
const NEXT_DAY = new Date('2026-11-19T05:00:00Z');

async function makeUser(label: string, opts: { plan?: 'plus' | null; email?: boolean } = {}): Promise<string> {
  const res = await pool.query(
    `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted, email_encrypted) VALUES ($1,$2,$3,$4) RETURNING id`,
    [crypto.randomBytes(16).toString('hex'), encryptPII(label), encryptPII('+919876543210'),
     opts.email ? encryptPII('spendalerts@example.com') : null],
  );
  const id = res.rows[0].id as string;
  if (opts.plan) {
    await pool.query(`INSERT INTO user_subscriptions (user_id, plan_id, status, price_paise) VALUES ($1,$2,'active',0)`, [id, opts.plan]);
  }
  return id;
}

async function addTx(userId: string, date: string, rupees: number, category: string, merchant: string) {
  await pool.query(`
    INSERT INTO classified_transactions (
      user_id, transaction_date, narration, amount_paise, transaction_type, merchant_name, category,
      category_group, confidence, classified_by, needs_review, dedup_hash
    ) VALUES ($1,$2::date,$3,$4,'debit',$5,$6,'expense',90,'rule_engine',false,$7)
  `, [userId, date, `${merchant} payment`, rupees * 100, merchant, category, crypto.randomBytes(16).toString('hex')]);
}

/** FOOD ₹7,000 by day 18 against a ₹10,000 budget (projects to ~₹11,667); Netflix ₹649 monthly, next due 21 Nov. */
async function seedSpender(userId: string) {
  await pool.query(`INSERT INTO category_budgets (user_id, category, budget_paise) VALUES ($1,'FOOD',1000000)`, [userId]);
  const meals = [['2026-11-02', 1500, 'Swiggy'], ['2026-11-05', 1800, 'Zomato'], ['2026-11-09', 1700, 'Cafe Aroma'], ['2026-11-14', 2000, 'Big Basket']] as const;
  for (const [d, amt, m] of meals) await addTx(userId, d, amt, 'FOOD', m);
  for (const d of ['2026-08-21', '2026-09-21', '2026-10-21']) await addTx(userId, d, 649, 'SUBSCRIPTIONS', 'Netflix');
}

async function countAlerts(userId: string, type: string): Promise<number> {
  return Number((await pool.query('SELECT COUNT(*) FROM user_alerts WHERE user_id=$1 AND alert_type=$2', [userId, type])).rows[0].count);
}
async function countLedger(userId: string): Promise<number> {
  return Number((await pool.query('SELECT COUNT(*) FROM spend_alert_log WHERE user_id=$1', [userId])).rows[0].count);
}

function recordingDeps(): AlertDeliveryDeps & { sms: string[]; emails: string[]; pushes: string[] } {
  const rec = { sms: [] as string[], emails: [] as string[], pushes: [] as string[] };
  return {
    ...rec,
    sendSMS: async (_u, _m, t) => { rec.sms.push(t); return true; },
    sendEmail: async (o) => { rec.emails.push(o.subject); return true; },
    sendPush: async (_p, _u, t) => { rec.pushes.push(t); return true; },
  };
}

// Delivery belongs to accounts now: the recorders are installed there (afterAll restores the real ones).
type JobOpts = { now: Date; deps: AlertDeliveryDeps; userIds: string[] };
function runJob(opts: JobOpts) {
  setAlertDeliveryDepsForTests(opts.deps);
  return runSpendAlertJob(pool, { now: opts.now, userIds: opts.userIds });
}

function aTx(id: string, date: string, amountRupees: number, category: string, merchant: string): AnalysisTx {
  return { id, date, amountPaise: amountRupees * 100, type: 'debit', category, subcategory: null, group: 'expense', merchant, needsReview: false };
}

export function registerSpendAlertTests() {
  describe('spendAlerts (projected budget alerts + bill reminders)', () => {
    const users: string[] = [];
    let spender: string;       // plus plan, budget + Netflix bill
    let racer: string;         // same data, hit by concurrent runs
    let quiet: string;         // all spend-alert toggles off
    let loud: string;          // every channel on
    let smsOptOut: string;     // email on, SMS opt-in left at its default (off)
    let freeUser: string;      // no spend_analyser access

    beforeAll(async () => {
      spender = await makeUser('Spend Alert User', { plan: 'plus' });
      racer = await makeUser('Racer', { plan: 'plus' });
      quiet = await makeUser('Quiet', { plan: 'plus', email: true });
      loud = await makeUser('Loud', { plan: 'plus', email: true });
      smsOptOut = await makeUser('Email only', { plan: 'plus', email: true });
      freeUser = await makeUser('Free User', { plan: null });
      users.push(spender, racer, quiet, loud, smsOptOut, freeUser);
      for (const u of users) await seedSpender(u);

      await pool.query(`INSERT INTO alert_preferences (user_id, email_enabled, sms_enabled, push_enabled, alert_budget_projection, alert_bill_reminder, spend_alert_sms)
                        VALUES ($1,true,true,true,false,false,true)`, [quiet]);
      await pool.query(`INSERT INTO alert_preferences (user_id, email_enabled, sms_enabled, push_enabled, spend_alert_sms)
                        VALUES ($1,true,true,true,true)`, [loud]);
      await pool.query(`INSERT INTO alert_preferences (user_id, email_enabled, sms_enabled, push_enabled)
                        VALUES ($1,true,true,true)`, [smsOptOut]);
    });

    afterAll(async () => {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); // cascades alerts, ledger, txs, budgets, prefs
    });

    it('computes India-local dates and the day a budget runs out', () => {
      expect(istDate(new Date('2026-11-18T20:00:00Z'))).toBe('2026-11-19'); // already the 19th in IST
      const burn = { budgetPaise: 1000000, spentPaise: 700000, daysElapsed: 18, daysInMonth: 30 } as BudgetBurn;
      expect(projectedExhaustionDate(burn, '2026-11')).toBe('2026-11-26');
    });

    it('finds only solid recurring bills due within three days', () => {
      const netflix = ['2026-08-21', '2026-09-21', '2026-10-21'].map((d, i) => aTx(`n${i}`, d, 649, 'SUBSCRIPTIONS', 'Netflix'));
      expect(findDueBills(netflix, '2026-11-18').map((b) => b.merchant)).toEqual(['Netflix']);
      expect(findDueBills(netflix, '2026-11-14')).toHaveLength(0); // 7 days away
      expect(findDueBills(netflix, '2026-11-22')).toHaveLength(0); // already past its date
      // only two payments is not solid enough to call a bill
      expect(findDueBills(netflix.slice(1), '2026-11-18')).toHaveLength(0);
      // repeated payments to people are not bills
      const rent = ['2026-08-21', '2026-09-21', '2026-10-21'].map((d, i) => aTx(`t${i}`, d, 5000, 'TRANSFERS', 'Ramesh'));
      expect(findDueBills(rent, '2026-11-18')).toHaveLength(0);
    });

    it('fires the projected-overspend alert once per month, even when the job runs twice', async () => {
      const deps = recordingDeps();
      const first = await runJob({ now: NOW, deps, userIds: [spender] });
      expect(first.budgetAlerts).toBe(1);
      const second = await runJob({ now: NOW, deps, userIds: [spender] });
      expect(second.budgetAlerts).toBe(0);

      expect(await countAlerts(spender, 'budget_projected_overspend')).toBe(1);
      const a = (await pool.query(`SELECT title, body, severity FROM user_alerts WHERE user_id=$1 AND alert_type='budget_projected_overspend'`, [spender])).rows[0];
      expect(a.title.endsWith(' budget at risk')).toBe(true);
      expect(a.body).toContain("At this pace you'll exceed your");
      expect(a.body).toContain('by about ₹1,667');
      expect(a.body).toContain('around 26 Nov');
      expect(await countAlerts(spender, 'budget_exceeded')).toBe(0);
    });

    it('fires once per band even when runs are concurrent', async () => {
      const deps = recordingDeps();
      const runs = await Promise.all([1, 2, 3, 4, 5].map(() => runJob({ now: NOW, deps, userIds: [racer] })));
      expect(runs.reduce((n, r) => n + r.budgetAlerts, 0)).toBe(1);
      expect(runs.reduce((n, r) => n + r.billReminders, 0)).toBe(1);
      expect(runs.reduce((n, r) => n + r.errors, 0)).toBe(0);
      expect(await countAlerts(racer, 'budget_projected_overspend')).toBe(1);
      expect(await countAlerts(racer, 'bill_due_soon')).toBe(1);
      expect(await countLedger(racer)).toBe(2);
      expect(deps.emails).toHaveLength(0); // racer has no email channel on
    });

    it('rejects a duplicate ledger key at the database level', async () => {
      let code: string | undefined;
      try {
        await pool.query(`INSERT INTO spend_alert_log (user_id, kind, subject_key, period_key) VALUES ($1,'budget_projected','FOOD','2026-11')`, [spender]);
      } catch (e) { code = (e as { code?: string }).code; }
      expect(code).toBe('23505');
    });

    it('fires the second band when spending crosses 100%, once', async () => {
      await addTx(spender, '2026-11-17', 3500, 'FOOD', 'Dinner Party');
      const deps = recordingDeps();
      const r = await runJob({ now: NOW, deps, userIds: [spender] });
      expect(r.budgetAlerts).toBe(1);
      expect(await countAlerts(spender, 'budget_exceeded')).toBe(1);
      expect(await countAlerts(spender, 'budget_projected_overspend')).toBe(1); // not re-sent for the same month
      const again = await runJob({ now: NOW, deps, userIds: [spender] });
      expect(again.budgetAlerts).toBe(0);
      expect(await countAlerts(spender, 'budget_exceeded')).toBe(1);
    });

    it('sends one bill reminder per due date, not one per day', async () => {
      // spender's first run (above) already reminded for the 21 Nov due date
      expect(await countAlerts(spender, 'bill_due_soon')).toBe(1);
      const next = await runJob({ now: NEXT_DAY, deps: recordingDeps(), userIds: [spender] });
      expect(next.billReminders).toBe(0);
      expect(await countAlerts(spender, 'bill_due_soon')).toBe(1);
      const a = (await pool.query(`SELECT title, body, metadata FROM user_alerts WHERE user_id=$1 AND alert_type='bill_due_soon'`, [spender])).rows[0];
      expect(a.body).toBe('Netflix ₹649 is likely due on 21 Nov.');
      expect(a.title).toBe('Bill due soon: Netflix');
      expect(a.metadata.dueDate).toBe('2026-11-21');
    });

    it('with spend-alert preferences off: no SMS/email/push, but the in-app item is still there', async () => {
      const deps = recordingDeps();
      const r = await runJob({ now: NOW, deps, userIds: [quiet] });
      expect(r.budgetAlerts).toBe(1);
      expect(r.billReminders).toBe(1);
      expect(deps.sms).toHaveLength(0);
      expect(deps.emails).toHaveLength(0);
      expect(deps.pushes).toHaveLength(0);
      expect(await countAlerts(quiet, 'budget_projected_overspend')).toBe(1);
      expect(await countAlerts(quiet, 'bill_due_soon')).toBe(1);

      const feed = await buildFeed(pool, quiet, { now: NOW });
      const titles = feed.items.map((i) => i.title);
      expect(titles.some((t) => t.endsWith('budget at risk'))).toBe(true);
      expect(titles.some((t) => t.startsWith('Bill due soon'))).toBe(true);
    });

    it('with preferences on, sends email, push and SMS (SMS only after its own opt-in)', async () => {
      const deps = recordingDeps();
      await runJob({ now: NOW, deps, userIds: [loud] });
      expect(deps.emails).toHaveLength(2);
      expect(deps.pushes).toHaveLength(2);
      expect(deps.sms).toHaveLength(2);
      expect(deps.sms[0]).toContain('Reply STOP');
      const flagged = (await pool.query('SELECT COUNT(*) FROM user_alerts WHERE user_id=$1 AND sms_sent AND email_sent AND push_sent', [loud])).rows[0].count;
      expect(Number(flagged)).toBe(2);

      const optOut = recordingDeps();
      await runJob({ now: NOW, deps: optOut, userIds: [smsOptOut] });
      expect(optOut.emails).toHaveLength(2);
      expect(optOut.sms).toHaveLength(0); // spend_alert_sms defaults to false
    });

    it('shows live bell items for bills due soon and the projected overspend', async () => {
      const feed = await buildFeed(pool, racer, { now: NOW });
      const bills = feed.items.find((i) => i.source === 'bills');
      expect(bills).toBeDefined();
      expect(bills!.body).toBe('Netflix ₹649 is likely due on 21 Nov.');
      expect(bills!.actionUrl).toBe('/dashboard?tab=analytics&view=subscriptions');
      expect(bills!.kind).toBe('action');
      // the stored reminder for the same bill is superseded by the live item, not shown twice
      expect(feed.items.filter((i) => i.title.startsWith('Bill due soon') && i.source === 'alerts')).toHaveLength(0);
    });

    it('skips users without Spend Analyser access', async () => {
      const r = await runJob({ now: NOW, deps: recordingDeps(), userIds: [freeUser] });
      expect(r.usersSkipped).toBe(1);
      expect(r.usersChecked).toBe(0);
      expect(await countLedger(freeUser)).toBe(0);
      expect(await countAlerts(freeUser, 'budget_projected_overspend')).toBe(0);
      expect(await countAlerts(freeUser, 'bill_due_soon')).toBe(0);
      const feed = await buildFeed(pool, freeUser, { now: NOW });
      expect(feed.items.some((i) => i.source === 'bills')).toBe(false);
    });
  });
}
