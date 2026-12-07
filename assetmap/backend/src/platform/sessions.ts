// The cross-service session contract. Every service validates the caller's session on each request
// against Redis (middleware/auth.ts), so the read side lives here in the shared kit; identity's
// services/sessionStore.ts owns the writes (create, revoke, rotate) and uses these same keys.
import { kvStore } from '../db/connection'

export const SESSION_PREFIX = 'session:'
export const BLOCKLIST_PREFIX = 'blocked:'
/** "Sign out everywhere": every session of this user whose login (authTime) is at or before this time is invalid. */
export const REVOKED_BEFORE_PREFIX = 'sessions_revoked_before:'

export const SESSION_TTL = 60 * 60 * 24 * 7      // matches the refresh token lifetime

export interface SessionData {
  userId: string
  role: string
  twoFactorVerified?: boolean
  familyId?: string
  /** When the login family started. Kept across refreshes, so "sign out everywhere" ends them all. */
  authTime?: number
  createdAt?: number
}

/**
 * The live session, or null. Slides the session's expiry on use. Throws if the store is
 * unreachable: callers must not treat that as "no session".
 */
export async function readSession(sessionId: string): Promise<SessionData | null> {
  const data = await kvStore.get(`${SESSION_PREFIX}${sessionId}`)
  if (!data) return null
  const parsed = JSON.parse(data) as SessionData
  const revokedBefore = await kvStore.get(`${REVOKED_BEFORE_PREFIX}${parsed.userId}`)
  // Sessions written before authTime existed fall back to their own creation time
  if (revokedBefore && (parsed.authTime ?? parsed.createdAt ?? 0) <= Number(revokedBefore)) return null
  await kvStore.expire(`${SESSION_PREFIX}${sessionId}`, SESSION_TTL)
  return parsed
}

export async function isSessionBlocked(sessionId: string): Promise<boolean> {
  return (await kvStore.get(`${BLOCKLIST_PREFIX}${sessionId}`)) === '1'
}
