import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool, kvStore } from '../../src/db/connection';
import { encryptPII, decryptPII } from '../../src/utils/encryption';
import { normaliseCatalogEntry, type CatalogDocument } from '../../src/services/digilocker';
import { connectDigilocker } from '../../src/legacy/digilockerConnect';
import {
  isLandCatalogDocument, landOptionsFor, validatePull, getLandDocumentOptions, pullLandDocument, LandDocumentError,
} from '../../src/legacy/digilockerPull';

async function rejects(p: Promise<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected the call to reject');
}
function throws(fn: () => unknown): any {
  try { fn(); } catch (e) { return e; }
  throw new Error('expected the call to throw');
}

// Entries in the shape of Setu's GET /api/digilocker/documents
const CATALOG: CatalogDocument[] = [
  { docType: 'ROR1B', orgId: '001940', orgName: 'Revenue Department, Odisha', description: 'Records of Rights', availableFormats: ['pdf'],
    parameters: [{ name: 'level1', description: 'District' }, { name: 'level3', description: 'Village' }, { name: 'khatano', description: 'Khata No.' }, { name: 'level2', description: 'Tahasil' }] },
  { docType: 'MUTAN', orgId: '003459', orgName: 'Revenue Department - Land Records, Karnataka', description: 'Mutation Report/ePattadar Passbook', availableFormats: ['pdf'],
    parameters: [{ name: 'DocumentNumber', description: 'Document Number' }] },
  { docType: 'SSHDC', orgId: '003459', orgName: 'Revenue Department - Land Records, Karnataka', description: 'Survey Shape Document', availableFormats: ['pdf'],
    parameters: [{ name: 'SurveyNo', description: 'Survey Number' }] },
  { docType: 'LSCER', orgId: '001893', orgName: 'Revenue Department - Nadakacheri, Karnataka', description: 'LandLess Certificate', availableFormats: ['pdf'],
    parameters: [{ name: 'GSCNo', description: 'GSCNo' }] },
  { docType: 'CTCER', orgId: '001893', orgName: 'Revenue Department - Nadakacheri, Karnataka', description: 'Caste Certificate', availableFormats: ['pdf'],
    parameters: [{ name: 'GSCNo', description: 'GSCNo' }] },
  { docType: 'PRCER', orgId: '004691', orgName: 'Settlement Commissioner and Director of Land Record, Maharashtra, Maharashtra', description: 'Property Certificate', availableFormats: ['xml'],
    parameters: [{ name: 'UDF1', description: 'Property Card Verification Number' }] },
].map(normaliseCatalogEntry).filter((d): d is CatalogDocument => d !== null);

const fields = { surveyNumber: '114/B', khasraNumber: null, village: 'Rampur', taluka: 'Haveli', district: 'Khordha' };
const CATALOG_KEY = 'digilocker:catalog:v1';

export function registerDigilockerPullTests() {
  describe('DigiLocker land documents: catalog (pure)', () => {
    it('normalises Setu entries, decoding entities and dropping entries without a type or issuer', () => {
      const d = normaliseCatalogEntry({ docType: 'X1', orgId: '9', orgName: 'Goa Online,  Goa', description: 'Land Conversion&#x2F; Partition', availableFormats: ['PDF'], parameters: [{ name: 'UDF1' }] })!;
      expect(d.description).toBe('Land Conversion/ Partition');
      expect(d.orgName).toBe('Goa Online, Goa');
      expect(d.formats).toEqual(['pdf']);
      expect(d.parameters).toEqual([{ name: 'UDF1', description: 'UDF1' }]);
      expect(normaliseCatalogEntry({ orgId: '9', parameters: [] })).toBe(null);
    });

    it('offers land and property PDFs only', () => {
      expect(CATALOG.filter(isLandCatalogDocument).map(d => d.docType)).toEqual(['ROR1B', 'MUTAN', 'SSHDC']);
    });

    it("offers the parcel's state's issuers, most prefilled first, and fills what the parcel holds", () => {
      const ka = landOptionsFor(CATALOG, 'karnataka', fields);
      expect(ka.stateMatched).toBe(true);
      expect(ka.options.map(o => o.docType)).toEqual(['SSHDC', 'MUTAN']);
      expect(ka.options[0].parameters[0].value).toBe('114/B');
      expect(ka.options[1].parameters[0].value).toBe(null);

      const od = landOptionsFor(CATALOG, 'Odisha', fields).options[0];
      expect(od.parameters.map(p => `${p.name}=${p.value ?? ''}`)).toEqual(['level1=Khordha', 'level3=Rampur', 'khatano=', 'level2=Haveli']);
    });

    it('reads a state code as the state', () => {
      expect(landOptionsFor(CATALOG, 'KA', fields).options.map(o => o.docType)).toEqual(['SSHDC', 'MUTAN']);
      expect(landOptionsFor(CATALOG, 'od', fields).options.map(o => o.docType)).toEqual(['ROR1B']);
    });

    it('shows every land issuer when none is from the parcel state', () => {
      const r = landOptionsFor(CATALOG, 'Kerala', fields);
      expect(r.stateMatched).toBe(false);
      expect(r.options.length).toBe(3);
    });

    it('accepts exactly the parameters the issuer asks for', () => {
      const ok = validatePull(CATALOG, { docType: 'MUTAN', orgId: '003459', parameters: [{ name: 'DocumentNumber', value: ' 55/2 ' }] });
      expect(ok.parameters).toEqual([{ name: 'DocumentNumber', value: '55/2' }]);
      expect(throws(() => validatePull(CATALOG, { docType: 'CTCER', orgId: '001893', parameters: [{ name: 'GSCNo', value: '1' }] })).kind).toBe('unknown_document');
      expect(throws(() => validatePull(CATALOG, { docType: 'MUTAN', orgId: '999', parameters: [{ name: 'DocumentNumber', value: '1' }] })).kind).toBe('unknown_document');
      expect(throws(() => validatePull(CATALOG, { docType: 'MUTAN', orgId: '003459', parameters: [{ name: 'DocumentNumber', value: '  ' }] })).kind).toBe('invalid_parameters');
      expect(throws(() => validatePull(CATALOG, { docType: 'MUTAN', orgId: '003459', parameters: [{ name: 'DocumentNumber', value: '1' }, { name: 'extra', value: '2' }] })).kind).toBe('invalid_parameters');
    });
  });

  describe('DigiLocker land documents: download from the property page', () => {
    let uid: string;
    let other: string;
    let parcel: string;
    let otherParcel: string;
    let cachedCatalog: string | null = null;

    const mkUser = async () => (await pool.query(
      `INSERT INTO users (aadhaar_hash, name_encrypted, mobile_encrypted) VALUES ($1,$2,$3) RETURNING id`,
      [crypto.randomBytes(16).toString('hex'), encryptPII('DigiLocker Pull Tester'), encryptPII('+919800000005')],
    )).rows[0].id as string;
    const mkParcel = async (userId: string) => (await pool.query(
      `INSERT INTO land_records (user_id, survey_number_enc, village, taluka, district, state, state_code, source, source_record_id, ownership_type, title_status, mutation_status)
       VALUES ($1,$2,'Test Town','Test Taluk','Sample District','Karnataka','KA','zoop',$3,'unknown','clear','not_required') RETURNING id`,
      [userId, encryptPII('SUR-77'), crypto.randomUUID()],
    )).rows[0].id as string;
    const pull = (userId: string, parcelId: string) => pullLandDocument(userId, parcelId, {
      docType: 'MUTAN', orgId: '003459', parameters: [{ name: 'DocumentNumber', value: 'DOC-123' }],
    });

    beforeAll(async () => {
      cachedCatalog = await kvStore.get(CATALOG_KEY);
      await kvStore.setex(CATALOG_KEY, 600, JSON.stringify(CATALOG)); // no call to Setu from the tests
      uid = await mkUser();
      other = await mkUser();
      parcel = await mkParcel(uid);
      otherParcel = await mkParcel(other);
    });

    afterAll(async () => {
      if (cachedCatalog) await kvStore.setex(CATALOG_KEY, 3600, cachedCatalog); else await kvStore.del(CATALOG_KEY);
      await pool.query('DELETE FROM digilocker_connections WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM land_records WHERE user_id = ANY($1)', [[uid, other]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[uid, other]]);
    });

    it("lists the parcel's options, and refuses another user's parcel", async () => {
      const o = await getLandDocumentOptions(uid, parcel);
      expect(o.connected).toBe(false);
      expect(o.state).toBe('Karnataka');
      expect(o.stateMatched).toBe(true);
      expect(o.options.map(x => x.docType)).toEqual(['SSHDC', 'MUTAN']);
      expect(o.options[0].parameters[0].value).toBe('SUR-77');
      expect(o.saved).toBe(null);
      expect((await rejects(getLandDocumentOptions(uid, otherParcel))).kind).toBe('parcel_not_found');
    });

    it('asks for DigiLocker consent before a download', async () => {
      const e = await rejects(pull(uid, parcel));
      expect(e instanceof LandDocumentError && e.kind).toBe('reconnect');
    });

    it('downloads a PDF (the labelled sample outside production) and remembers the choice', async () => {
      await connectDigilocker(uid, 'mock');
      const d = await pull(uid, parcel);
      expect(d.content.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(d.sample).toBe(true);
      expect(d.fileName).toBe('sample-mutation-report-epattadar-passbook.pdf');

      const row = (await pool.query('SELECT digilocker_doc_available, digilocker_doc_uri_enc FROM land_records WHERE id = $1', [parcel])).rows[0];
      expect(row.digilocker_doc_available).toBe(true);
      expect(String(row.digilocker_doc_uri_enc).includes('DOC-123')).toBe(false);
      expect(JSON.parse(decryptPII(row.digilocker_doc_uri_enc)).parameters).toEqual([{ name: 'DocumentNumber', value: 'DOC-123' }]);

      const o = await getLandDocumentOptions(uid, parcel);
      expect(o.connected).toBe(true);
      expect(o.saved).toEqual({ docType: 'MUTAN', orgId: '003459' });
      expect(o.options.find(x => x.docType === 'MUTAN')!.parameters[0].value).toBe('DOC-123');

      const audit = (await pool.query(
        `SELECT count(*)::int AS n FROM audit_logs WHERE user_id = $1 AND action = 'DOCUMENT_DOWNLOADED' AND entity_id = $2`, [uid, parcel])).rows[0].n;
      expect(audit >= (process.env.MOCK_MODE === 'true' ? 0 : 1)).toBe(true);
    });

    it("never downloads for another user's parcel", async () => {
      expect((await rejects(pull(uid, otherParcel))).kind).toBe('parcel_not_found');
    });

    it('refuses a mock session in production', async () => {
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect((await rejects(pull(uid, parcel))).kind).toBe('reconnect');
      } finally {
        process.env.NODE_ENV = env;
      }
    });
  });
}
