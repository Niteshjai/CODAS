import { api, parseRetryAfter, type ApiResponse } from './api';

/* Typed client for the asset-organiser endpoints (/api/agent).
   The backend queues runs for the agent worker; everything shown in the UI comes from here. */

export type AgentRunStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
export type AgentTriggerType = 'consent_granted' | 'data_updated' | 'user_refresh' | 'cron_scheduled' | 'manual_admin';

export interface AgentRun {
  id: string;
  status: AgentRunStatus;
  triggerType: AgentTriggerType | string;
  currentStep: string | null;
  queuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  recordsCreated: number;
  recordsUpdated: number;
  recordsDeduplicated: number;
  anomaliesDetected: number;
  sourcesFetched: string[];
  stepsFailed: string[];
  aiUsed: boolean;
}

export interface AgentStatus {
  latestRun: AgentRun | null;
  inFlight: boolean;
  canonicalAssetCount: number;
  openAnomalies: number;
  lastSuccessfulAt: string | null;
}

export type AnomalySeverity = 'info' | 'warning' | 'critical';

export interface AgentAnomaly {
  id: string;
  type: string;
  severity: AnomalySeverity;
  description: string | null;
  aiExplanation: string | null;
  institution: string | null;
  assetClass: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrences: number;
}

export interface RequestRunResult {
  runId: string;
  deduped: boolean;
}

export async function getAgentStatus(signal?: AbortSignal): Promise<AgentStatus> {
  const res = await api.get<ApiResponse<AgentStatus>>('/agent/status', { signal });
  return res.data.data!;
}

/** Ask for a fresh scan. Resolves to the queued run (deduped=true when one was already waiting). */
export async function requestAgentRun(): Promise<RequestRunResult> {
  // The card shows its own toast for failures, so skip api.ts's generic one (one toast per failure)
  const res = await api.post<ApiResponse<RequestRunResult>>('/agent/runs', {}, { suppressErrorToast: true });
  return res.data.data!;
}

export async function getAgentAnomalies(signal?: AbortSignal): Promise<AgentAnomaly[]> {
  const res = await api.get<ApiResponse<{ items: AgentAnomaly[] }>>('/agent/anomalies', { signal });
  return res.data.data?.items ?? [];
}

export async function resolveAgentAnomaly(id: string): Promise<void> {
  await api.patch<ApiResponse<unknown>>(`/agent/anomalies/${encodeURIComponent(id)}`, { resolved: true }, { suppressErrorToast: true });
}

/** HTTP status of an api.* error, if any. */
export function errorStatus(err: unknown): number | undefined {
  const e = err as { response?: { status?: number }; statusCode?: number | null } | null;
  return e?.response?.status ?? e?.statusCode ?? undefined;
}

/**
 * Seconds from a 429's Retry-After header (delta-seconds or HTTP date). Null when the server sent
 * none or the browser hides it (cross-origin without Access-Control-Expose-Headers).
 */
export function retryAfterSeconds(err: unknown): number | null {
  return parseRetryAfter((err as { response?: { headers?: Headers } } | null)?.response?.headers);
}

/**
 * Whether a run is queued or running. Uses the run's own status as well as `inFlight`, because the
 * two come from separate queries and can briefly disagree; the card and the poller must agree.
 */
export function isRunInFlight(status: AgentStatus | null): boolean {
  if (!status) return false;
  const s = status.latestRun?.status;
  return status.inFlight || s === 'queued' || s === 'running';
}

const MIN = 60_000;

/** Milliseconds the current run has been waiting (queued) or running; 0 when unknown. */
export function runElapsedMs(status: AgentStatus | null, now = Date.now()): number {
  const run = status?.latestRun;
  // inFlight can briefly point at a run newer than latestRun: treat it as just started
  if (!run || (run.status !== 'queued' && run.status !== 'running')) return 0;
  const since = Date.parse((run.status === 'running' ? run.startedAt ?? run.queuedAt : run.queuedAt) ?? '');
  return Number.isNaN(since) ? 0 : Math.max(0, now - since);
}

/** Poll quickly at first, then back off: 5s for 2 min, 15s to 10 min, 1 min to an hour, then 5 min. */
export function pollDelayMs(status: AgentStatus | null, now = Date.now()): number {
  const elapsed = runElapsedMs(status, now);
  if (elapsed < 2 * MIN) return 5_000;
  if (elapsed < 10 * MIN) return 15_000;
  if (elapsed < 60 * MIN) return 60_000;
  return 5 * MIN;
}

/** A run waiting more than 10 min or running more than 15 min is taking longer than usual. */
export function isRunTakingLong(status: AgentStatus | null, now = Date.now()): boolean {
  if (!isRunInFlight(status)) return false;
  const running = status?.latestRun?.status === 'running';
  return runElapsedMs(status, now) > (running ? 15 : 10) * MIN;
}
