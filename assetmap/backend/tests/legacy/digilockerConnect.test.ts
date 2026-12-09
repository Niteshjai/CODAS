import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { encryptPII, decryptPII } from '../../src/utils/encryption';
import { ServiceCallError } from '../../src/platform/serviceClient';
import { listLandParcelRefs, markLandDigilockerDocs } from '../../src/platform/accountsClient';
import { connectDigilocker } from '../../src/legacy/digilockerConnect';
import { isLandDocument, matchLandDocuments, type DigilockerDoc, type ParcelKeys } from '../../src/legacy/digilockerMatch';

async function rejects(p: Promise<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected the call to reject');
}

const land = (description: string, extra: Partial<DigilockerDoc> = {}): DigilockerDoc =>
  ({ docType: 'LAND_RECORD', name: 'Record of Rights', issuer: 'Revenue Department', uri: `dl://${description}`, description, ...extra });
const parcel = (id: string, surveyNumber: string | null, village: string | null = null, khasraNumber: string | null = null): ParcelKeys =>
  ({ id, surveyNumber, khasraNumber, village });

export function registerDigilockerConnectTests() {
  describe('DigiLocker land documents: matching (pure)', () => {
    it('recognises land records by type, name or issuer, and not identity documents', () => {
      expect(isLandDocument(land('x'))).toBe(true);
      expect(isLandDocument({ docType: 'SVRDR', name: '7/12 Extract', issuer: 'Maharashtra', uri: 'u' })).toBe(true);
      expect(isLandDocument({ docType: 'X', name: 'Certificate', issuer: 'Department of Land Records, Karnataka', uri: 'u' })).toBe(true);
      expect(isLandDocument({ docType: 'PANCR', name: 'PAN Card', issuer: 'Income Tax Department', uri: 'u' })).toBe(false);
      expect(isLandDocument({ docType: 'ADHAR', name: 'Aadhaar Card', issuer: 'UIDAI', uri: 'u' })).toBe(false);
    });

    it('matches a survey or khasra number as a whole token, whatever the separators', () => {
      const parcels = [parcel('a', 'SUR-114-B'), parcel('b', '12'), parcel('c', null, null, '45/2')];
      const m = matchLandDocuments([land('Survey No. sur 114/b, Test Town'), land('Survey No. 120, Elsewhere'), land('Khasra 45-2')], parcels);
      expect(m.map(x => `${x.landRecordId}<-${x.doc.description}`)).toEqual(['a<-Survey No. sur 114/b, Test Town', 'c<-Khasra 45-2']);
    });

    it('lets the village decide between parcels with the same number, and skips a document it cannot place', () => {
      const parcels = [parcel('a', '77', 'Rampur'), parcel('b', '77', 'Sitapur')];
      expect(matchLandDocuments([land('Survey No. 77, Sitapur')], parcels).map(x => x.landRecordId)).toEqual(['b']);
      expect(matchLandDocuments([land('Survey No. 77')], parcels)).toEqual([]);
    });

    it('ignores non-land documents that happen to contain the number, and gives each parcel one document', () => {
      const parcels = [parcel('a', '1234')];
      const pan: DigilockerDoc = { docType: 'PANCR', name: 'PAN Card', issuer: 'Income Tax Department', uri: 'u', description: '1234' };
      expect(matchLandDocuments([pan, land('Survey 1234'), land('Survey 1234 (copy)')], parcels).map(x => x.doc.description)).toEqual(['Survey 1234']);
    });
  });

  describe('DigiLocker land documents: connect from the property page', () => {
    let uid: string;
    let other: string;
    let p1: string;
    let p2: string;
    let pOther: string;

    const mkUser = async () => (await pool.query(
      `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1,$2,$3) RETURNING id`,
      [crypto.randomBytes(16).toString('hex'), encryptPII('DigiLocker Tester'), encryptPII('+919800000004')],
    )).rows[0].id as string;
    const mkParcel = async (userId: string, survey: string, village: string) => (await pool.query(
      `INSERT INTO land_records (user_id, survey_number_enc, village, district, state, state_code, source, source_record_id, ownership_type, title_status, mutation_status)
       VALUES ($1,$2,$3,'Sample District','Karnataka','KA','zoop',$4,'unknown','clear','not_required') RETURNING id`,
      [userId, encryptPII(survey), village, crypto.randomUUID()],
    )).rows[0].id as string;
    const row = async (id: string) => (await pool.query(
      'SELECT digilocker_doc_available, digilocker_doc_uri_enc FROM land_records WHERE id = $1', [id])).rows[0];

    beforeAll(async () => {
      uid = await mkUser();
      other = await mkUser();
      p1 = await mkParcel(uid, 'SUR-114-B', 'Test Town');
      p2 = await mkParcel(uid, 'SUR-200', 'Other Town');
      pOther = await mkParcel(other, 'SUR-114-B', 'Test Town');
    });

    afterAll(async () => {
      await pool.query('DELETE FROM digilocker_connections WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM land_records WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, other]]);
    });

    it('accounts serves parcel refs and marks parcels only for the legacy service', async () => {
      const refs = await listLandParcelRefs(uid, { as: 'legacy' });
      expect(refs.map(r => r.id).sort()).toEqual([p1, p2].sort());
      expect(decryptPII(refs.find(r => r.id === p1)!.surveyNumberEnc!)).toBe('SUR-114-B');
      const e1 = await rejects(listLandParcelRefs(uid, { as: 'family' }));
      expect(e1 instanceof ServiceCallError && e1.status).toBe(403);
      const e2 = await rejects(markLandDigilockerDocs(uid, [{ landRecordId: p1, uriEnc: 'x' }], { as: 'family' }));
      expect(e2 instanceof ServiceCallError && e2.status).toBe(403);
      // a parcel of another user is never marked
      expect(await markLandDigilockerDocs(uid, [{ landRecordId: pOther, uriEnc: encryptPII('dl://x') }], { as: 'legacy' })).toBe(0);
      expect((await row(pOther)).digilocker_doc_available).toBe(false);
    });

    it('stores the connection and marks the parcel the mock issued a land record for', async () => {
      const r = await connectDigilocker(uid, 'mock', { parcelId: p1 });
      expect(r.matchedParcelIds).toEqual([p1]);
      expect(r.parcelHasDocument).toBe(true);
      expect(r.landDocuments).toBe(1);
      expect(r.documents.map(d => d.docType)).toEqual(['LAND_RECORD', 'PANCR', 'ADHAR']);

      const a = await row(p1);
      expect(a.digilocker_doc_available).toBe(true);
      expect(decryptPII(a.digilocker_doc_uri_enc)).toBe('dl://LAND_RECORD/mock-1');
      expect((await row(p2)).digilocker_doc_available).toBe(false);
      expect((await row(pOther)).digilocker_doc_available).toBe(false);

      const c = (await pool.query('SELECT session_id_enc, documents FROM digilocker_connections WHERE user_id = $1', [uid])).rows[0];
      expect(decryptPII(c.session_id_enc)).toBe('mock');
      expect(c.documents.length).toBe(3);
      // URIs embed document numbers: stored encrypted only
      expect(JSON.stringify(c.documents).includes('dl://')).toBe(false);
      expect(decryptPII(c.documents[1].uriEnc)).toBe('dl://PANCR/mock-uri');
    });

    it('replaces the connection on a new consent and keeps earlier matches', async () => {
      const r = await connectDigilocker(uid, 'mock');
      expect(r.parcelHasDocument).toBe(null);
      expect(r.matchedParcelIds).toEqual([]);
      expect((await pool.query('SELECT count(*)::int AS n FROM digilocker_connections WHERE user_id = $1', [uid])).rows[0].n).toBe(1);
      expect((await row(p1)).digilocker_doc_available).toBe(true);
    });

    it('refuses a mock session in production', async () => {
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await rejects(connectDigilocker(uid, 'mock', { parcelId: p2 }));
      } finally {
        process.env.NODE_ENV = env;
      }
      expect((await row(p2)).digilocker_doc_available).toBe(false);
    });
  });
}
