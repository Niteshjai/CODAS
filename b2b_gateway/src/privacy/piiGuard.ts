// Guard against personal identifiers in places they must never go: the audit log, application
// logs, error messages and (later) LLM prompts. It is deliberately strict: a false positive
// rejects a write during development; a false negative would leak an identifier.
//
// Detects in string values: Aadhaar numbers, PAN, long digit runs (account / card / mobile
// numbers), Indian mobile numbers and email addresses. Detects suspicious keys: pan, aadhaar,
// account_number, narration, email, mobile, phone, name, dob, address and similar.

// Numbers must stand alone (not inside a longer alphanumeric token such as a hash or key ID)
const VALUE_PATTERNS: [string, RegExp][] = [
  ['aadhaar', /(?<![0-9A-Za-z])[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?![0-9A-Za-z])/],
  ['pan', /(?<![A-Za-z0-9])[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z0-9])/],
  ['long_number', /(?<![0-9A-Za-z])\d{9,18}(?![0-9A-Za-z])/],
  ['mobile', /(?<![0-9A-Za-z])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?![0-9A-Za-z])/],
  ['email', /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/],
]

// Our own identifiers are not personal data, but a UUID's last group can be all digits (about
// 0.4% of random UUIDs) and request IDs carry long hex runs: mask them before scanning
const OWN_IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\breq_[0-9a-f]{32}\b/gi

const KEY_PATTERN = /(^|[_\-.])(pan|aadhaar|aadhar|uid|account(_?(no|num|number))?|acct(_?no)?|ifsc_account|card(_?number)?|narration|description_raw|email|mobile|phone|name|first_?name|last_?name|full_?name|dob|date_of_birth|address|pincode)($|[_\-.])/i

export class PiiDetectedError extends Error {
  constructor(public readonly kind: string, public readonly path: string) {
    // Never include the offending value in the message
    super(`Personal identifier (${kind}) is not allowed at ${path || '<root>'}`)
    this.name = 'PiiDetectedError'
  }
}

export function findPii(value: unknown, path = ''): { kind: string; path: string } | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const text = value.replace(OWN_IDS, ' ')
    for (const [kind, re] of VALUE_PATTERNS) if (re.test(text)) return { kind, path }
    return null
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    // A bare number can be an account or mobile number too
    const digits = String(value).replace(/\D/g, '')
    return digits.length >= 9 && Number.isInteger(Number(value)) ? { kind: 'long_number', path } : null
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findPii(value[i], `${path}[${i}]`)
      if (hit) return hit
    }
    return null
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k
      if (KEY_PATTERN.test(k)) return { kind: 'identifier_field', path: p }
      const hit = findPii(v, p)
      if (hit) return hit
    }
  }
  return null
}

export function assertNoPii(value: unknown, path = ''): void {
  const hit = findPii(value, path)
  if (hit) throw new PiiDetectedError(hit.kind, hit.path)
}
