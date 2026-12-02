import { getClaude, describeClaudeError } from './claudeClient'
import { kvStore } from '../db/connection'

// Whether Claude calls are currently working, so the UI can say "AI unavailable — showing standard
// analysis" instead of pretending. No request data kept.
//
// The Claude calls happen in several processes (the spend API's inline analysis and Q&A, the
// classifier job group), while the UI reads this from the spend API. So outcomes are written to
// Redis (via kvStore: in-memory when Redis is not in use) as well as kept locally. The local copy
// is the fast path and the fallback when Redis is unreachable; reads take the newest of both.

const DEGRADED_WINDOW_MS = 15 * 60 * 1000
const FAILURE_KEY = 'ai:health:last_failure'
const SUCCESS_KEY = 'ai:health:last_success'
// The failure only matters inside the degraded window. The success timestamp must outlive it so
// "recovered since the last failure" can still be told; a day is plenty.
const FAILURE_TTL_S = Math.ceil(DEGRADED_WINDOW_MS / 1000)
const SUCCESS_TTL_S = 24 * 60 * 60

let lastFailureAt: number | null = null
let lastFailure: string | null = null
let lastSuccessAt: number | null = null

/** configured = key present but no call yet; available = last call succeeded */
export type AiAvailability = 'available' | 'configured' | 'degraded' | 'not_configured'

interface SharedPoint { at: number; message?: string }

function persist(key: string, ttlS: number, point: SharedPoint): void {
  // Best effort and never awaited by callers: AI health must not slow or fail a request
  kvStore.setex(key, ttlS, JSON.stringify(point)).catch(() => {})
}

async function readShared(key: string): Promise<SharedPoint | null> {
  try {
    const raw = await kvStore.get(key)
    if (!raw) return null
    const p = JSON.parse(raw) as SharedPoint
    return typeof p.at === 'number' ? p : null
  } catch {
    return null
  }
}

export const aiHealth = {
  recordSuccess(): void {
    lastSuccessAt = Date.now()
    persist(SUCCESS_KEY, SUCCESS_TTL_S, { at: lastSuccessAt })
  },
  recordFailure(err: unknown): void {
    lastFailureAt = Date.now()
    lastFailure = describeClaudeError(err)
    persist(FAILURE_KEY, FAILURE_TTL_S, { at: lastFailureAt, message: lastFailure })
  },
  async status(): Promise<{ availability: AiAvailability; lastError: string | null }> {
    if (!getClaude()) return { availability: 'not_configured', lastError: null }
    const [sharedFailure, sharedSuccess] = await Promise.all([readShared(FAILURE_KEY), readShared(SUCCESS_KEY)])
    let failureAt = lastFailureAt
    let failure = lastFailure
    if (sharedFailure && (failureAt === null || sharedFailure.at > failureAt)) {
      failureAt = sharedFailure.at
      failure = sharedFailure.message ?? null
    }
    const successAt = Math.max(lastSuccessAt ?? 0, sharedSuccess?.at ?? 0) || null

    const recentFailure = failureAt !== null && Date.now() - failureAt < DEGRADED_WINDOW_MS
    const recoveredSince = successAt !== null && failureAt !== null && successAt > failureAt
    if (recentFailure && !recoveredSince) return { availability: 'degraded', lastError: failure }
    if (successAt === null && failureAt === null) return { availability: 'configured', lastError: null }
    return { availability: 'available', lastError: null }
  },
  /** Test hook: clears the local state and the shared keys */
  async reset(): Promise<void> {
    lastFailureAt = null; lastFailure = null; lastSuccessAt = null
    await Promise.all([kvStore.del(FAILURE_KEY), kvStore.del(SUCCESS_KEY)]).catch(() => {})
  },
}
