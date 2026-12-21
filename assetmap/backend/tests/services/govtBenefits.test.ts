import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { encryptPII } from '../../src/utils/encryption';
import { buildApiApp } from '../../src/runtime/httpApp';
import { detectSchemes, matchScheme, coveredUntil, type SchemeTxn } from '../../src/accounts/govtSchemes';
import { getGovtBenefits, last4OfRef, todayInIndia } from '../../src/accounts/govtBenefits';
import { mockSchemeDebits } from '../../src/services/accountAggregator';
import { parseTransactions } from '../../src/services/aaTransactions';
import { assessApy } from '../../src/accounts/govtSchemes';
import { ageRange, parseDob } from '../../src/identity/age';
import { getUserAge } from '../../src/platform/identityClient';
import { assessKisan, isKisanCredit, totalHectares, type FarmParcel } from '../../src/accounts/pmKisan';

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
  describe('PM-KISAN check (pure)', () => {
    const credit = (date: string, amount: number, narration: string | null, type = 'CREDIT') => tx(date, amount, narration, type);
    const farm = (over: Partial<FarmParcel> = {}): FarmParcel =>
      ({ areaValue: 2.5, areaUnit: 'acres', district: 'Nashik', state: 'Maharashtra', ownership: 'self', ...over });

    it('matches PM-KISAN credits only', () => {
      expect(isKisanCredit(credit('2026-08-02', 2000, 'PM-KISAN INSTALMENT'))).toBe(true);
      expect(isKisanCredit(credit('2026-08-02', 2000, 'NEFT CR PMKISAN DBT'))).toBe(true);
      expect(isKisanCredit(credit('2026-08-02', 2000, 'PM KISAN SAMMAN NIDHI'))).toBe(true);
      expect(isKisanCredit(credit('2026-08-02', 2000, 'KISAN SAMMAN NIDHI'))).toBe(true);
      expect(isKisanCredit(credit('2026-08-02', 2000, 'PM-KISAN', 'DEBIT'))).toBe(false);
      expect(isKisanCredit(credit('2026-08-02', 5000, 'KISAN TRACTORS'))).toBe(false);
      expect(isKisanCredit(credit('2026-08-02', 50_000, 'PM-KISAN'))).toBe(false);
      expect(isKisanCredit(credit('2026-08-02', 2000, null))).toBe(false);
    });

    it('adds up farm area in hectares, or gives up when a unit is unknown', () => {
      expect(totalHectares([farm({ areaValue: 2.5, areaUnit: 'acres' })])).toBe(1.01);
      expect(totalHectares([farm({ areaValue: 1.2, areaUnit: 'hectares' }), farm({ areaValue: 40, areaUnit: 'guntha' })])).toBe(1.6);
      expect(totalHectares([farm({ areaUnit: 'bigha' })])).toBeNull();
      expect(totalHectares([farm({ areaValue: null })])).toBeNull();
    });

    it('receiving: a PM-KISAN credit in the last 12 months', () => {
      const k = assessKisan([
        credit('2025-12-01', 2000, 'PM-KISAN'), credit('2026-04-03', 2000, 'PM-KISAN'), credit('2026-08-02', 2000, 'PM-KISAN'),
      ], [], '2026-12-21');
      expect(k.status).toBe('RECEIVING');
      expect(k.creditsInWindow).toBe(2);
      expect(k.receivedInWindowPaise).toBe(4_000_00);
      expect(k.lastCredit).toEqual({ on: '2026-08-02', amountPaise: 2_000_00, accountId: 'acc-1' });
      expect(k.land).toBeNull();
    });

    it('stopped: credits before, none in the last 12 months', () => {
      const k = assessKisan([credit('2025-06-01', 2000, 'PM-KISAN')], [farm()], '2026-12-21');
      expect(k.status).toBe('STOPPED');
      expect(k.creditsInWindow).toBe(0);
      expect(k.lastCredit?.on).toBe('2025-06-01');
    });

    it('may qualify: farm land and no credit; otherwise no farm land', () => {
      const k = assessKisan([], [farm(), farm({ district: 'Pune', ownership: 'joint' }), farm()], '2026-12-21');
      expect(k.status).toBe('MAY_QUALIFY');
      expect(k.land?.parcels).toBe(3);
      expect(k.land?.places).toEqual(['Nashik, Maharashtra', 'Pune, Maharashtra']);
      expect(k.land?.ownership).toBe('SHARED');
      expect(assessKisan([], [farm()], '2026-12-21').land?.ownership).toBe('SELF');
      expect(assessKisan([], [farm({ ownership: null })], '2026-12-21').land?.ownership).toBe('UNKNOWN');
      expect(assessKisan([], [], '2026-12-21').status).toBe('NO_FARM_LAND');
      // A future-dated credit doesn't count
      expect(assessKisan([credit('2027-01-05', 2000, 'PM-KISAN')], [], '2026-12-21').status).toBe('NO_FARM_LAND');
    });
  });

  describe('PM-KISAN check (database)', () => {
    let farmerId: string; // farm land, no credit
    let receiverId: string; // credits, no land
    let manualId: string; // manually added farm land only
    const ids = () => [farmerId, receiverId, manualId].filter(Boolean);

    const mkUser = async () => (await pool.query(
      'INSERT INTO users (aadhaar_hash, name_encrypted) VALUES ($1, $2) RETURNING id',
      [crypto.randomBytes(16).toString('hex'), encryptPII('Kisan Tester')],
    )).rows[0].id as string;
    const land = (uid: string, landType: string, area: number, unit: string, district: string, state: string, ownership: string) => pool.query(
      `INSERT INTO land_records (user_id, survey_number_enc, owner_name_enc, district, state, state_code, area_value, area_unit,
                                 land_type, ownership_type, source, source_record_id)
       VALUES ($1, $2, $3, $4, $5, 'MH', $6, $7, $8, $9, 'manual', $10)`,
      [uid, encryptPII('SUR-892-A'), encryptPII('Ramesh Patil'), district, state, area, unit, landType, ownership, crypto.randomUUID()],
    );
    const manualFarm = (uid: string, extra: Record<string, unknown>, active = true) => pool.query(
      `INSERT INTO manual_assets (user_id, asset_category, asset_name, current_value_paise, extra_fields, is_active)
       VALUES ($1, 'AGRICULTURAL_LAND', 'Family farm', 500000000, $2, $3)`,
      [uid, JSON.stringify(extra), active],
    );

    beforeAll(async () => {
      farmerId = await mkUser();
      receiverId = await mkUser();
      manualId = await mkUser();
      await land(farmerId, 'Agricultural', 2.5, 'acres', 'Nashik', 'Maharashtra', 'self');
      await land(farmerId, 'Residential', 1200, 'sq_ft', 'Pune', 'Maharashtra', 'self');

      const acc = (await pool.query(
        `INSERT INTO asset_snapshots_aa (user_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted)
         VALUES ($1, 'DEPOSIT', 'HDFC Bank', $2, $3) RETURNING id`,
        [receiverId, encryptPII('XXXX1234'), encryptPII('1000.00')],
      )).rows[0].id;
      for (const [date, amount, narration] of [
        ['2026-04-03', 2000, 'NEFT CR PM-KISAN INSTALMENT 19'], ['2026-08-02', 2000, 'NEFT CR PM-KISAN INSTALMENT 20'],
        ['2026-09-10', 5000, 'KISAN TRACTORS REFUND'],
      ] as const) {
        await pool.query(
          'INSERT INTO transactions (account_id, user_id, date, narration, type, amount) VALUES ($1, $2, $3::date, $4, $5, $6)',
          [acc, receiverId, date, narration, 'CREDIT', amount],
        );
      }

      await manualFarm(manualId, { area_acres: 3, district: 'Sikar', state: 'Rajasthan', title_status: 'Joint ownership', survey_number: '142/B' });
      await manualFarm(manualId, { area_acres: 9, district: 'Jaipur', state: 'Rajasthan' }, false);
    });

    afterAll(async () => {
      for (const uid of ids()) {
        await pool.query('DELETE FROM land_records WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM manual_assets WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM transactions WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM asset_snapshots_aa WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [uid]).catch(() => {});
      }
    });

    it('farm land in a land record and no credit: may qualify', async () => {
      const { kisan } = await getGovtBenefits(pool, farmerId, '2026-12-21');
      expect(kisan.status).toBe('MAY_QUALIFY');
      expect(kisan.yearlyPaise).toBe(6_000_00);
      expect(kisan.land).toEqual({ parcels: 1, hectares: 1.01, places: ['Nashik, Maharashtra'], ownership: 'SELF' });
      expect(kisan.lastCredit).toBeNull();
    });

    it('PM-KISAN credits: receiving, with the account as bank + last 4', async () => {
      const { kisan } = await getGovtBenefits(pool, receiverId, '2026-12-21');
      expect(kisan.status).toBe('RECEIVING');
      expect(kisan.creditsInWindow).toBe(2);
      expect(kisan.receivedInWindowPaise).toBe(4_000_00);
      expect(kisan.lastCredit).toEqual({ on: '2026-08-02', amountPaise: 2_000_00, account: { institution: 'HDFC Bank', last4: '1234' } });
      expect(kisan.land).toBeNull();
    });

    it('manually added farm land counts; deleted farm land does not', async () => {
      const { kisan } = await getGovtBenefits(pool, manualId, '2026-12-21');
      expect(kisan.status).toBe('MAY_QUALIFY');
      expect(kisan.land).toEqual({ parcels: 1, hectares: 1.21, places: ['Sikar, Rajasthan'], ownership: 'SHARED' });
    });

    it("never uses another user's land or credits", async () => {
      // The farmer has no credits of their own; the receiver's must not make them RECEIVING
      expect((await getGovtBenefits(pool, farmerId, '2026-12-21')).kisan.creditsInWindow).toBe(0);
      // The receiver has no land of their own; the farmer's must not appear
      expect((await getGovtBenefits(pool, receiverId, '2026-12-21')).kisan.land).toBeNull();
      const stranger = await mkUser();
      try {
        expect((await getGovtBenefits(pool, stranger, '2026-12-21')).kisan.status).toBe('NO_FARM_LAND');
      } finally {
        await pool.query('DELETE FROM users WHERE id = $1', [stranger]).catch(() => {});
      }
    });

    it('returns no survey number, owner name or narration', async () => {
      const json = JSON.stringify(await Promise.all(ids().map(id => getGovtBenefits(pool, id, '2026-12-21'))));
      for (const secret of ['SUR-892', 'Ramesh', '142/B', 'INSTALMENT', 'TRACTORS', 'XXXX1234', 'Family farm', 'accountId']) {
        expect(json.includes(secret)).toBe(false);
      }
    });
  });

  describe('age from the KYC date of birth (pure)', () => {
    it('reads YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY and year-only dates', () => {
      expect(parseDob('1995-01-31')).toEqual({ y: 1995, m: 1, d: 31 });
      expect(parseDob('15-08-1992')).toEqual({ y: 1992, m: 8, d: 15 });
      expect(parseDob('15/08/1992')).toEqual({ y: 1992, m: 8, d: 15 });
      expect(parseDob(' 1990 ')).toEqual({ y: 1990 });
      for (const bad of ['', null, undefined, 'not a date', '1995-02-30', '31-13-1990', '1995/01/31', '95-01-31']) {
        expect(parseDob(bad as any)).toBeNull();
      }
    });

    it('counts whole years, with the birthday itself counting', () => {
      expect(ageRange('1995-06-15', '2026-06-14')).toEqual({ min: 30, max: 30 });
      expect(ageRange('1995-06-15', '2026-06-15')).toEqual({ min: 31, max: 31 });
      expect(ageRange('15-06-1995', '2026-12-22')).toEqual({ min: 31, max: 31 });
      // Born 29 February: a year older from 1 March in other years
      expect(ageRange('2004-02-29', '2026-02-28')).toEqual({ min: 21, max: 21 });
      expect(ageRange('2004-02-29', '2026-03-01')).toEqual({ min: 22, max: 22 });
    });

    it('gives a two-year range for a year of birth alone, and null for implausible dates', () => {
      expect(ageRange('1990', '2026-12-22')).toEqual({ min: 35, max: 36 });
      expect(ageRange('2030-01-01', '2026-12-22')).toBeNull();
      expect(ageRange('1890-01-01', '2026-12-22')).toBeNull();
      expect(ageRange('garbage', '2026-12-22')).toBeNull();
    });
  });

  describe('Atal Pension Yojana join check (pure)', () => {
    const age = (min: number, max = min) => ({ min, max });
    it('has it, whatever the age', () => {
      expect(assessApy(true, true, age(55))).toBe('HAS_IT');
      expect(assessApy(true, true, null)).toBe('HAS_IT');
    });
    it('can join from 18 to 40 with a linked bank', () => {
      expect(assessApy(false, true, age(18))).toBe('CAN_JOIN');
      expect(assessApy(false, true, age(31))).toBe('CAN_JOIN');
      expect(assessApy(false, true, age(40))).toBe('CAN_JOIN');
      expect(assessApy(false, true, age(35, 36))).toBe('CAN_JOIN');
    });
    it('outside the joining age', () => {
      expect(assessApy(false, true, age(41))).toBe('OUTSIDE_JOINING_AGE');
      expect(assessApy(false, true, age(17))).toBe('OUTSIDE_JOINING_AGE');
      expect(assessApy(false, true, age(41, 42))).toBe('OUTSIDE_JOINING_AGE');
    });
    it('unknown without a bank, without an age, or when a year-only age straddles a limit', () => {
      expect(assessApy(false, false, age(30))).toBe('UNKNOWN');
      expect(assessApy(false, true, null)).toBe('UNKNOWN');
      expect(assessApy(false, true, age(40, 41))).toBe('UNKNOWN');
      expect(assessApy(false, true, age(17, 18))).toBe('UNKNOWN');
    });
  });

  describe('Atal Pension Yojana join check (database + identity)', () => {
    const made: string[] = [];
    const mkUser = async (dob: string | null) => {
      const id = (await pool.query(
        'INSERT INTO users (aadhaar_hash, name_encrypted, dob_encrypted) VALUES ($1, $2, $3) RETURNING id',
        [crypto.randomBytes(16).toString('hex'), encryptPII('Pension Tester'), dob ? encryptPII(dob) : null],
      )).rows[0].id as string;
      made.push(id);
      return id;
    };
    const withBank = async (uid: string, apyDebit = false) => {
      const acc = (await pool.query(
        `INSERT INTO asset_snapshots_aa (user_id, fi_type, institution_name, account_ref_encrypted, balance_encrypted)
         VALUES ($1, 'DEPOSIT', 'Bank of Baroda', $2, $3) RETURNING id`,
        [uid, encryptPII('XXXX5566'), encryptPII('1000.00')],
      )).rows[0].id as string;
      if (apyDebit) {
        await pool.query(
          `INSERT INTO transactions (account_id, user_id, date, narration, type, amount) VALUES ($1, $2, '2026-12-05'::date, 'APY CONTRIBUTION', 'DEBIT', 210)`,
          [acc, uid],
        );
      }
      return uid;
    };
    // Ages stay inside or outside 18 to 40 for years, whatever day the suite runs
    let young: string, old: string, yearOnly: string, printed: string, noDob: string, noBank: string, paying: string;

    beforeAll(async () => {
      young = await withBank(await mkUser('1995-01-01'));
      old = await withBank(await mkUser('1960-03-15'));
      yearOnly = await withBank(await mkUser('1994'));
      printed = await withBank(await mkUser('15-08-1996'));
      noDob = await withBank(await mkUser(null));
      noBank = await mkUser('1995-01-01');
      paying = await withBank(await mkUser('1960-03-15'), true);
    });

    afterAll(async () => {
      for (const uid of made) {
        await pool.query('DELETE FROM transactions WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM asset_snapshots_aa WHERE user_id = $1', [uid]).catch(() => {});
        await pool.query('DELETE FROM users WHERE id = $1', [uid]).catch(() => {});
      }
    });

    it('18 to 40, a linked bank and no APY debit: can join', async () => {
      for (const id of [young, yearOnly, printed]) {
        const { apy } = await getGovtBenefits(pool, id, '2026-12-21');
        expect(apy.status).toBe('CAN_JOIN');
        expect(apy.joiningAge).toEqual({ min: 18, max: 40 });
        expect(apy.infoUrl.startsWith('https://pfrda.org.in/')).toBe(true);
      }
      const { apy } = await getGovtBenefits(pool, yearOnly, '2026-12-21');
      expect(apy.age!.max - apy.age!.min).toBe(1);
    });

    it('over 40: outside the joining age; paying already: has it', async () => {
      expect((await getGovtBenefits(pool, old, '2026-12-21')).apy.status).toBe('OUTSIDE_JOINING_AGE');
      expect((await getGovtBenefits(pool, paying, '2026-12-21')).apy.status).toBe('HAS_IT');
    });

    it('no date of birth or no bank: unknown', async () => {
      const a = await getGovtBenefits(pool, noDob, '2026-12-21');
      expect(a.apy.status).toBe('UNKNOWN');
      expect(a.apy.age).toBeNull();
      expect((await getGovtBenefits(pool, noBank, '2026-12-21')).apy.status).toBe('UNKNOWN');
    });

    it("uses only the user's own age and transactions", async () => {
      // The payer's APY debit must not make the young user HAS_IT, nor the young user's age make the payer CAN_JOIN
      expect((await getGovtBenefits(pool, young, '2026-12-21')).apy.status).toBe('CAN_JOIN');
      expect((await getGovtBenefits(pool, old, '2026-12-21')).apy.status).toBe('OUTSIDE_JOINING_AGE');
      const { apy } = await getGovtBenefits(pool, young, '2026-12-21');
      const { apy: other } = await getGovtBenefits(pool, old, '2026-12-21');
      expect(apy.age!.min < 41 && other.age!.min > 60).toBe(true);
    });

    it('an identity outage makes the check unknown instead of failing the page', async () => {
      const b = await getGovtBenefits(pool, young, '2026-12-21', { ageOf: async () => { throw new Error('identity down'); } });
      expect(b.apy.status).toBe('UNKNOWN');
      expect(b.found).toHaveLength(0);
    });

    it('identity serves the age only to accounts, and never the date of birth', async () => {
      const age = await getUserAge(printed, { as: 'accounts' });
      expect(age!.min).toBeGreaterThanOrEqual(30);
      for (const from of ['spend', 'family', 'legacy', 'commerce']) {
        let status = 0;
        try { await getUserAge(printed, { as: from }); } catch (e: any) { status = e.status; }
        expect(status).toBe(403);
      }
      expect(await getUserAge('11111111-2222-4333-8444-555555555555', { as: 'accounts' })).toBeNull();
      const json = JSON.stringify(await Promise.all([young, yearOnly, printed].map(id => getGovtBenefits(pool, id, '2026-12-21'))));
      for (const secret of ['1995-01-01', '15-08-1996', '"1994"', 'dob', 'XXXX5566']) {
        expect(json.includes(secret)).toBe(false);
      }
    });
  });
}
