import { describe, it, expect, beforeAll, afterAll } from '../testFramework';
import { pool } from '../../src/db/connection';
import { buildApiApp } from '../../src/runtime/httpApp';
import { hashEmail, hashMobile, decryptPII } from '../../src/utils/encryption';
import { normaliseContact, removeFromWaitlist } from '../../src/commerce/waitlist';

// POST /api/waitlist (public, the pre-launch page): stores a normalised email or Indian mobile number
// encrypted with a unique salted hash, answers the same for a repeat signup, and rejects anything
// else with 400 without echoing the input.

const EMAIL = 'Waitlist.Tester+t1@Example.com';
const PHONE = '+91 98000 00123';

export function registerWaitlistTests() {
  describe('waitlist: contact normalisation (pure)', () => {
    it('lower-cases emails and accepts common Indian mobile formats', () => {
      expect(normaliseContact(`  ${EMAIL} `)).toEqual({ type: 'email', value: 'waitlist.tester+t1@example.com' });
      for (const p of ['9800000123', '+91 98000 00123', '91-98000-00123', '098000 00123', '(+91) 98000-00123']) {
        expect(normaliseContact(p)).toEqual({ type: 'phone', value: '+919800000123' });
      }
    });

    it('rejects landlines, short numbers, foreign numbers and malformed emails', () => {
      for (const bad of ['', '12345', '5800000123', '+1 415 555 0100', '98000001234', 'abc', 'a@b', 'a b@c.com', 'x@y.c', '98000abc23']) {
        expect(normaliseContact(bad)).toBe(null);
      }
    });
  });

  describe('waitlist: POST /api/waitlist', () => {
    let app: Awaited<ReturnType<typeof buildApiApp>>;
    const hashes = [hashEmail('waitlist.tester+t1@example.com'), hashMobile('+919800000123')];
    const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/waitlist', payload: payload as any });
    const rows = async () => (await pool.query(
      'SELECT contact_type, contact_hash, contact_enc, source FROM commerce.waitlist_signups WHERE contact_hash = ANY($1) ORDER BY contact_type',
      [hashes],
    )).rows;

    beforeAll(async () => {
      await pool.query('DELETE FROM commerce.waitlist_signups WHERE contact_hash = ANY($1)', [hashes]);
      app = await buildApiApp({ services: ['commerce'], logger: false });
    });

    afterAll(async () => {
      await app.close();
      await pool.query('DELETE FROM commerce.waitlist_signups WHERE contact_hash = ANY($1)', [hashes]);
    });

    it('needs no session and stores the address encrypted, never in plain text', async () => {
      const res = await post({ contact: EMAIL, source: 'sign-in' });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ success: true, data: { joined: true, type: 'email' } });
      const [row] = await rows();
      expect(row.contact_type).toBe('email');
      expect(row.source).toBe('sign-in');
      expect(row.contact_enc.includes('example.com')).toBe(false);
      expect(decryptPII(row.contact_enc)).toBe('waitlist.tester+t1@example.com');
    });

    it('answers a repeat signup (any spelling of the same address) the same way, without a second row', async () => {
      const res = await post({ contact: 'WAITLIST.TESTER+T1@EXAMPLE.COM' });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toEqual({ joined: true, type: 'email' });
      expect((await rows()).length).toBe(1);
    });

    it('stores a mobile number as +91XXXXXXXXXX with the default source', async () => {
      const res = await post({ contact: PHONE });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.type).toBe('phone');
      const phone = (await rows()).find((r) => r.contact_type === 'phone');
      expect(phone.source).toBe('site');
      expect(decryptPII(phone.contact_enc)).toBe('+919800000123');
    });

    it('rejects an invalid contact with 400 and does not echo it back', async () => {
      const res = await post({ contact: '12345-secret' });
      expect(res.statusCode).toBe(400);
      expect(res.json().success).toBe(false);
      expect(res.body.includes('12345-secret')).toBe(false);
    });

    it('rejects an unknown source, a missing contact and a non-string contact', async () => {
      expect((await post({ contact: { value: EMAIL } })).statusCode).toBe(400);
      expect((await post({ contact: EMAIL, source: 'elsewhere' })).statusCode).toBe(400);
      expect((await post({})).statusCode).toBe(400);
    });

    it('removes a contact on request', async () => {
      expect(await removeFromWaitlist(normaliseContact(PHONE)!)).toBe(true);
      expect(await removeFromWaitlist(normaliseContact(PHONE)!)).toBe(false);
      expect((await rows()).map((r) => r.contact_type)).toEqual(['email']);
    });
  });
}
