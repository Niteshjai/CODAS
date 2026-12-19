// Launch waitlist: visitors leave an email address or an Indian mobile number before the service opens.
// The address is stored encrypted (encryptPII) next to a salted hash (hashEmail / hashMobile) that
// makes a repeat signup a no-op. Addresses never go into logs or error messages.
import { pool } from '../db/connection';
import { encryptPII, decryptPII, hashEmail, hashMobile } from '../utils/encryption';

export const WAITLIST_SOURCES = ['site', 'sign-in', 'get-started'] as const;
export type WaitlistSource = typeof WAITLIST_SOURCES[number];

export type WaitlistContact = { type: 'email' | 'phone'; value: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Turns what the visitor typed into a normalised email (lower case) or Indian mobile number
 * (+91 followed by 10 digits starting 6-9), or null when it is neither.
 */
export function normaliseContact(raw: string): WaitlistContact | null {
  const input = raw.trim();
  if (!input || input.length > 254) return null;
  if (input.includes('@')) {
    const email = input.toLowerCase();
    return EMAIL_RE.test(email) ? { type: 'email', value: email } : null;
  }
  if (!/^[+\d\s()-]+$/.test(input)) return null;
  let digits = input.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) return null;
  return { type: 'phone', value: `+91${digits}` };
}

function contactHash(c: WaitlistContact): string {
  return c.type === 'email' ? hashEmail(c.value) : hashMobile(c.value);
}

/** Adds the contact to the waitlist. Returns false when it was already on it. */
export async function joinWaitlist(contact: WaitlistContact, source: WaitlistSource = 'site'): Promise<boolean> {
  const res = await pool.query(
    `INSERT INTO commerce.waitlist_signups (contact_type, contact_hash, contact_enc, source)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (contact_hash) DO NOTHING`,
    [contact.type, contactHash(contact), encryptPII(contact.value), source],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Removes a contact (a removal request sent to support). Returns false when it was not on the list. */
export async function removeFromWaitlist(contact: WaitlistContact): Promise<boolean> {
  const res = await pool.query('DELETE FROM commerce.waitlist_signups WHERE contact_hash = $1', [contactHash(contact)]);
  return (res.rowCount ?? 0) > 0;
}

export type WaitlistEntry = WaitlistContact & { source: WaitlistSource; createdAt: Date };

/** Every signup, oldest first, decrypted. For the operator export only (scripts/waitlistExport.ts). */
export async function listWaitlist(): Promise<WaitlistEntry[]> {
  const res = await pool.query(
    'SELECT contact_type, contact_enc, source, created_at FROM commerce.waitlist_signups ORDER BY created_at, id',
  );
  return res.rows.map((r) => ({
    type: r.contact_type,
    value: decryptPII(r.contact_enc),
    source: r.source,
    createdAt: r.created_at,
  }));
}
