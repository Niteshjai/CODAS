import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import crypto from 'crypto';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { signServiceToken } from '../../src/platform/serviceToken';
import { serviceClient, ServiceCallError } from '../../src/platform/serviceClient';
import { encryptPII, decryptPII } from '../../src/utils/encryption';
import {
  getNomineeCandidates, getNomineeStates, getDigilockerUriEnc, addAncestralLandAsset, requestAgentRun,
} from '../../src/platform/accountsClient';
import { getOpenNomineeTasks, getNomineeTasksByInstitution, getWillStatus } from '../../src/platform/legacyClient';
import { nomineeVerifier } from '../../src/nominee/verification/nomineeVerifier';
import { nomineeChecker } from '../../src/services/nomineeChecker';
import { familyVault } from '../../src/family/familyVault';
import { familyAggregator } from '../../src/family/familyAggregator';

async function rejects(p: Promise<unknown>): Promise<ServiceCallError> {
  try { await p; } catch (e) { return e as ServiceCallError; }
  throw new Error('expected the call to reject');
}

export function registerLegacyAssetsApiTests() {
  describe('accounts + legacy internal APIs for legacy and family (nominee, recovery, ancestral, will, agent runs)', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    let uid: string;
    let other: string;
    const ids: Record<string, string> = {};
    let batchId: string;
    let taskOpen: string;
    let taskVerify: string;
    let taskPending: string;
    const ACCOUNT_REF = 'ACCT-1234567890';

    beforeAll(async () => {
      app = await buildApiApp({ services: ['accounts', 'legacy'], logger: false });
      const mk = async () => (await pool.query(
        `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1,$2,$3) RETURNING id`,
        [crypto.randomBytes(16).toString('hex'), encryptPII('Asset Tester'), encryptPII('+919800000002')],
      )).rows[0].id as string;
      uid = await mk();
      other = await mk();
      const ins = async (cls: string, inst: string, val: number, nominee: boolean | null, extra: any = {}) =>
        (await pool.query(
          `INSERT INTO canonical_assets (user_id, asset_class, institution_name, current_value_paise, has_nominee, is_active,
                                         account_ref_enc, nominee_name_enc, primary_source, asset_subtype, digilocker_uri_enc)
           VALUES ($1,$2,$3,$4,$5,true,$6,$7,$8,$9,$10) RETURNING id`,
          [uid, cls, inst, val, nominee, encryptPII(ACCOUNT_REF), nominee ? encryptPII('Nominee X') : null,
            extra.source ?? null, extra.subtype ?? null, extra.uri ?? null],
        )).rows[0].id as string;
      ids.missingA = await ins('BANK_ACCOUNT', 'Alpha Bank', 900, false);
      ids.missingB = await ins('MUTUAL_FUND', 'Beta MF', 100, false);
      ids.unknown = await ins('EQUITY', 'Gamma Broker', 500, null);
      ids.has = await ins('NPS', 'Delta NPS', 700, true);
      ids.land = await ins('LAND', 'Registry', 9999, false);
      ids.doc = await ins('OTHER', 'DigiLocker', 0, null,
        { source: 'digilocker', subtype: 'ADHAR', uri: encryptPII('digilocker://aadhaar/123456789012') });

      batchId = (await pool.query(
        `INSERT INTO nominee_update_batches (user_id, status, total_accounts, pending_accounts) VALUES ($1,'processing',3,3) RETURNING id`,
        [uid])).rows[0].id;
      const task = async (asset: string, inst: string, status: string) =>
        (await pool.query(
          `INSERT INTO nominee_update_tasks (batch_id, user_id, canonical_asset_id, institution_name, institution_type, account_ref_enc,
                                             update_method, status, next_verify_at)
           VALUES ($1,$2,$3,$4,'bank',$5,'guided_otp',$6, NOW() - INTERVAL '1 day') RETURNING id`,
          [batchId, uid, asset, inst, encryptPII(ACCOUNT_REF), status])).rows[0].id as string;
      taskOpen = await task(ids.missingA, 'Alpha Bank', 'session_opened');
      taskVerify = await task(ids.has, 'Delta NPS', 'user_completed');
      taskPending = await task(ids.unknown, 'Gamma Broker', 'form_sent');
      await task(ids.missingB, 'Beta MF', 'verified');

      await pool.query(`INSERT INTO wills (user_id, testator_name_enc, status) VALUES ($1,$2,'draft'), ($1,$2,'signed')`, [uid, encryptPII('T')]);
    });

    afterAll(async () => {
      await pool.query('DELETE FROM family_vaults WHERE primary_user_id = $1', [uid]);
      await pool.query('DELETE FROM nominee_status WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM nominee_update_tasks WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM nominee_update_batches WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM wills WHERE user_id = $1', [uid]);
      await pool.query('DELETE FROM agent_runs WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM canonical_assets WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, other]]);
      await app.close();
    });

    it('nominee-candidates: missing and unverified assets of nominee classes only; encrypted fields stay encrypted', async () => {
      const plain = await getNomineeCandidates(uid, { as: 'legacy', order: 'value' });
      expect(plain.map(a => a.id)).toEqual([ids.missingA, ids.unknown, ids.missingB]);
      expect((plain[0] as any).account_ref_enc).toBe(undefined);

      const enc = await getNomineeCandidates(uid, { as: 'legacy', encrypted: true, order: 'class' });
      expect(enc.map(a => a.id)).toEqual([ids.missingA, ids.unknown, ids.missingB]); // BANK, EQUITY, MUTUAL_FUND
      const a = enc.find(x => x.id === ids.missingA)!;
      expect(a.account_ref_enc).toBeTruthy();
      expect(a.account_ref_enc).not.toContain(ACCOUNT_REF);
      expect(decryptPII(a.account_ref_enc!)).toBe(ACCOUNT_REF);

      const picked = await getNomineeCandidates(uid, { as: 'legacy', assetIds: [ids.unknown, ids.has] });
      expect(picked.map(x => x.id)).toEqual([ids.unknown]);
    });

    it('encrypted asset fields are refused for services other than legacy; the guard rejects bad calls', async () => {
      expect((await rejects(getNomineeCandidates(uid, { as: 'family', encrypted: true }))).status).toBe(403);
      expect((await rejects(getNomineeStates([ids.has], { as: 'family' }))).status).toBe(403);
      expect((await rejects(getDigilockerUriEnc(uid, 'ADHAR', { as: 'family' }))).status).toBe(403);
      const raw = await app.inject({ method: 'GET', url: `/internal/accounts/users/${uid}/assets/nominee-candidates` });
      expect(raw.statusCode).toBe(401);
      const bad = await app.inject({
        method: 'GET', url: '/internal/accounts/users/nope/assets/nominee-candidates',
        headers: { 'x-service-token': signServiceToken({ from: 'legacy', to: 'accounts' }) },
      });
      expect(bad.statusCode).toBe(400);
    });

    it('nominee-states and digilocker-uri return ciphertext as stored', async () => {
      const states = await getNomineeStates([ids.has, ids.missingA, ids.has], { as: 'legacy' });
      expect(states.length).toBe(2);
      const has = states.find(s => s.id === ids.has)!;
      expect(has.userId).toBe(uid);
      expect(has.hasNominee).toBe(true);
      expect(has.nomineeNameEnc).not.toContain('Nominee X');
      expect(decryptPII(has.nomineeNameEnc!)).toBe('Nominee X');
      expect(await getNomineeStates([], { as: 'legacy' })).toEqual([]);

      const uri = await getDigilockerUriEnc(uid, 'ADHAR', { as: 'legacy' });
      expect(uri).toBeTruthy();
      expect(uri).not.toContain('digilocker://');
      expect(decryptPII(uri!)).toBe('digilocker://aadhaar/123456789012');
      expect(await getDigilockerUriEnc(uid, 'PANCR', { as: 'legacy' })).toBe(null);
    });

    it('legacy routes: open tasks per asset, tasks by institution (accounts only), will status', async () => {
      const open = await getOpenNomineeTasks(uid, { as: 'accounts' });
      expect(open.find(t => t.canonicalAssetId === ids.missingA)?.status).toBe('session_opened');
      expect(open.find(t => t.canonicalAssetId === ids.missingB)).toBe(undefined); // verified is terminal

      const byInst = await getNomineeTasksByInstitution(uid, 'Alpha Bank', { as: 'accounts' });
      expect(byInst.length).toBe(1);
      expect(byInst[0].accountRefEnc).not.toContain(ACCOUNT_REF);
      expect(decryptPII(byInst[0].accountRefEnc!)).toBe(ACCOUNT_REF);
      expect((await rejects(getNomineeTasksByInstitution(uid, 'Alpha Bank', { as: 'family' }))).status).toBe(403);

      expect(await getWillStatus(uid, { as: 'family' })).toBe('signed');
      expect(await getWillStatus(other, { as: 'family' })).toBe(null);
      const raw = await app.inject({ method: 'GET', url: `/internal/legacy/users/${uid}/will-status` });
      expect(raw.statusCode).toBe(401);
    });

    it('nomineeChecker.getNomineeStatus shows the open task from legacy next to the account', async () => {
      await pool.query(
        `INSERT INTO nominee_status (id, user_id, account_ref, institution_name, fi_type, has_nominee)
         VALUES ($1,$2,'ref-1','Alpha Bank','DEPOSIT',false)`, [ids.missingA, uid]);
      const res = await nomineeChecker.getNomineeStatus(pool, uid);
      const row = res.accounts.find((x: any) => x.id === ids.missingA);
      expect(row.task_status).toBe('session_opened');
    });

    it('nomineeVerifier verifies from the accounts nominee flag and only counts an attempt otherwise', async () => {
      await nomineeVerifier.verifyPendingTasks();
      const t = await pool.query('SELECT id, status, post_update_nominee, verification_attempts FROM nominee_update_tasks WHERE id = ANY($1)',
        [[taskVerify, taskOpen, taskPending]]);
      const by = (id: string) => t.rows.find((r: any) => r.id === id);
      expect(by(taskVerify).status).toBe('verified'); // has_nominee is true on the asset
      expect(by(taskVerify).post_update_nominee).not.toContain('Nominee X'); // ciphertext copied, never plaintext
      expect(decryptPII(by(taskVerify).post_update_nominee)).toBe('Nominee X');
      expect(by(taskOpen).status).toBe('session_opened'); // flag still false: stays open
      expect(by(taskPending).status).toBe('form_sent'); // flag unknown: stays open
    });

    it('family estate readiness reads assets from accounts and the will from legacy', async () => {
      const vid = await familyVault.createVault(pool, uid, 'Estate Test');
      const r = await familyAggregator.getEstateReadiness(pool, vid, uid);
      const me = r.members.find(m => m.userId === uid)!;
      expect(me.willStatus).toBe('signed');
      expect(me.hasWill).toBe(true);
      // nominee classes: BANK missingA (false), MF missingB (false), EQUITY unknown (null), NPS has (true)
      expect(me.totalAccounts).toBe(4);
      expect(me.accountsWithNominee).toBe(1);
      expect(me.accountsWithoutNominee).toBe(2);
      expect(me.accountsUnverified).toBe(1);
    });

    it('ancestral land: accounts creates the asset encrypted and idempotent per result', async () => {
      const input = {
        resultId: crypto.randomUUID(), village: 'Rampur', district: 'Meerut', state: 'UP', surveyNumber: '42/1',
        ownerName: 'Ancestor A', landAreaAcres: 1.5, confidence: 80, portalUrl: null, searchId: null,
      };
      const first = await addAncestralLandAsset(uid, input, { as: 'family' });
      expect(first.created).toBe(true);
      const second = await addAncestralLandAsset(uid, input, { as: 'family' });
      expect(second).toEqual({ assetId: first.assetId, created: false });
      const row = (await pool.query('SELECT asset_class, current_value_paise, raw_data_enc FROM canonical_assets WHERE id = $1', [first.assetId])).rows[0];
      expect(row.asset_class).toBe('AGRICULTURAL_LAND_MANUAL');
      expect(row.raw_data_enc).not.toContain('42/1');
      expect(JSON.parse(decryptPII(row.raw_data_enc)).surveyNumber).toBe('42/1');
      expect((await rejects(addAncestralLandAsset('nope', input, { as: 'family' }))).status).toBe(400);
    });

    it('agent-runs: queues a run, dedupes while one is queued, rejects bad triggers, never throws for callers', async () => {
      const first = await requestAgentRun(other, 'data_updated', { as: 'legacy', metadata: { reason: 'unclaimed_search' } });
      expect(first).toBeTruthy();
      expect(first!.deduped).toBe(false);
      const row = (await pool.query('SELECT status, trigger_type, trigger_metadata FROM agent_runs WHERE id = $1', [first!.runId])).rows[0];
      expect(row.status).toBe('queued');
      expect(row.trigger_type).toBe('data_updated');
      expect(row.trigger_metadata).toEqual({ reason: 'unclaimed_search' });

      const again = await requestAgentRun(other, 'data_updated', { as: 'legacy' });
      expect(again).toEqual({ runId: first!.runId, deduped: true });
      expect((await pool.query('SELECT id FROM agent_runs WHERE user_id = $1', [other])).rows.length).toBe(1);

      const bad = await rejects(serviceClient.call('accounts', 'POST', `/internal/accounts/users/${other}/agent-runs`, {
        as: 'legacy', body: { triggerType: 'cron_scheduled' },
      }));
      expect(bad.status).toBe(400);
      expect(await requestAgentRun('nope', 'data_updated', { as: 'legacy' })).toBe(null);
    });
  });
}
