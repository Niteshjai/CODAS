// Shared types and the PII guard of the service event bus (see docs/microservices-plan.md,
// "How services talk" -> Events). Pure: no connections are opened by importing this file.

export const EVENT_SERVICES = ['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] as const
export type EventService = typeof EVENT_SERVICES[number]

export const MAX_PAYLOAD_BYTES = 16 * 1024
export const STREAM_PREFIX = 'events:'
export const DLQ_STREAM = 'events:dlq'

export interface EventInput {
  /** `<service>.<name>`, e.g. `identity.user_deleted`. The prefix must be the publishing service. */
  type: string
  /** Id of the thing the event is about (a user id, an asset id). Never an identifier like a mobile number. */
  aggregateId?: string
  /** Ids and non-personal facts only. */
  payload?: Record<string, unknown>
}

/** What a consumer's handler receives. */
export interface BusEvent {
  id: string
  type: string
  aggregateId: string | null
  payload: Record<string, unknown>
  occurredAt: string
  producer: string
}

export const streamFor = (type: string) => `${STREAM_PREFIX}${type}`

export function assertService(service: string): asserts service is EventService {
  if (!(EVENT_SERVICES as readonly string[]).includes(service)) {
    throw new Error(`Unknown event service "${service}"`)
  }
}

const TYPE_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/

/** Throws unless `type` is `<service>.<name>`. A service may only publish its own events. */
export function assertEventType(service: EventService, type: string): void {
  if (!TYPE_RE.test(type)) throw new Error(`Invalid event type "${type}": expected <service>.<name>`)
  if (type.split('.')[0] !== service) {
    throw new Error(`Service "${service}" may not publish event "${type}": the type must start with "${service}."`)
  }
}

// Words that must not be keys of a payload, matched per word of the key (snake, kebab and camel
// case are split), plus plurals. "account_number" is checked on the joined key.
const FORBIDDEN_WORDS = new Set([
  'aadhaar', 'aadhar', 'pan', 'mobile', 'phone', 'email', 'name', 'address', 'narration',
])
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

function forbiddenKey(key: string): boolean {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  for (const w of words) {
    if (FORBIDDEN_WORDS.has(w) || FORBIDDEN_WORDS.has(w.replace(/(es|s)$/, ''))) return true
  }
  const joined = words.join('')
  return joined.includes('accountnumber') || joined.includes('accountno') || joined.includes('aadhaar') || joined.includes('aadhar')
}

function hasLongDigitRun(s: string): boolean {
  // UUIDs can legitimately contain 12 digits in a row
  return /\d{9,}/.test(s.replace(UUID_RE, ''))
}

/** Throws (without echoing values) if the payload could carry personal data. */
export function assertPayloadSafe(payload: unknown, path = 'payload'): void {
  if (typeof payload === 'string') {
    if (hasLongDigitRun(payload)) throw new Error(`Event ${path} contains a run of 9 or more digits; events carry ids, not identifiers`)
    return
  }
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertPayloadSafe(v, `${path}[${i}]`))
    return
  }
  if (payload && typeof payload === 'object') {
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      if (forbiddenKey(k)) throw new Error(`Event ${path}.${k}: key is not allowed in an event payload (PII)`)
      if (hasLongDigitRun(k)) throw new Error(`Event ${path}: a key contains a run of 9 or more digits`)
      assertPayloadSafe(v, `${path}.${k}`)
    }
  }
}
