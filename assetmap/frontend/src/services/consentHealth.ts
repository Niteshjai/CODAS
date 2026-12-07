import { api } from './api';

export type ConsentHealth = 'healthy' | 'needs_renewal' | 'expiring_soon' | 'pending' | 'revoked' | 'expired';

export interface ConsentHealthItem {
  consentId: string;
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'PENDING';
  fiTypes: string[];
  createdAt: string;
  dateRangeStart: string;
  dateRangeEnd: string;
  revokedAt: string | null;
  expiresAt: string;
  health: ConsentHealth;
  reason: string;
}

export interface ConsentHealthResult {
  consents: ConsentHealthItem[];
  needsAttention: number;
}

export async function getConsentHealth(): Promise<ConsentHealthResult> {
  const res = await api.get<{ data: ConsentHealthResult }>('/consent/health');
  return res.data.data;
}

/** Route that starts the renewal flow: the consent flow prefilled with the stale consent's sources. */
export const renewConsentPath = (consentId: string) => `/consent?renew=${encodeURIComponent(consentId)}`;

// ── Banner dismissal, remembered per consent (per-viewer convenience only) ──
const DISMISS_KEY = 'assetmap:consent-renewal-dismissed';

export function getDismissedConsents(): string[] {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function dismissConsents(consentIds: string[]): void {
  try {
    const next = Array.from(new Set([...getDismissedConsents(), ...consentIds]));
    localStorage.setItem(DISMISS_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: the banner simply reappears next visit */
  }
}
