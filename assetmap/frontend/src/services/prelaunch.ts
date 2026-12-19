// Pre-launch lock (backend platform/prelaunchGate.ts). While the API is locked, only a browser that
// entered the access code on the hidden /access page may use the app; everyone else is sent to the
// waitlist. Plain fetch, not api.ts: these calls must work before any session exists.

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

/** Error code of a request refused by the lock (ERROR_CODES.PRELAUNCH_LOCKED). */
export const PRELAUNCH_LOCKED = 'AUTH_009';

export type PrelaunchStatus = { locked: boolean; unlocked: boolean };

export async function getPrelaunchStatus(): Promise<PrelaunchStatus> {
  const res = await fetch(`${API_BASE_URL}/api/prelaunch/status`, { credentials: 'include' });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) throw new Error(`prelaunch status ${res.status}`);
  return body.data as PrelaunchStatus;
}

export type UnlockResult = 'unlocked' | 'wrong' | 'too-many' | 'error';

export async function unlockPrelaunch(key: string): Promise<UnlockResult> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/prelaunch/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ key }),
    });
    if (res.ok) return 'unlocked';
    if (res.status === 429) return 'too-many';
    if (res.status === 403 || res.status === 400) return 'wrong';
    return 'error';
  } catch {
    return 'error';
  }
}
