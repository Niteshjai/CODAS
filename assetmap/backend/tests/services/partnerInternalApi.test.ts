import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';

// Internal routes the B2B gateway's legacy /b2b/v1 transforms read instead of the tables (phase M8):
// /internal/accounts/users/:id/partner/*, /internal/commerce/users/:id/loan-scorecards/:id and
// /internal/identity/users/:id/identifier-presence + /users/exists. Every one is for the `gateway`
// caller only. The route output must equal what the gateway's original SQL returned (the queries
// below are copies of the old ones), so the partner JSON does not change.

const DATE_COLS = new Set(['maturity_date', 'opened_date', 'last_transaction_date', 'policy_end_date', 'month']);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const wire = (rows: any[]) => JSON.parse(JSON.stringify(rows.map(r => Object.fromEntries(
  Object.entries(r).map(([k, v]) => [k, v instanceof Date && DATE_COLS.has(k) ? ymd(v) : v])))));
const norm = (rows: any[]) => rows.map(r => JSON.stringify(r)).sort();
const tok = (from: string, to: string) => signServiceToken({ from, to });

const OLD_SQL = {
  estate: `SELECT asset_class, institution_name, asset_name, asset_subtype, current_value_paise, has_nominee, title_status, ownership_type,
      opened_date, maturity_date, last_transaction_date, is_active, is_dormant, document_available, ai_anomaly_flag, ai_anomaly_reason,
      ai_risk_level, ai_summary, last_synced_at
    FROM accounts.canonical_assets WHERE user_id = $1 AND is_active = true ORDER BY current_value_paise DESC`,
  portfolio: `SELECT id, asset_class, institution_name, asset_name, asset_subtype, current_value_paise, invested_value_paise, gain_loss_paise,
      gain_loss_pct, quantity, unit, maturity_date, has_nominee, ai_risk_level, ai_liquidity_score, ai_summary, ai_anomaly_flag,
      title_status, ownership_type, document_available
    FROM accounts.canonical_assets WHERE user_id = $1 AND is_active = true ORDER BY current_value_paise DESC`,
  insurance: `SELECT asset_class, current_value_paise, institution_name FROM accounts.canonical_assets WHERE user_id = $1 AND is_active = true`,
  payroll: `SELECT asset_class, current_value_paise FROM accounts.canonical_assets WHERE user_id = $1 AND is_active = true`,
  networth: `SELECT month, total_paise FROM accounts.networth_monthly WHERE user_id = $1 ORDER BY month DESC LIMIT 24`,
  gap: `SELECT * FROM accounts.insurance_gap_analysis WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
  policies: `SELECT policy_type, insurer_name, sum_assured_paise, policy_status, policy_end_date, (nominee_name_enc IS NOT NULL) AS has_nominee
    FROM accounts.insurance_policies WHERE user_id = $1 AND is_active = true`,
  salary: `SELECT COUNT(*) AS months, AVG(monthly_total) AS avg_salary, MAX(last_credit) AS last_credit FROM (
      SELECT DATE_TRUNC('month', t.date) AS month_date, MAX(t.date) AS last_credit, SUM(ROUND(ABS(t.amount) * 100))::BIGINT AS monthly_total
      FROM accounts.transactions t WHERE t.user_id = $1 AND UPPER(t.type) IN ('CREDIT', 'CR')
      AND COALESCE(t.narration, '') ILIKE ANY(ARRAY['%salary%','%sal%','%payroll%','%neft%'])
      AND t.date >= NOW() - INTERVAL '12 months' GROUP BY DATE_TRUNC('month', t.date)) monthly`,
};

export function registerPartnerInternalApiTests() {
  describe('internal API for the B2B gateway (partner data, scorecards, identifier presence, user existence)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let uid: string;
    let emptyUid: string;
    let noIdUid: string;
    let scorecardId: string;
    const tag = crypto.randomBytes(4).toString('hex');

    const get = (service: string, url: string, from = 'gateway') =>
      app.inject({ method: 'GET', url: `/internal/${service}/${url}`, headers: { 'x-service-token': tok(from, service) } });
    const data = async (service: string, url: string) => {
      const r = await get(service, url);
      expect(r.statusCode).toBe(200);
      return r.json().data;
    };

    beforeAll(async () => {
      app = await buildApiApp({ services: ['accounts', 'identity', 'commerce'], logger: false });
      const mk = async (aadhaar: string | null, pan: string | null) => (await pool.query(
        `INSERT INTO users (aadhaar_hash, pan_encrypted, name_encrypted) VALUES ($1,$2,'enc-name') RETURNING id`, [aadhaar, pan])).rows[0].id as string;
      uid = await mk(`pi-${tag}`, 'enc-pan');
      emptyUid = await mk(`pi-${tag}-e`, null);
      noIdUid = await mk(null, null);

      const asset = (cls: string, inst: string, value: number | null, o: Record<string, any> = {}) => pool.query(
        `INSERT INTO canonical_assets (user_id, asset_class, institution_name, current_value_paise, has_nominee, asset_name, asset_subtype,
           invested_value_paise, gain_loss_pct, quantity, unit, maturity_date, opened_date, ai_risk_level, ai_liquidity_score, ai_summary, ai_anomaly_flag,
           title_status, ownership_type, document_available, is_dormant, is_active, dedup_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
        [uid, cls, inst, value, o.nominee ?? null, o.name ?? null, o.subtype ?? null, o.inv ?? null, o.glp ?? null, o.qty ?? null, o.unit ?? null,
          o.mat ?? null, o.opened ?? null, o.risk ?? null, o.liq ?? null, o.summary ?? null, o.flag ?? null, o.title ?? null, o.own ?? null,
          o.doc ?? null, o.dormant ?? null, o.active ?? true, `pi-${tag}-${cls}-${inst}`]);
      await asset('BANK_ACCOUNT', 'State Bank', 4500000, { nominee: true, liq: 95, risk: 'low', mat: '2030-01-15' });
      await asset('MUTUAL_FUND', 'Axis AMC', 35000000, { nominee: true, inv: 30000000, glp: '16.67', qty: '1234.5678', unit: 'units', risk: 'high', opened: '2020-02-29' });
      await asset('LAND', 'Pune, Maharashtra', 250000000, { title: 'clear', own: 'sole', doc: true });
      await asset('EQUITY', 'Inactive Co', 99999999, { active: false });

      for (let i = 0; i < 26; i++) {
        const d = new Date(Date.UTC(2024, 10 + i, 1)).toISOString().slice(0, 10);
        await pool.query('INSERT INTO networth_monthly (user_id, month, total_paise) VALUES ($1,$2,$3)', [uid, d, (1000000 + i * 12345) * 100]);
      }
      for (const [created, sev, term] of [['2026-06-01T00:00:00Z', 'low', true], ['2026-11-01T00:00:00Z', 'high', false]] as const) {
        await pool.query(`INSERT INTO insurance_gap_analysis (user_id, annual_income_paise, total_life_cover_paise, has_term_plan, gap_severity, gap_score, created_at)
          VALUES ($1, 120000000, 500000000, $2, $3, 50, $4)`, [uid, term, sev, created]);
      }
      const pol = (type: string, nominee: string | null, active = true, end: string | null = '2040-06-15') => pool.query(
        `INSERT INTO insurance_policies (user_id, policy_type, insurer_name, sum_assured_paise, policy_status, policy_end_date, nominee_name_enc, is_active)
         VALUES ($1,$2,'LIC',50000000,'ACTIVE',$3,$4,$5)`, [uid, type, end, nominee, active]);
      await pol('LIFE', 'enc-nominee');
      await pol('HEALTH', null, true, null);
      await pol('VEHICLE', null, false);

      const acct = crypto.randomUUID();
      let k = 0;
      const tx = (monthsAgo: number, narr: string, type: string, amount: number) => pool.query(
        `INSERT INTO transactions (account_id, user_id, date, narration, type, amount, account_key, dedupe_key)
         VALUES ($1,$2,NOW() - make_interval(months => $3::int, days => 3),$4,$5,$6,$7,$8)`, [acct, uid, monthsAgo, narr, type, amount, `ak-${tag}`, `pi-${tag}-${k++}`]);
      for (let m = 0; m < 5; m++) { await tx(m, `NEFT SALARY ${m}`, 'CREDIT', 85000 + m * 1250.5); await tx(m, 'UPI SWIGGY', 'DEBIT', 1500.25); }
      await tx(1, 'IMPS PAYROLL BONUS', 'CR', 20000.75);
      await tx(15, 'NEFT SALARY OLD', 'CREDIT', 99999);

      scorecardId = (await pool.query(
        `INSERT INTO loan_scorecards (user_id, loan_product, requested_amount_paise, requested_tenure_months, composite_score, decision, decision_reasons,
           recommended_rate_min_pct, score_asset_strength, weight_asset_strength, net_worth_paise, ai_strengths, score_model_version)
         VALUES ($1,'lap',100000000,120,677,'APPROVE','{"a","b"}',9.25,90,0.22,800000000,'{"x"}','v2.1') RETURNING id`, [uid])).rows[0].id;
    });

    afterAll(async () => {
      const ids = [uid, emptyUid, noIdUid];
      for (const t of ['loan_scorecards', 'transactions', 'insurance_policies', 'insurance_gap_analysis', 'networth_monthly', 'canonical_assets']) {
        await pool.query(`DELETE FROM ${t} WHERE user_id = ANY($1)`, [ids]);
      }
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
      await app.close();
    });

    it('asset views return the rows the gateway used to query itself (same columns, filter and order)', async () => {
      for (const view of ['estate', 'portfolio'] as const) {
        const direct = wire((await pool.query(OLD_SQL[view], [uid])).rows);
        expect(direct.length).toBe(3); // the inactive asset is filtered out
        expect((await data('accounts', `users/${uid}/partner/assets?view=${view}`)).rows).toEqual(direct);
      }
      // unordered views: same rows, any order
      for (const view of ['insurance', 'payroll'] as const) {
        const direct = wire((await pool.query(OLD_SQL[view], [uid])).rows);
        expect(norm((await data('accounts', `users/${uid}/partner/assets?view=${view}`)).rows)).toEqual(norm(direct));
      }
      const est = (await data('accounts', `users/${uid}/partner/assets?view=estate`)).rows;
      expect(Object.keys(est[0]).sort()).toEqual([
        'ai_anomaly_flag', 'ai_anomaly_reason', 'ai_risk_level', 'ai_summary', 'asset_class', 'asset_name', 'asset_subtype', 'current_value_paise',
        'document_available', 'has_nominee', 'institution_name', 'is_active', 'is_dormant', 'last_synced_at', 'last_transaction_date',
        'maturity_date', 'opened_date', 'ownership_type', 'title_status']);
      // DATE columns are plain 'YYYY-MM-DD' text, bigint stays a string
      const port = (await data('accounts', `users/${uid}/partner/assets?view=portfolio`)).rows;
      expect(port.find((r: any) => r.asset_class === 'BANK_ACCOUNT').maturity_date).toBe('2030-01-15');
      expect(typeof port[0].current_value_paise).toBe('string');
      // no encrypted columns are served
      expect(JSON.stringify(est)).not.toContain('account_ref_enc');
    });

    it('networth history, insurance gap, policies and the salary aggregate match the old queries', async () => {
      const nw = (await data('accounts', `users/${uid}/partner/networth-history`)).rows;
      expect(nw.length).toBe(24);
      expect(nw).toEqual(wire((await pool.query(OLD_SQL.networth, [uid])).rows));

      const gap = (await data('accounts', `users/${uid}/partner/insurance-gap`)).row;
      expect(gap).toEqual(wire((await pool.query(OLD_SQL.gap, [uid])).rows)[0]);
      expect(gap.gap_severity).toBe('high'); // the latest of the two
      expect((await data('accounts', `users/${emptyUid}/partner/insurance-gap`)).row).toBe(null);

      const pol = (await data('accounts', `users/${uid}/partner/insurance-policies`)).rows;
      expect(norm(pol)).toEqual(norm(wire((await pool.query(OLD_SQL.policies, [uid])).rows)));
      expect(pol.length).toBe(2); // the inactive vehicle policy is excluded
      expect(pol.find((p: any) => p.policy_type === 'LIFE').has_nominee).toBe(true);
      expect(pol.find((p: any) => p.policy_type === 'HEALTH').has_nominee).toBe(false);
      expect(JSON.stringify(pol)).not.toContain('enc-nominee');

      const sal = (await data('accounts', `users/${uid}/partner/salary-credits`)).row;
      expect(sal).toEqual(wire((await pool.query(OLD_SQL.salary, [uid])).rows)[0]);
      expect(Number(sal.months)).toBe(5); // the 15-month-old credit is outside the window
      expect((await data('accounts', `users/${emptyUid}/partner/salary-credits`)).row.avg_salary).toBe(null);
    });

    it('only the gateway may call the partner routes; the guard and validation hold', async () => {
      const urls = [`users/${uid}/partner/assets?view=estate`, `users/${uid}/partner/networth-history`, `users/${uid}/partner/insurance-gap`,
        `users/${uid}/partner/insurance-policies`, `users/${uid}/partner/salary-credits`];
      for (const u of urls) {
        for (const from of ['legacy', 'agent-worker', 'identity', 'family']) expect((await get('accounts', u, from)).statusCode).toBe(403);
        expect((await app.inject({ method: 'GET', url: `/internal/accounts/${u}` })).statusCode).toBe(401);
        expect((await app.inject({ method: 'GET', url: `/internal/accounts/${u}`, headers: { 'x-service-token': tok('gateway', 'identity') } })).statusCode).toBe(401);
      }
      expect((await get('accounts', `users/${uid}/partner/assets?view=everything`)).statusCode).toBe(400);
      expect((await get('accounts', `users/${uid}/partner/assets`)).statusCode).toBe(400);
      expect((await get('accounts', 'users/not-a-uuid/partner/networth-history')).statusCode).toBe(400);
    });

    it('commerce serves one loan scorecard as stored, for the gateway only', async () => {
      const row = (await data('commerce', `users/${uid}/loan-scorecards/${scorecardId}`)).row;
      const direct = wire((await pool.query('SELECT * FROM commerce.loan_scorecards WHERE id = $1 AND user_id = $2', [scorecardId, uid])).rows)[0];
      expect(row).toEqual(direct);
      expect(row.composite_score).toBe(677);
      expect(row.decision_reasons).toEqual(['a', 'b']);
      expect(row.recommended_rate_min_pct).toBe('9.25');
      // someone else's user id or an unknown scorecard: null, not another user's row
      expect((await data('commerce', `users/${emptyUid}/loan-scorecards/${scorecardId}`)).row).toBe(null);
      expect((await data('commerce', `users/${uid}/loan-scorecards/${crypto.randomUUID()}`)).row).toBe(null);
      expect((await get('commerce', `users/${uid}/loan-scorecards/${scorecardId}`, 'legacy')).statusCode).toBe(403);
      expect((await get('commerce', `users/${uid}/loan-scorecards/nope`)).statusCode).toBe(400);
    });

    it('identity: identifier presence is booleans only, and user existence answers ids only', async () => {
      expect(await data('identity', `users/${uid}/identifier-presence`)).toEqual({ hasAadhaar: true, hasPan: true });
      expect(await data('identity', `users/${emptyUid}/identifier-presence`)).toEqual({ hasAadhaar: true, hasPan: false });
      expect(await data('identity', `users/${noIdUid}/identifier-presence`)).toEqual({ hasAadhaar: false, hasPan: false });
      expect(await data('identity', `users/${crypto.randomUUID()}/identifier-presence`)).toEqual({ hasAadhaar: false, hasPan: false });
      for (const from of ['legacy', 'agent-worker', 'accounts']) {
        expect((await get('identity', `users/${uid}/identifier-presence`, from)).statusCode).toBe(403);
      }

      const ghost = crypto.randomUUID();
      const post = (body: unknown, from = 'gateway') => app.inject({
        method: 'POST', url: '/internal/identity/users/exists', payload: body as any, headers: { 'x-service-token': tok(from, 'identity') } });
      const ok = await post({ ids: [uid, ghost, uid, emptyUid] });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().data.existing.sort()).toEqual([uid, emptyUid].sort());
      expect(JSON.stringify(ok.json())).not.toContain('enc-name');
      expect((await post({ ids: [uid] }, 'legacy')).statusCode).toBe(403);
      expect((await post({ ids: [] })).statusCode).toBe(400);
      expect((await post({ ids: ['nope'] })).statusCode).toBe(400);
      expect((await post({ ids: Array.from({ length: 501 }, () => crypto.randomUUID()) })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/internal/identity/users/exists', payload: { ids: [uid] } })).statusCode).toBe(401);
    });
  });
}
