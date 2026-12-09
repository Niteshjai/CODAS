import { api, type ApiResponse } from './api';

// DigiLocker consent from the property page. Setu sends the browser back to /digilocker/callback,
// which completes the connection; the parcel the user started from is kept in sessionStorage
// across that round trip (Setu's redirect carries only its own request id).
const RETURN_KEY = 'digilocker_return';

export interface DigilockerConnectResult {
  documents: Array<{ docType: string; name: string; issuer: string }>;
  landDocuments: number;
  matchedParcelIds: string[];
  /** Whether the parcel the user connected from now has a DigiLocker document (null when none) */
  parcelHasDocument: boolean | null;
}

/** Starts the DigiLocker consent: leaves the app for DigiLocker's consent page. */
export async function startDigilockerConnect(parcelId?: string): Promise<void> {
  sessionStorage.setItem(RETURN_KEY, JSON.stringify({ parcelId: parcelId ?? null, at: Date.now() }));
  const res = await api.get<ApiResponse<{ authUrl: string }>>('/recovery/digilocker/auth');
  window.location.assign(res.data.data!.authUrl);
}

/** The parcel the consent was started from, if it was started in the last hour. Read once. */
export function takeDigilockerReturn(): { parcelId: string | null } {
  const raw = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  try {
    const v = raw ? JSON.parse(raw) : null;
    if (v && Date.now() - Number(v.at) < 60 * 60 * 1000) return { parcelId: typeof v.parcelId === 'string' ? v.parcelId : null };
  } catch { /* ignore a malformed value */ }
  return { parcelId: null };
}

/** Finishes the consent: the backend stores the connection and matches land documents to parcels. */
export async function completeDigilockerConnect(sessionId: string, parcelId?: string | null): Promise<DigilockerConnectResult> {
  const res = await api.post<ApiResponse<DigilockerConnectResult>>('/recovery/digilocker/complete', {
    sessionId, ...(parcelId ? { parcelId } : {}),
  });
  return res.data.data!;
}
