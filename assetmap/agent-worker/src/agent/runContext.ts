import type { Queryable } from '../db/types'
import { config } from '../config'
import { decryptOptional } from '../utils/encryption'
import { InternalCallError, internalGet } from '../internal/client'
import {
  AgentContext, AgentJobData, DB_SOURCES, EXTERNAL_SOURCES, SourceKey,
} from './schemas/canonicalAsset'

// ─────────────────────────────────────────────
// Builds the run context at run time from the database, so the queue only
// ever carries { runId, userId, triggerType }. Decrypted values stay in this
// process's memory for the duration of the run.
//
// Identity (users) is not read from here any more. The only identity datum the pipeline uses is
// the PAN, and only for the optional MCA21 lookup (AGENT_ENABLE_EXTERNAL_SOURCES plus MCA_API_*):
// it is fetched, still encrypted, from identity's internal API in that case only. The name was
// never used by any step and is no longer loaded.
// ─────────────────────────────────────────────

function safeDecrypt(value: string | null): string | undefined {
  try {
    return decryptOptional(value) ?? undefined
  } catch {
    return undefined // a bad ciphertext must not fail the run; never log the value
  }
}

export function sourcesForRun(): SourceKey[] {
  return config.externalSourcesEnabled() ? [...DB_SOURCES, ...EXTERNAL_SOURCES] : [...DB_SOURCES]
}

/** PAN for the MCA21 lookup; undefined when that lookup cannot run or identity is unreachable. */
async function loadPan(userId: string): Promise<string | undefined> {
  if (!config.externalSourcesEnabled() || !config.mcaApi()) return undefined
  try {
    const r = await internalGet<{ panEnc: string | null }>('identity', `users/${encodeURIComponent(userId)}/identifiers`, { onBehalfOf: userId })
    return safeDecrypt(r.panEnc)
  } catch (err) {
    if (err instanceof InternalCallError && err.status === 404) throw new UserNotFoundError()
    return undefined // MCA21 is then skipped ('PAN not available'); never log the response
  }
}

export async function loadRunContext(db: Queryable, job: AgentJobData): Promise<AgentContext> {
  const res = await db.query<{
    consent_id:     string | null
    state:          string | null
    state_code:     string | null
    district:       string | null
  }>(`
    SELECT
      (SELECT c.consent_id FROM consents c
        WHERE c.user_id = $1 AND c.status = 'ACTIVE'
        ORDER BY c.created_at DESC LIMIT 1) AS consent_id,
      lr.state, lr.state_code, lr.district
    FROM (SELECT $1::uuid AS id) u
    LEFT JOIN LATERAL (
      SELECT state, state_code, district FROM land_records
      WHERE user_id = u.id AND is_active IS NOT FALSE
      ORDER BY updated_at DESC NULLS LAST, created_at DESC LIMIT 1
    ) lr ON true
  `, [job.userId])

  const row = res.rows[0]
  if (!row) throw new UserNotFoundError()

  return {
    runId:       job.runId,
    userId:      job.userId,
    triggerType: job.triggerType,
    consentId:   row.consent_id ?? undefined,
    userProfile: {
      pan:       await loadPan(job.userId),
      state:     row.state ?? undefined,
      stateCode: row.state_code ?? undefined,
      district:  row.district ?? undefined,
    },
    sourcesToFetch: sourcesForRun(),
    options: { enrichWithAI: true, detectAnomalies: true },
  }
}

export class UserNotFoundError extends Error {
  constructor() { super('User not found') }
}
