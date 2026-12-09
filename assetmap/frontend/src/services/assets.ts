import { api, type ApiResponse } from './api';

// ─── Types ───

export interface AssetSnapshot {
  id: string;
  fiType: string;
  institutionName: string;
  accountRef: string;
  balance: number;
  currency: string;
  fetchedAt: string;
}

export interface AssetSummary {
  totalNetWorth: number;
  currency: string;
  categoryBreakdown: { fiType: string; label: string; totalValue: number; count: number }[];
  lastFetchedAt: string | null;
  landRecordCount: number;
  estimatedLandValue: number;
  totalWithLand: number;
}

export interface LandRecord {
  id: string;
  state: string;
  district: string;
  surveyNumber: string | null;
  khasraNumber: string | null;
  ownerName: string;
  village: string | null;
  taluka: string | null;
  state_code: string;
  area_value: number;
  area_unit: string;
  land_type: string;
  ownership_type: 'self' | 'inherited' | 'joint' | 'disputed' | 'unknown';
  title_status: 'clear' | 'dispute' | 'mutation_pending' | 'encumbered' | 'unknown';
  registration_date: string | null;
  estimated_value_paise: number;
  latitude: number | null;
  longitude: number | null;
  digilocker_doc_available: boolean;
  mutation_status: string;
  source: string;
}

export interface Consent {
  id: string;
  consentId: string;
  fiTypes: string[];
  purpose: string;
  dateRangeStart: string;
  dateRangeEnd: string;
  status: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface AuditLogEntry {
  id: string;
  action: string;
  actionDescription: string;
  entityType: string | null;
  timestamp: string;
  ipAddress: string | null;
}

// ─── API Calls ───

export async function getAssetSummary() {
  const res = await api.get<ApiResponse<AssetSummary>>('/assets/summary');
  return res.data.data!;
}

export async function getFinancialAssets() {
  const res = await api.get<ApiResponse<{ assets: AssetSnapshot[] }>>('/assets/financial');
  return res.data.data!.assets;
}

export async function refreshAssets() {
  const res = await api.post<ApiResponse<{ message: string; summary: AssetSummary }>>('/assets/refresh', {});
  return res.data.data!;
}

export async function getLandRecords() {
  const res = await api.get<ApiResponse<{ records: LandRecord[] }>>('/assets/land');
  return res.data.data!.records;
}

export async function searchLand(params: { name?: string; state: string; district?: string; pan?: string }) {
  const res = await api.post<ApiResponse<{ records: LandRecord[]; manualUploadRequired: boolean; message: string }>>(
    '/assets/land/search',
    params
  );
  return res.data.data!;
}

export async function getConsents() {
  const res = await api.get<ApiResponse<Consent[]>>('/consent');
  return res.data.data!;
}

export async function createConsent(data: {
  fiTypes: string[];
  purpose: string;
  dateRangeStart: string;
  dateRangeEnd: string;
  /** Renewal: the stale consent this one replaces (retired after the new one's first fetch). */
  replacesConsentId?: string;
}) {
  const res = await api.post<ApiResponse<{ consentId: string; redirectUrl: string; status: string }>>(
    '/consent/create',
    data
  );
  return res.data.data!;
}

export async function revokeConsent(consentId: string) {
  await api.delete(`/consent/${consentId}`);
}

export async function getAuditLog(page = 1, limit = 20) {
  const res = await api.get<ApiResponse<{ logs: AuditLogEntry[]; total: number; page: number; totalPages: number }>>(
    `/reports/audit-log`,
    { params: { page, limit } }
  );
  return res.data.data!;
}

/** Generates the consolidated asset report and returns it as a PDF blob + suggested file name. */
export async function generateReport(): Promise<{ blob: Blob; fileName: string }> {
  const res: any = await api.get('/reports/generate', { responseType: 'blob' });
  const blob: Blob = res.data;
  // A non-PDF 2xx body (proxy page, JSON) would otherwise be saved as a broken .pdf
  const head = await blob.slice(0, 5).text();
  if (!head.startsWith('%PDF')) throw new Error('The report could not be generated. Please try again.');
  const disposition: string = res.headers?.get?.('Content-Disposition') ?? '';
  const fileName = /filename="?([^";]+)"?/i.exec(disposition)?.[1]
    ?? `Codas-Asset-Report-${new Date().toISOString().slice(0, 10)}.pdf`;
  return { blob: new Blob([blob], { type: 'application/pdf' }), fileName };
}

/** Saves a blob through a temporary link, then frees the object URL. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** User-facing reason a report request failed (limit reached, plan, network…). */
export function reportErrorMessage(err: any): string {
  const status = err?.response?.status ?? err?.statusCode;
  const serverMsg = err?.response?.data?.error?.message;
  if (status === 429 && typeof serverMsg === 'string') return serverMsg;
  if (status === 402) return 'PDF reports are available on a paid plan.';
  return err?.userMessage || err?.message || 'The report could not be generated. Please try again.';
}

export async function fileEstate(formData: FormData) {
  const res = await api.post<ApiResponse<{ caseId: string; status: string; message: string }>>(
    '/estate/file',
    formData,
    { headers: { 'Content-Type': 'multipart/form-data' } }
  );
  return res.data.data!;
}
