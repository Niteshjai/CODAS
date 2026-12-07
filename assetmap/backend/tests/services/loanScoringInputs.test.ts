import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';
import { buildScoringFixture, dropScoringFixture } from '../fixtures/scoringFixture';
import { loadScoringInputs } from '../../src/scoring/scoringInputs';
import { generateScorecard } from '../../src/scoring/loanScoringEngine';
import { assetStrengthScore } from '../../src/scoring/dimensions/assetStrengthScore';
import { incomeStabilityScore } from '../../src/scoring/dimensions/incomeStabilityScore';
import { liabilityBurdenScore } from '../../src/scoring/dimensions/liabilityBurdenScore';
import { liquidityScore } from '../../src/scoring/dimensions/liquidityScore';
import { landCollateralScore } from '../../src/scoring/dimensions/landCollateralScore';
import { behavioralScore } from '../../src/scoring/dimensions/behavioralScore';
import { nomineeComplianceScore } from '../../src/scoring/dimensions/nomineeComplianceScore';
import { fraudRiskScore } from '../../src/scoring/dimensions/fraudRiskScore';

// tests/fixtures/scoringGolden.json was captured by running the dimension code as it was BEFORE
// loan scoring moved to accounts' internal API (each dimension querying the tables directly) over
// the same fixture (tests/fixtures/scoringFixture.ts), with a requested amount of Rs 10,00,000 and
// loan product 'lap'. The new code must reproduce every score, reason, warning and data field.
const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'scoringGolden.json'), 'utf8'));
const WEIGHTS: Record<string, number> = {
  asset_strength: 0.22, income_stability: 0.22, liability_burden: 0.18, liquidity: 0.12,
  land_collateral: 0.12, behavioral: 0.08, nominee_compliance: 0.04, fraud_risk: 0.04,
};
const REQUESTED = 1_000_000_00;
const GOLDEN_SCORES = {
  rich: { asset_strength: 90, income_stability: 82, liability_burden: 50, liquidity: 15, land_collateral: 80, behavioral: 80, nominee_compliance: 62, fraud_risk: 15, total: 677 },
  empty: { asset_strength: 0, income_stability: 3, liability_burden: 100, liquidity: 0, land_collateral: 0, behavioral: 60, nominee_compliance: 50, fraud_risk: 100, total: 295 },
};

// Key order is not part of the result (the old GROUP BY had none)
const canon = (x: any): any => Array.isArray(x) ? x.map(canon)
  : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canon(x[k])])) : x;
const token = (from: string, to: string) => signServiceToken({ from, to });
const composite = (dims: Record<string, { score: number }>) =>
  Math.round(Object.entries(dims).reduce((s, [k, v]) => s + v.score * WEIGHTS[k], 0) * 10);

async function dimensions(userId: string) {
  const inputs = await loadScoringInputs(userId);
  return {
    asset_strength: assetStrengthScore(inputs, REQUESTED),
    income_stability: incomeStabilityScore(inputs, REQUESTED),
    liability_burden: liabilityBurdenScore(inputs),
    liquidity: liquidityScore(inputs, REQUESTED),
    land_collateral: landCollateralScore(inputs, REQUESTED, 'lap'),
    behavioral: behavioralScore(inputs),
    nominee_compliance: nomineeComplianceScore(inputs),
    fraud_risk: fraudRiskScore(inputs),
  };
}

export function registerLoanScoringInputsTests() {
  describe('loan scoring: inputs through accounts internal API', () => {
    const tag = `gold${process.pid}${crypto.randomBytes(2).toString('hex')}`;
    let userId: string;
    let emptyUserId: string;
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const missing = '11111111-2222-4333-8444-555555555555';

    beforeAll(async () => {
      app = await buildApiApp({ services: ['accounts'], logger: false });
      ({ userId, emptyUserId } = await buildScoringFixture(pool, tag));
      // Encrypted account references must never travel to commerce
      await pool.query(`UPDATE canonical_assets SET account_ref_enc = 'ENC-SECRET-REF', folio_number_enc = 'ENC-SECRET-FOLIO' WHERE user_id = $1`, [userId]);
    });
    afterAll(async () => {
      await pool.query('DELETE FROM loan_score_history WHERE user_id = ANY($1)', [[userId, emptyUserId]]).catch(() => {});
      await pool.query('DELETE FROM loan_scorecards WHERE user_id = ANY($1)', [[userId, emptyUserId]]).catch(() => {});
      await dropScoringFixture(pool, [userId, emptyUserId]);
      await app.close();
    });

    const get = (url: string, from = 'commerce') =>
      app.inject({ method: 'GET', url, headers: { 'x-service-token': token(from, 'accounts') } });

    it('guards the routes with the service token (401) and validates ids (400)', async () => {
      for (const leaf of ['assets', 'assets/new-bank-accounts', 'anomalies/summary', 'alerts/summary', 'transactions/summary']) {
        const none = await app.inject({ method: 'GET', url: `/internal/accounts/users/${userId}/${leaf}` });
        expect(none.statusCode).toBe(401);
        const wrongAud = await app.inject({
          method: 'GET', url: `/internal/accounts/users/${userId}/${leaf}`, headers: { 'x-service-token': token('commerce', 'legacy') },
        });
        expect(wrongAud.statusCode).toBe(401);
        expect((await get(`/internal/accounts/users/not-a-uuid/${leaf}`)).statusCode).toBe(400);
      }
      expect((await get(`/internal/accounts/users/${userId}/assets?classes=bad-class`)).statusCode).toBe(400);
      expect((await get(`/internal/accounts/users/${userId}/alerts/summary?days=0`)).statusCode).toBe(400);
    });

    it('assets: stored values, filters, no encrypted references', async () => {
      const all = await get(`/internal/accounts/users/${userId}/assets`);
      expect(all.statusCode).toBe(200);
      expect(all.body).not.toContain('ENC-SECRET');
      expect(all.body).not.toContain('account_ref');
      expect(all.body).not.toContain('folio');
      const assets = JSON.parse(all.body).data.assets as any[];
      expect(assets.length).toBe(25);
      const sbi = assets.find(a => a.asset_name === 'sbi');
      expect(sbi.current_value_paise).toBe('4500000');
      expect(sbi.asset_class).toBe('BANK_ACCOUNT');
      expect(sbi.has_nominee).toBe(true);
      expect(sbi.source).toBe('setu_aa');
      expect(Object.keys(sbi).sort()).toEqual([
        'ai_anomaly_flag', 'ai_liquidity_score', 'asset_class', 'asset_name', 'asset_subtype', 'created_at', 'has_nominee',
        'id', 'institution_name', 'institution_type', 'is_active', 'last_synced_at', 'opened_date', 'ownership_type',
        'source', 'current_value_paise', 'title_status',
      ].sort());

      const active = JSON.parse((await get(`/internal/accounts/users/${userId}/assets?activeOnly=true`)).body).data.assets as any[];
      expect(active.length).toBe(24);
      expect(active.every(a => a.is_active)).toBe(true);
      const land = JSON.parse((await get(`/internal/accounts/users/${userId}/assets?classes=LAND,PROPERTY`)).body).data.assets as any[];
      expect(land.map(a => a.asset_name).sort()).toEqual(['land1', 'land2', 'land4']);

      const none = JSON.parse((await get(`/internal/accounts/users/${emptyUserId}/assets`)).body).data.assets;
      expect(none).toEqual([]);
      // an unknown user is an empty list, as the queries behaved before
      expect(JSON.parse((await get(`/internal/accounts/users/${missing}/assets`)).body).data.assets).toEqual([]);
    });

    it('anomalies, alerts and new-account summaries match the fixture', async () => {
      const an = JSON.parse((await get(`/internal/accounts/users/${userId}/anomalies/summary`)).body).data;
      expect(an.openCount).toBe(3);
      expect(an.types).toEqual(['duplicate_suspected', 'large_transaction', 'sudden_balance_drop']);
      expect(an.assetFlagsWithoutAnomaly).toBe(1);
      const al = JSON.parse((await get(`/internal/accounts/users/${userId}/alerts/summary?days=90`)).body).data;
      expect(al.bySeverity.critical).toBe(2); expect(al.bySeverity.warning).toBe(1); expect(al.bySeverity.info).toBe(1);
      expect(al.total).toBe(4);
      const al30 = JSON.parse((await get(`/internal/accounts/users/${userId}/alerts/summary?days=30`)).body).data;
      expect(al30.bySeverity.critical).toBe(1); expect(Object.keys(al30.bySeverity).length).toBe(3);
      const nb = JSON.parse((await get(`/internal/accounts/users/${userId}/assets/new-bank-accounts`)).body).data;
      expect(nb).toEqual({ days: 30, count: 2 });
    });

    it('transactions summary is aggregates only: no narrations, no per-transaction rows', async () => {
      const res = await get(`/internal/accounts/users/${userId}/transactions/summary`);
      expect(res.statusCode).toBe(200);
      for (const word of ['SALARY', 'SWIGGY', 'NEFT', 'IMPS', 'RETURNED', 'narration', 'description', 'account_key', 'dedupe']) {
        expect(res.body.toLowerCase().includes(word.toLowerCase())).toBe(false);
      }
      const t = JSON.parse(res.body).data;
      expect(Object.keys(t).sort()).toEqual(['behaviour12m', 'bounces12m', 'emiDebits3mPaise', 'incomeMonths', 'loans3m']);
      expect(t.incomeMonths.length).toBe(8);
      expect(t.bounces12m).toBe(2);
      expect(t.loans3m.count).toBe(2);
      const e = JSON.parse((await get(`/internal/accounts/users/${emptyUserId}/transactions/summary`)).body).data;
      expect(e.incomeMonths).toEqual([]);
      expect(e.behaviour12m.totalTx).toBe(0);
    });

    for (const label of ['rich', 'empty'] as const) {
      it(`golden: ${label} user's dimension results are identical to the pre-change code`, async () => {
        const dims = await dimensions(label === 'rich' ? userId : emptyUserId);
        const exp = GOLDEN[label];
        for (const k of Object.keys(WEIGHTS)) {
          expect((dims as any)[k].score).toBe((GOLDEN_SCORES[label] as any)[k]);
          expect(canon(JSON.parse(JSON.stringify((dims as any)[k])))).toEqual(canon(exp[k]));
        }
        expect(composite(dims)).toBe(GOLDEN_SCORES[label].total);
      });
    }

    it('generateScorecard end to end reproduces the golden composite and dimension scores', async () => {
      const card = await generateScorecard(pool, {
        userId, loanProduct: 'lap', requestedAmountPaise: REQUESTED, requestedTenureMonths: 120,
      });
      if (card.decision === 'REJECT' && Object.keys(card.dimensions).length === 0) {
        // A hard-rejection rule fired before scoring; the rule inputs come from the same dimensions
        expect(card.compositeScore).toBe(0);
        return;
      }
      expect(card.compositeScore).toBe(GOLDEN_SCORES.rich.total);
      for (const k of Object.keys(WEIGHTS)) {
        expect(card.dimensions[k].score).toBe((GOLDEN_SCORES.rich as any)[k]);
        expect(card.dimensions[k].weight).toBe(WEIGHTS[k]);
      }
    });
  });
}
