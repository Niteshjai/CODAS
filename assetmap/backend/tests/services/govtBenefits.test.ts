import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { buildApiApp } from '../../src/runtime/httpApp';
import { detectSchemes, matchScheme, coveredUntil, type SchemeTxn } from '../../src/accounts/govtSchemes';
import { getGovtBenefits, last4OfRef, todayInIndia } from '../../src/accounts/govtBenefits';
import { mockSchemeDebits } from '../../src/services/accountAggregator';
import { parseTransactions } from '../../src/services/aaTransactions';

let n = 0;
const tx = (date: string, amount: number, narration: string | null, type = 'DEBIT', accountId: string | null = 'acc-1'): SchemeTxn =>
  ({ id: `t${String(++n).padStart(4, '0')}`, date, amount, narration, type, accountId });

export function registerGovtBenefitsTests() {
  describe('government schemes in bank transactions (pure)', () => {
    it('matches debits that name the scheme', () => {
      expect(matchScheme(tx('2026-05-28', 436, 'PMJJBY RENEWAL PREMIUM'))).toEqual({ scheme: 'PMJJBY', confidence: 'HIGH' });
      expect(matchScheme(tx('2026-05-28', 436, 'To Pradhan Mantri Jeevan Jyoti Bima'))).toEqual({ scheme: 'PMJJBY', confidence: 'HIGH' });
      expect(matchScheme(tx('2026-05-30', 20, 'PMSBY/AUTO RENEW'))).toEqual({ scheme: 'PMSBY', confidence: 'HIGH' });
      expect(matchScheme(tx('2026-02-05', 210, 'ACH DR APY CONTRIBUTION'))).toEqual({ scheme: 'APY', confidence: 'HIGH' });
      expect(matchScheme(tx('2026-02-05', 210, 'ATAL PENSION YOJANA'))).toEqual({ scheme: 'APY', confidence: 'HIGH' });
    });

    it('ignores credits, large amounts, words that only contain APY, and missing narrations', () => {
      expect(matchScheme(tx('2026-05-28', 436, 'PMJJBY CLAIM', 'CREDIT'))).toBeNull();
      expect(matchScheme(tx('2026-05-28', 5_000, 'PMJJBY'))).toBeNull();
      expect(matchScheme(tx('2026-05-30', 500, 'PMSBY'))).toBeNull();
      expect(matchScheme(tx('2026-02-05', 210, 'HAPPY HOURS CAFE'))).toBeNull();
      expect(matchScheme(tx('2026-02-05', 210, null))).toBeNull();
    });

    it('accepts a known premium with a generic insurance narration only around the June renewal', () => {
      expect(matchScheme(tx('2026-05-27', 436, 'JAN SURAKSHA PREMIUM'))).toEqual({ scheme: 'PMJJBY', confidence: 'MEDIUM' });
      expect(matchScheme(tx('2026-06-02', 20, 'INSURANCE PREMIUM'))).toEqual({ scheme: 'PMSBY', confidence: 'MEDIUM' });
      expect(matchScheme(tx('2026-09-10', 436, 'INSURANCE PREMIUM'))).toBeNull();
      expect(matchScheme(tx('2026-05-27', 437, 'INSURANCE PREMIUM'))).toBeNull();
      expect(matchScheme(tx('2026-05-27', 436, 'AMAZON'))).toBeNull();
    });

    it('works out the cover period from the payment date', () => {
      expect(coveredUntil('2026-05-28')).toBe('2027-05-31');
      expect(coveredUntil('2026-08-10')).toBe('2027-05-31');
      expect(coveredUntil('2027-02-01')).toBe('2027-05-31');
    });

    it('reports yearly covers as active or lapsed', () => {
      const txns = [tx('2025-05-28', 436, 'PMJJBY'), tx('2026-05-28', 436, 'PMJJBY'), tx('2025-05-30', 20, 'PMSBY')];
      const [life, accident] = detectSchemes(txns, '2026-12-21');
      expect(life.scheme).toBe('PMJJBY');
      expect(life.status).toBe('ACTIVE');
      expect(life.paymentsSeen).toBe(2);
      expect(life.firstSeenOn).toBe('2025-05-28');
      expect(life.lastPaidOn).toBe('2026-05-28');
      expect(life.lastAmountPaise).toBe(43_600);
      expect(life.coveredUntil).toBe('2027-05-31');
      expect(accident.scheme).toBe('PMSBY');
      expect(accident.status).toBe('LAPSED');
      expect(accident.coveredUntil).toBe('2026-05-31');
    });

    it('works out the pension frequency and flags a late contribution', () => {
      const monthly = ['2026-07-05', '2026-08-05', '2026-09-05', '2026-10-05'].map(d => tx(d, 210, 'APY'));
      const [onTime] = detectSchemes(monthly, '2026-10-20');
      expect(onTime.frequency).toBe('MONTHLY');
      expect(onTime.status).toBe('ACTIVE');
      expect(detectSchemes(monthly, '2026-12-21')[0].status).toBe('OVERDUE');
      const quarterly = ['2026-01-05', '2026-04-05', '2026-07-05'].map(d => tx(d, 630, 'APY'));
      expect(detectSchemes(quarterly, '2026-08-01')[0].frequency).toBe('QUARTERLY');
      const single = detectSchemes([tx('2026-10-05', 210, 'APY')], '2026-12-21')[0];
      expect(single.frequency).toBeNull();
      expect(single.status).toBe('ACTIVE');
    });

    it('marks a scheme HIGH when any payment names it, and skips future-dated rows', () => {
      const [life] = detectSchemes([tx('2025-05-27', 436, 'INSURANCE PREMIUM'), tx('2026-05-28', 436, 'PMJJBY')], '2026-12-21');
      expect(life.confidence).toBe('HIGH');
      expect(detectSchemes([tx('2027-05-28', 436, 'PMJJBY')], '2026-12-21')).toHaveLength(0);
    });

    it('sandbox debits parse as bank transactions and show all three schemes', () => {
      const now = new Date('2026-12-21T06:00:00Z');
      const parsed = parseTransactions({ type: 'SAVINGS', transactions: mockSchemeDebits(now) });
      expect(parsed.length).toBe(8);
      const found = detectSchemes(parsed.map((p, i) => ({
        id: `m${i}`, date: p.date.slice(0, 10), type: p.type, amount: p.amount, narration: p.narration, accountId: null,
      })), '2026-12-21');
      expect(found.map(f => `${f.scheme}:${f.status}`)).toEqual(['PMJJBY:ACTIVE', 'PMSBY:ACTIVE', 'APY:ACTIVE']);
      // Before 28 May the latest renewal is last year's
      const early = mockSchemeDebits(new Date('2026-03-01T06:00:00Z'));
      expect(early.some(d => String(d.transactionTimestamp).startsWith('2025-05-28'))).toBe(true);
    });

    it('shows the last 4 characters of an account reference only', () => {
      expect(last4OfRef(encryptPII('XXXX8877'))).toBe('8877');
      expect(last4OfRef(encryptPII('12-34'))).toBe('1234');
      expect(last4OfRef(encryptPII('X1'))).toBeNull();
      expect(last4OfRef('not-encrypted')).toBeNull();
      expect(last4OfRef(null)).toBeNull();
    });

    it('uses the India date', () => {
      expect(todayInIndia(Date.parse('2026-12-21T19:00:00Z'))).toBe('2026-12-22');
    });
  });

  describe('GET /api/benefits (database)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let userId: string;
    let otherId: string;

    const mkUser = async () => (await pool.query(
      'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id',
      [crypto.randomBytes(16).toString('hex'), encryptPII('Benefits Tester')],
    )).rows[0].id as string;
    const account = async (uid: string, institution: string, ref: string) => (await pool.query(
      `INSERT INTO asset_snapshots_aa (user_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted)
       VALUES ($1, 'DEPOSIT', $2, $3, $4) RETURNING id`,
      [uid, institution, encryptPII(ref), encryptPII('1000.00')],
    )).rows[0].id as string;
    const txn = (uid: string, accountId: string, date: string, type: string, amount: number, narration: string) => pool.query(
      `INSERT INTO transactions (account_id, user_id, date, narration, type, amount) VALUES ($1, $2, $3::date, $4, $5, $6)`,
      [accountId, uid, date, narration, type, amount],
    );

    beforeAll(async () => {
      app = await buildApiApp({ services: ['accounts'], logger: false });
      userId = await mkUser();
      otherId = await mkUser();
      const sbi = await account(userId, 'State Bank of India', 'XXXX8877');
      const hdfc = await account(userId, 'HDFC Bank', 'XXXX1234');
      await txn(userId, sbi, '2025-05-28', 'DEBIT', 436, 'PMJJBY RENEWAL PREMIUM');
      await txn(userId, sbi, '2026-05-28', 'DEBIT', 436, 'PMJJBY RENEWAL PREMIUM');
      await txn(userId, hdfc, '2026-03-01', 'DEBIT', 1200, 'SWIGGY ORDER');
      await txn(userId, hdfc, '2026-03-02', 'CREDIT', 50000, 'SALARY');
      // The other user pays PMSBY and APY; none of it may show for the first user
      const theirs = await account(otherId, 'Canara Bank', 'XXXX4444');
      await txn(otherId, theirs, '2026-05-30', 'DEBIT', 20, 'PMSBY RENEWAL PREMIUM');
      await txn(otherId, theirs, '2026-12-05', 'DEBIT', 210, 'APY CONTRIBUTION');
    });

    afterAll(async () => {
      await app?.close();
      for (const uid of [userId, otherId].filter(Boolean)) {
        await pool.query('DELETE FROM transactions WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM asset_snapshots_aa WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [uid]).catch(() => {});
      }
    });

    it("finds the user's own schemes, with the account as bank + last 4", async () => {
      const b = await getGovtBenefits(pool, userId, '2026-12-21');
      expect(b.asOf).toBe('2026-12-21');
      expect(b.found).toHaveLength(1);
      const [life] = b.found;
      expect(life.scheme).toBe('PMJJBY');
      expect(life.status).toBe('ACTIVE');
      expect(life.paymentsSeen).toBe(2);
      expect(life.coverPaise).toBe(200_000_00);
      expect(life.account).toEqual({ institution: 'State Bank of India', last4: '8877' });
      expect(b.notFound.map(s => s.scheme)).toEqual(['PMSBY', 'APY']);
      expect(b.bankAccountsLinked).toBe(2);
      expect(b.historyFrom).toBe('2025-05-28');
    });

    it("never shows another user's schemes", async () => {
      const theirs = await getGovtBenefits(pool, otherId, '2026-12-21');
      expect(theirs.found.map(f => f.scheme)).toEqual(['PMSBY', 'APY']);
      expect(theirs.bankAccountsLinked).toBe(1);
      const mine = await getGovtBenefits(pool, userId, '2026-12-21');
      expect(mine.found.some(f => f.scheme === 'PMSBY' || f.scheme === 'APY')).toBe(false);
    });

    it('returns no narration, account number or transaction id', async () => {
      const json = JSON.stringify(await getGovtBenefits(pool, userId, '2026-12-21'));
      for (const secret of ['RENEWAL PREMIUM', 'SWIGGY', 'SALARY', 'XXXX8877', 'narration', 'accountId']) {
        expect(json.includes(secret)).toBe(false);
      }
    });

    it('a user with no bank data gets every scheme as not found', async () => {
      const empty = await mkUser();
      try {
        const b = await getGovtBenefits(pool, empty, '2026-12-21');
        expect(b.found).toHaveLength(0);
        expect(b.notFound).toHaveLength(3);
        expect(b.bankAccountsLinked).toBe(0);
        expect(b.historyFrom).toBeNull();
      } finally {
        await pool.query('DELETE FROM users WHERE id = $1', [empty]).catch(() => {});
      }
    });

    it('the route needs a signed-in user', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/benefits' });
      expect(res.statusCode).toBe(401);
    });
  });
}
