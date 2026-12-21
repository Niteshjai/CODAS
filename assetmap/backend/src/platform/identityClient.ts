// Typed client for the identity service's internal API (src/identity/internalRoutes.ts). This is
// how every other service reads user data: nothing outside identity touches the users table.
// Kit-level: imports only the service client. PII fields (name, mobile, email, PAN) travel
// ENCRYPTED, exactly as stored; callers decrypt with the shared ENCRYPTION_KEY, so no cleartext
// identifier ever crosses the wire or lands in a log.
import { serviceClient, ServiceCallError } from './serviceClient'

export interface UserContact {
  id: string
  nameEnc: string | null
  mobileEnc: string | null
  emailEnc: string | null
  fcmToken: string | null
  subscriptionTier: string | null
}

/** Sensitive identifiers; identity only releases these to an explicit allowlist of callers. */
export interface UserIdentifiers {
  panEnc: string | null
  aadhaarHash: string | null
}

export interface IdentityCallOptions {
  /** The calling service's name (the token's iss); identity applies its allowlist to it. */
  as: string
  timeoutMs?: number
}

const BATCH = 500

function isNotFound(err: unknown): boolean {
  return err instanceof ServiceCallError && err.status === 404
}

const userPath = (id: string, leaf: string) => `/internal/identity/users/${encodeURIComponent(id)}/${leaf}`

/** One user's contact record, or null when the user does not exist (deleted). */
export async function getUserContact(id: string, opts: IdentityCallOptions): Promise<UserContact | null> {
  try {
    return await serviceClient.call<UserContact>('identity', 'GET', userPath(id, 'contact'), {
      as: opts.as, timeoutMs: opts.timeoutMs,
    })
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

/** Contact records for many users, one round trip per 500 ids. Missing users are absent from the map. */
export async function getUserContacts(
  ids: Iterable<string | null | undefined>, opts: IdentityCallOptions,
): Promise<Map<string, UserContact>> {
  const unique = [...new Set([...ids].filter((x): x is string => !!x))]
  const out = new Map<string, UserContact>()
  for (let i = 0; i < unique.length; i += BATCH) {
    const data = await serviceClient.call<{ users: UserContact[] }>('identity', 'POST', '/internal/identity/users/contacts', {
      body: { ids: unique.slice(i, i + BATCH) }, as: opts.as, timeoutMs: opts.timeoutMs, idempotent: true,
    })
    for (const u of data.users) out.set(u.id, u)
  }
  return out
}

/** PAN (encrypted) and Aadhaar hash. A ServiceCallError 403 unless the caller is on identity's allowlist. */
export async function getUserIdentifiers(id: string, opts: IdentityCallOptions): Promise<UserIdentifiers | null> {
  try {
    return await serviceClient.call<UserIdentifiers>('identity', 'GET', userPath(id, 'identifiers'), {
      as: opts.as, onBehalfOf: id, timeoutMs: opts.timeoutMs,
    })
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

/** Age in whole years from the KYC date of birth; min < max when only the year of birth is known. */
export interface UserAge { min: number; max: number }

/**
 * The user's age (never the date of birth), or null when it is unknown or the user does not exist.
 * A ServiceCallError 403 unless the caller is on identity's AGE_CALLERS allowlist.
 */
export async function getUserAge(id: string, opts: IdentityCallOptions): Promise<UserAge | null> {
  try {
    const data = await serviceClient.call<{ age: UserAge | null }>('identity', 'GET', userPath(id, 'age'), {
      as: opts.as, onBehalfOf: id, timeoutMs: opts.timeoutMs,
    })
    return data.age ?? null
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

export interface TwoFactorStatus { isEnabled: boolean; disabledAt: string | null }
export interface TwoFactorEvent {
  id: string
  event: string
  method: string | null
  ipAddress: string | null
  userAgent: string | null
  metadata: Record<string, any> | null
  createdAt: string
}

/** Whether two-factor is on for the user (null when the user never had a two-factor row). */
export async function getTwoFactorStatus(id: string, opts: IdentityCallOptions): Promise<TwoFactorStatus | null> {
  const r = await serviceClient.call<{ status: TwoFactorStatus | null }>('identity', 'GET', userPath(id, 'two-factor'), {
    as: opts.as, timeoutMs: opts.timeoutMs,
  })
  return r.status
}

/** Recent two-factor audit events of the given kinds (30 days, newest first, at most 30). */
export async function getTwoFactorEvents(id: string, events: string[], opts: IdentityCallOptions): Promise<TwoFactorEvent[]> {
  const r = await serviceClient.call<{ events: TwoFactorEvent[] }>('identity', 'GET', userPath(id, 'two-factor-events'), {
    as: opts.as, timeoutMs: opts.timeoutMs, query: { events: events.join(',') },
  })
  return r.events
}

/**
 * Left-join helper: fills `fields` (output key -> contact field) on each row from the user in
 * `row[idKey]`; null when the id is empty or the user no longer exists, like the LEFT JOIN it
 * replaces. Mutates and returns the rows.
 */
export async function mergeUserContacts<R extends Record<string, any>>(
  rows: R[], idKey: keyof R & string, as: string, fields: Record<string, keyof UserContact>,
): Promise<R[]> {
  const contacts = await getUserContacts(rows.map(r => r[idKey]), { as })
  for (const row of rows) {
    const c = row[idKey] ? contacts.get(row[idKey]) : undefined
    for (const [out, src] of Object.entries(fields)) (row as any)[out] = c ? c[src] : null
  }
  return rows
}
