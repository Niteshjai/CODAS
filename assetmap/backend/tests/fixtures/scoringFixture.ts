// Fixture for the loan-scoring golden test: a user with canonical assets, anomalies, alerts and AA
// transactions that exercise every branch the scoring dimensions read. Times are relative to NOW so
// the fixture stays valid; every bucket is far from a window edge.
import crypto from 'crypto';
import type { Pool } from 'pg';

export async function buildScoringFixture(pool: Pool, tag: string): Promise<{ userId: string; emptyUserId: string }> {
  const mkUser = async (name: string) => (await pool.query(
    `INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id`,
    [crypto.randomBytes(16).toString('hex'), name])).rows[0].id as string;
  const userId = await mkUser('Golden One');
  const emptyUserId = await mkUser('Golden Empty');

  const asset = async (key: string, cls: string, value: number | null, o: Record<string, any> = {}) => {
    const r = await pool.query(`
      INSERT INTO canonical_assets (user_id, asset_class, institution_name, current_value_paise, has_nominee,
        asset_subtype, asset_name, institution_type, title_status, ownership_type, ai_anomaly_flag,
        ai_liquidity_score, is_active, opened_date, created_at, primary_source, source, dedup_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
              NOW() - make_interval(days => $15::int),'setu_aa','setu_aa',$16) RETURNING id`,
      [userId, cls, o.inst ?? `Inst ${key}`, value, o.nominee ?? null, o.subtype ?? null, o.name ?? key,
        o.instType ?? null, o.title ?? null, o.ownership ?? null, o.flag ?? null, o.liq ?? null,
        o.active ?? true, o.opened ?? null, o.ageDays ?? 400, `${tag}-${key}`]);
    return r.rows[0].id as string;
  };

  const ids: Record<string, string> = {};
  const a = async (key: string, cls: string, value: number | null, o: Record<string, any> = {}) => {
    ids[key] = await asset(key, cls, value, o);
  };
  const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);

  await a('sbi', 'BANK_ACCOUNT', 45_000_00, { nominee: true, liq: 95, ageDays: 900 });
  await a('hdfc', 'BANK_ACCOUNT', 12_500_00, { nominee: false, liq: 50 });
  await a('new1', 'BANK_ACCOUNT', 3_000_00, { nominee: null, ageDays: 5 });
  await a('new2', 'BANK_ACCOUNT', 2_000_00, { nominee: true, ageDays: 400, opened: tenDaysAgo });
  await a('old3', 'BANK_ACCOUNT', 1_000_00, { nominee: true, ageDays: 3, opened: '2015-04-01' });
  await a('fd', 'FIXED_DEPOSIT', 800_000_00, { nominee: true, liq: 80 });
  await a('mf', 'MUTUAL_FUND', 350_000_00, { nominee: true, liq: 62 });
  await a('mf2', 'MUTUAL_FUND', 50_000_00, { nominee: null, liq: 62 });
  await a('eq', 'EQUITY', 120_000_00, { nominee: true });
  await a('nps', 'NPS', 90_000_00, { nominee: false });
  await a('gold', 'GOLD', 60_000_00);
  await a('ins', 'INSURANCE_LIFE', 5_000_000_00, { nominee: true });
  await a('inshealth', 'INSURANCE_HEALTH', 500_000_00, { nominee: null });
  await a('unclaimed', 'UNCLAIMED', 10_000_00);
  await a('flagged', 'EQUITY', 70_000_00, { flag: true, nominee: true });
  await a('inactive', 'MUTUAL_FUND', 999_000_00, { active: false, nominee: true });
  await a('land1', 'LAND', 2_500_000_00, { title: ' Clear ', ownership: 'Sole', subtype: 'agricultural' });
  await a('land2', 'PROPERTY', 1_800_000_00, { title: 'clear', ownership: 'joint' });
  await a('land3', 'REAL_ESTATE', 900_000_00, { title: 'Disputed', ownership: 'sole', flag: true });
  await a('land4', 'LAND', null, { title: 'dispute' });
  await a('card1', 'OTHER', 0, { instType: 'credit_card' });
  await a('card2', 'OTHER', 0, { instType: 'CreditCard' });
  await a('card3', 'OTHER', 0, { subtype: 'HDFC Credit  Card' });
  await a('card4', 'OTHER', 0, { subtype: 'my CREDIT visa card' });
  await a('veh', 'VEHICLE', 600_000_00);

  // Anomalies: a fingerprinted open one, two legacy repeats that collapse, one resolved, one stale,
  // one on a deactivated asset, one on a flagged asset; 'land3' carries an AI flag with no anomaly row.
  const an = (type: string, o: Record<string, any> = {}) => pool.query(`
    INSERT INTO asset_anomalies (user_id, canonical_id, anomaly_type, severity, description, fingerprint, is_resolved, last_seen_at)
    VALUES ($1,$2,$3,'warning',$4,$5,$6, NOW() - make_interval(days => $7::int))`,
    [userId, o.canon ?? null, type, o.desc ?? 'x', o.fp ?? null, o.resolved ?? false, o.age ?? 1]);
  await an('sudden_balance_drop', { canon: ids.hdfc, fp: `fp-${tag}` });
  await an('duplicate_suspected', { desc: 'Two SBI accounts look alike.' });
  await an('duplicate_suspected', { desc: 'Two SBI accounts look alike.' });
  await an('value_spike', { resolved: true, fp: `fp2-${tag}` });
  await an('large_transaction', { age: 45, fp: `fp3-${tag}` });
  await an('value_spike', { canon: ids.inactive, fp: `fp4-${tag}` });
  await an('large_transaction', { canon: ids.flagged, fp: `fp5-${tag}` });

  const alert = (sev: string, ageDays: number) => pool.query(`
    INSERT INTO user_alerts (user_id, alert_type, severity, title, body, created_at)
    VALUES ($1,'large_transaction',$2,'t','b', NOW() - make_interval(days => $3::int))`, [userId, sev, ageDays]);
  await alert('critical', 10); await alert('critical', 60); await alert('critical', 120);
  await alert('warning', 5); await alert('info', 5);

  const acct = crypto.randomUUID();
  const tx = (monthsAgo: number, days: number, narr: string, type: string, amount: number, k: string) => pool.query(`
    INSERT INTO transactions (account_id, user_id, date, narration, type, amount, account_key, dedupe_key)
    VALUES ($1,$2,NOW() - make_interval(months => $3::int, days => $4::int),$5,$6,$7,$8,$9)`,
    [acct, userId, monthsAgo, days, narr, type, amount, `ak-${tag}`, `${tag}-${k}`]);
  for (let m = 0; m < 8; m++) {
    await tx(m, 2, `NEFT SALARY ACME ${m}`, 'CREDIT', 85000 + m * 1250.5, `sal${m}`);
    if (m % 3 === 0) await tx(m, 3, 'IMPS INCOME FREELANCE', 'CR', 4000, `inc${m}`);
    await tx(m, 6, `UPI SWIGGY ${m}`, 'DEBIT', 1500.25 + m, `sp${m}`);
    if (m < 3) {
      await tx(m, 5, `ACH EMI HOME LOAN 98765${m}`, 'DEBIT', 21500.5, `emi${m}`);
      await tx(m, 7, `ECS CAR LOAN REPAY ${m}${m}`, 'DR', 9800, `car${m}`);
    }
    if (m < 7) await tx(m, 8, `SIP MUTUAL FUND ${m}`, 'DEBIT', 5000, `sip${m}`);
  }
  await tx(1, 12, 'ECS RETURNED INSUFFICIENT FUNDS', 'DR', 350, 'nsf1');
  await tx(4, 12, 'CHEQUE BOUNCE CHARGES', 'DEBIT', 295, 'nsf2');
  await tx(14, 0, 'NEFT SALARY OLD', 'CREDIT', 99999, 'old');
  return { userId, emptyUserId };
}

export async function dropScoringFixture(pool: Pool, ids: string[]): Promise<void> {
  await pool.query('DELETE FROM transactions WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM user_alerts WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM asset_anomalies WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM canonical_assets WHERE user_id = ANY($1)', [ids]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
}
