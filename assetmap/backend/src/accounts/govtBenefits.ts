// "Government benefits you already have": the schemes govtSchemes.ts finds in the user's stored
// AA bank transactions, with the bank account shown as institution + last 4 characters.
// Narrations are read only to match; they never leave this module.
import type { Pool } from 'pg'
import { decryptPII } from '../utils/encryption'
import { detectSchemes, SCHEME_FACTS, SCHEME_IDS, type DetectedScheme, type SchemeId } from './govtSchemes'

export interface SchemeInfo {
  scheme: SchemeId
  name: string
  kind: 'LIFE_COVER' | 'ACCIDENT_COVER' | 'PENSION'
  coverPaise: number | null
}

export interface FoundScheme extends SchemeInfo, Omit<DetectedScheme, 'accountId'> {
  account: { institution: string | null; last4: string | null } | null
}

export interface GovtBenefits {
  /** YYYY-MM-DD, India time */
  asOf: string
  found: FoundScheme[]
  notFound: SchemeInfo[]
  /** Linked bank (DEPOSIT) accounts: with none, "not found" means nothing */
  bankAccountsLinked: number
  /** Oldest stored transaction (YYYY-MM-DD), or null: how far back we could look */
  historyFrom: string | null
}

const IST_OFFSET_MS = 330 * 60_000
export const todayInIndia = (now = Date.now()) => new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10)

const info = (scheme: SchemeId): SchemeInfo => {
  const f = SCHEME_FACTS[scheme]
  return { scheme, name: f.name, kind: f.kind, coverPaise: f.coverPaise }
}

/** Last 4 letters or digits of an encrypted account reference, or null. */
export function last4OfRef(encrypted: string | null | undefined): string | null {
  if (!encrypted) return null
  try {
    const clean = decryptPII(encrypted).replace(/[^0-9A-Za-z]/g, '')
    return clean.length >= 4 ? clean.slice(-4) : null
  } catch { return null }
}

// Every scheme debit is small: the largest accepted is a half-yearly pension contribution
const MAX_SCHEME_DEBIT = Math.max(...SCHEME_IDS.map(s => SCHEME_FACTS[s].maxDebit))

export async function getGovtBenefits(pool: Pool, userId: string, today = todayInIndia()): Promise<GovtBenefits> {
  const [txns, accounts, history] = await Promise.all([
    pool.query(
      `SELECT t.id, to_char(t.date, 'YYYY-MM-DD') AS d, t.type, t.amount, t.narration, t.account_id
         FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'DEBIT' AND t.amount > 0 AND t.amount <= $2 AND t.narration IS NOT NULL`,
      [userId, MAX_SCHEME_DEBIT],
    ),
    pool.query(`SELECT COUNT(*)::int AS n FROM asset_snapshots_aa WHERE user_id = $1 AND fi_type::text = 'DEPOSIT'`, [userId]),
    pool.query(`SELECT to_char(MIN(date), 'YYYY-MM-DD') AS d FROM transactions WHERE user_id = $1`, [userId]),
  ])

  const detected = detectSchemes(txns.rows.map((r: any) => ({
    id: r.id, date: r.d, type: r.type, amount: Number(r.amount), narration: r.narration, accountId: r.account_id,
  })), today)

  const accountIds = [...new Set(detected.map(d => d.accountId).filter((x): x is string => !!x))]
  const accountById = new Map<string, { institution: string | null; last4: string | null }>()
  if (accountIds.length) {
    const r = await pool.query(
      'SELECT id, institution_name, account_ref_encrypted FROM asset_snapshots_aa WHERE user_id = $1 AND id = ANY($2::uuid[])',
      [userId, accountIds],
    )
    for (const a of r.rows) accountById.set(a.id, { institution: a.institution_name ?? null, last4: last4OfRef(a.account_ref_encrypted) })
  }

  const found: FoundScheme[] = detected.map(({ accountId, ...d }) => ({
    ...info(d.scheme), ...d,
    account: accountId ? accountById.get(accountId) ?? null : null,
  }))
  const foundIds = new Set(found.map(f => f.scheme))
  return {
    asOf: today,
    found,
    notFound: SCHEME_IDS.filter(s => !foundIds.has(s)).map(info),
    bankAccountsLinked: accounts.rows[0].n,
    historyFrom: history.rows[0].d ?? null,
  }
}
