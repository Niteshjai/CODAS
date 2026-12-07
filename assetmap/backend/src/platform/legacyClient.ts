// Typed client for the legacy service's internal API (src/legacy/internalRoutes.ts).
// Kit-level: imports only the service client.
import { serviceClient } from './serviceClient'

const userPath = (id: string, leaf: string) => `/internal/legacy/users/${encodeURIComponent(id)}/${leaf}`

export interface OpenNomineeTask { canonicalAssetId: string; status: string }

/** Latest open (not completed/failed/skipped/verified) nominee-update task per asset. */
export async function getOpenNomineeTasks(userId: string, opts: { as: string }): Promise<OpenNomineeTask[]> {
  const r = await serviceClient.call<{ tasks: OpenNomineeTask[] }>('legacy', 'GET', userPath(userId, 'nominee-tasks/open'), { as: opts.as })
  return r.tasks
}

/** Latest tasks at one institution with the account reference still encrypted (accounts only). */
export async function getNomineeTasksByInstitution(
  userId: string, institutionName: string, opts: { as: string },
): Promise<Array<{ status: string; accountRefEnc: string | null }>> {
  const r = await serviceClient.call<{ tasks: Array<{ status: string; accountRefEnc: string | null }> }>(
    'legacy', 'GET', userPath(userId, 'nominee-tasks/by-institution'), { as: opts.as, query: { institutionName } },
  )
  return r.tasks
}

/** The user's will status ('completed'/'signed' preferred), or null when there is no will. */
export async function getWillStatus(userId: string, opts: { as: string }): Promise<string | null> {
  const r = await serviceClient.call<{ status: string | null }>('legacy', 'GET', userPath(userId, 'will-status'), { as: opts.as })
  return r.status
}
