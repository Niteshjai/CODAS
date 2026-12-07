import { ConsentModel, CONSENT_DURATION_MONTHS, type Consent } from '../models/consent';

export type ConsentHealth = 'healthy' | 'needs_renewal' | 'expiring_soon' | 'pending' | 'revoked' | 'expired';

/** Data window ending within this many days of now means refreshes are about to return nothing new. */
export const STALE_WINDOW_DAYS = 14;
/** Consent duration ending within this many days: warn the user. */
export const EXPIRING_SOON_DAYS = 30;

export interface ConsentHealthItem {
  consentId: string;
  status: Consent['status'];
  fiTypes: string[];
  createdAt: string;
  dateRangeStart: string; // YYYY-MM-DD
  dateRangeEnd: string;   // YYYY-MM-DD
  revokedAt: string | null;
  expiresAt: string;
  health: ConsentHealth;
  reason: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const fmt = (d: Date): string =>
  d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Calendar day (UTC) of a DATE/timestamp value as pg returns it (local-midnight Date or string). */
function dayOf(value: string | Date): Date {
  if (typeof value === 'string') return new Date(value.slice(0, 10) + 'T00:00:00Z');
  // pg parses a DATE column as local midnight: read the local calendar day
  return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()));
}

const isoDate = (v: string | Date): string => dayOf(v).toISOString().slice(0, 10);

export function consentExpiry(createdAt: string | Date): Date {
  const d = new Date(createdAt);
  d.setUTCMonth(d.getUTCMonth() + CONSENT_DURATION_MONTHS);
  return d;
}

/** Pure classification of one consent at `now`. */
export function classifyConsent(
  c: Pick<Consent, 'status' | 'createdAt' | 'dateRangeEnd'>,
  now: Date = new Date()
): { health: ConsentHealth; reason: string; expiresAt: Date } {
  const expiresAt = consentExpiry(c.createdAt);
  if (c.status === 'REVOKED') return { health: 'revoked', reason: 'You revoked this consent. No data is fetched under it.', expiresAt };
  if (c.status === 'EXPIRED') return { health: 'expired', reason: 'This consent has expired. No data is fetched under it.', expiresAt };
  if (c.status === 'PENDING') return { health: 'pending', reason: 'Waiting for your approval with your Account Aggregator.', expiresAt };
  if (expiresAt.getTime() <= now.getTime()) {
    return { health: 'expired', reason: `This consent ended on ${fmt(expiresAt)}. No data is fetched under it.`, expiresAt };
  }

  const rangeEnd = dayOf(c.dateRangeEnd);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (rangeEnd.getTime() <= today.getTime()) {
    return {
      health: 'needs_renewal',
      reason: `Your data stops at ${fmt(rangeEnd)}, so new transactions can't be fetched.`,
      expiresAt,
    };
  }
  if (rangeEnd.getTime() <= now.getTime() + STALE_WINDOW_DAYS * DAY_MS) {
    return {
      health: 'needs_renewal',
      reason: `Your data will stop at ${fmt(rangeEnd)}, after which new transactions can't be fetched.`,
      expiresAt,
    };
  }
  if (expiresAt.getTime() <= now.getTime() + EXPIRING_SOON_DAYS * DAY_MS) {
    return { health: 'expiring_soon', reason: `This consent ends on ${fmt(expiresAt)}. Renew it to keep your data updating.`, expiresAt };
  }
  return { health: 'healthy', reason: 'Your data is refreshing normally.', expiresAt };
}

export async function getConsentHealth(userId: string, now: Date = new Date()): Promise<{ consents: ConsentHealthItem[]; needsAttention: number }> {
  const rows = await ConsentModel.findByUserId(userId);
  const consents = rows.map((c): ConsentHealthItem => {
    const { health, reason, expiresAt } = classifyConsent(c, now);
    return {
      consentId: c.consentId,
      status: c.status,
      fiTypes: c.fiTypes,
      createdAt: c.createdAt,
      dateRangeStart: isoDate(c.dateRangeStart),
      dateRangeEnd: isoDate(c.dateRangeEnd),
      revokedAt: c.revokedAt,
      expiresAt: expiresAt.toISOString(),
      health,
      reason,
    };
  });
  return { consents, needsAttention: consents.filter((c) => c.health === 'needs_renewal').length };
}
