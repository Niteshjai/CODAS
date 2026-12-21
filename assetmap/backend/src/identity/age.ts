// A user's age from the date of birth on their Aadhaar KYC. Pure: no database, no logging.
// The date of birth itself never leaves identity: other services get only an age range in whole
// years (GET /internal/identity/users/:id/age), and only the callers on the allowlist there.

export interface AgeRange {
  /** Youngest the user can be today, in whole years */
  min: number
  /** Oldest the user can be today. Equal to min unless the KYC holds only the year of birth */
  max: number
}

const MAX_AGE = 120

function validDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

/**
 * Reads a stored date of birth. KYC providers write it as YYYY-MM-DD or, as printed on Aadhaar,
 * DD-MM-YYYY or DD/MM/YYYY; some Aadhaar records hold only the year of birth.
 * TODO(verify with vendor docs): the exact format the Sandbox OKYC response uses for dob.
 */
export function parseDob(raw: string | null | undefined): { y: number; m?: number; d?: number } | null {
  const s = (raw ?? '').trim()
  let y: number, m: number, d: number
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  } else if ((match = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s))) {
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])]
  } else if ((match = /^(\d{4})$/.exec(s))) {
    return { y: Number(match[1]) }
  } else {
    return null
  }
  return validDate(y, m, d) ? { y, m, d } : null
}

/** Age range on `today` (YYYY-MM-DD) for a stored date of birth, or null if unknown or implausible. */
export function ageRange(rawDob: string | null | undefined, today: string): AgeRange | null {
  const dob = parseDob(rawDob)
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today)
  if (!dob || !t) return null
  const [ty, tm, td] = [Number(t[1]), Number(t[2]), Number(t[3])]
  let range: AgeRange
  if (dob.m == null || dob.d == null) {
    // Year only: the birthday may or may not have passed this year
    range = { min: ty - dob.y - 1, max: ty - dob.y }
  } else {
    const hadBirthday = tm > dob.m || (tm === dob.m && td >= dob.d)
    const age = ty - dob.y - (hadBirthday ? 0 : 1)
    range = { min: age, max: age }
  }
  if (range.max < 0 || range.min > MAX_AGE) return null
  return { min: Math.max(0, range.min), max: range.max }
}
