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

// ─── Land documents for one parcel (Setu's pull API: pick the issuer's document, give its details) ───

export interface LandDocumentOption {
  docType: string;
  orgId: string;
  orgName: string;
  description: string;
  /** value: prefilled from the parcel or from the last download, null when the user must enter it */
  parameters: Array<{ name: string; description: string; value: string | null }>;
}

export interface LandDocumentOptions {
  connected: boolean;
  /** The parcel's state, by name */
  state: string | null;
  /** false when no issuer is from the parcel's state (all land issuers are listed) */
  stateMatched: boolean;
  options: LandDocumentOption[];
  saved: { docType: string; orgId: string } | null;
}

export async function getLandDocumentOptions(parcelId: string): Promise<LandDocumentOptions> {
  const res = await api.get<ApiResponse<LandDocumentOptions>>(`/recovery/digilocker/land-records/${parcelId}/documents`);
  return res.data.data!;
}

/** Pulls the document from DigiLocker and saves it in the browser's downloads. */
export async function downloadLandDocument(
  parcelId: string,
  body: { docType: string; orgId: string; parameters: Array<{ name: string; value: string }> },
): Promise<{ sample: boolean }> {
  const res: any = await api.post(`/recovery/digilocker/land-records/${parcelId}/document`, body, {
    responseType: 'blob', suppressErrorToast: true,
  } as any);
  const disposition: string = res.headers?.get?.('Content-Disposition') ?? '';
  const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'land-record.pdf';
  const url = URL.createObjectURL(res.data as Blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { sample: res.headers?.get?.('X-Digilocker-Sample') === 'true' };
}
