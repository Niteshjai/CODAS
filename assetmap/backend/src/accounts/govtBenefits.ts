// "Government benefits you already have": the schemes govtSchemes.ts finds in the user's stored
// AA bank transactions, with the bank account shown as institution + last 4 characters, and the
// PM-KISAN check (pmKisan.ts) from PM-KISAN credits and the user's agricultural land.
// Narrations are read only to match; they never leave this module. Neither do survey numbers or
// owner names: land is read only for area, district, state and ownership type.
// The Atal Pension Yojana check asks identity for the user's age only, never the date of birth.
import type { Pool } from 'pg'
import { decryptPII } from '../utils/encryption'
import { logger } from '../utils/logger'
import { getUserAge, type UserAge } from '../platform/identityClient'
import {
  assessApy, detectSchemes, APY_INFO_URL, APY_JOINING_AGE, SCHEME_FACTS, SCHEME_IDS,
  type ApyStatus, type DetectedScheme, type SchemeId,
} from './govtSchemes'
import { assessKisan, KISAN_FACTS, KISAN_SQL_HINT, type FarmParcel, type KisanAssessment } from './pmKisan'

export type BankAccountLabel = { institution: string | null; last4: string | null }

export interface ApyCheck {
  status: ApyStatus
  /** The user's age from KYC, or null when unknown */
  age: UserAge | null
  joiningAge: { min: number; max: number }
  infoUrl: string
}

export interface KisanCheck extends Omit<KisanAssessment, 'lastCredit'> {
  name: string
  yearlyPaise: number
  lastCredit: { on: string; amountPaise: number; account: BankAccountLabel | null } | null
}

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
  /** PM-KISAN: receiving, stopped, may qualify (farm land, no credit this year) or no farm land */
  kisan: KisanCheck
  /** Atal Pension Yojana: has it, can still join (18 to 40), outside the joining age, or unknown */
  apy: ApyCheck
}

export interface GovtBenefitsDeps {
  /** The user's age from identity; defaults to the internal identity API */
  ageOf?: (userId: string) => Promise<UserAge | null>
}

/** The user's age, or null if identity can't say (down, or no date of birth): the APY check then says UNKNOWN. */
async function safeAge(userId: string, deps: GovtBenefitsDeps): Promise<UserAge | null> {
  try {
    return await (deps.ageOf ?? ((id: string) => getUserAge(id, { as: 'accounts' })))(userId)
  } catch (err: any) {
    logger.warn('Benefits: age lookup failed; the pension check will say unknown', { status: err?.status ?? null })
    return null
  }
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

/** Manual "Farm / Agricultural land" title status -> land_records.ownership_type */
const manualOwnership = (title: unknown) => (typeof title === 'string' && /joint/i.test(title) ? 'joint' : 'unknown')

/** The user's active agricultural land: land records plus manually added farm land. */
async function farmParcels(pool: Pool, userId: string): Promise<FarmParcel[]> {
  const [records, manual] = await Promise.all([
    pool.query(
      `SELECT area_value, area_unit, district, state, ownership_type
         FROM land_records
        WHERE user_id = $1 AND is_active IS NOT FALSE
          AND (land_type ILIKE 'agri%' OR land_use ILIKE 'agri%')`,
      [userId],
    ),
    pool.query(
      `SELECT extra_fields->>'area_acres' AS acres, extra_fields->>'district' AS district,
              extra_fields->>'state' AS state, extra_fields->>'title_status' AS title
         FROM manual_assets
        WHERE user_id = $1 AND asset_category = 'AGRICULTURAL_LAND' AND is_active IS NOT FALSE`,
      [userId],
    ),
  ])
  const num = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  return [
    ...records.rows.map((r: any) => ({
      areaValue: num(r.area_value), areaUnit: r.area_unit ?? null,
      district: r.district ?? null, state: r.state ?? null, ownership: r.ownership_type ?? null,
    })),
    ...manual.rows.map((r: any) => ({
      areaValue: num(r.acres), areaUnit: 'acres',
      district: r.district ?? null, state: r.state ?? null, ownership: manualOwnership(r.title),
    })),
  ]
}

export async function getGovtBenefits(
  pool: Pool, userId: string, today = todayInIndia(), deps: GovtBenefitsDeps = {},
): Promise<GovtBenefits> {
  const [txns, accounts, history, kisanTxns, parcels, age] = await Promise.all([
    pool.query(
      `SELECT t.id, to_char(t.date, 'YYYY-MM-DD') AS d, t.type, t.amount, t.narration, t.account_id
         FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'DEBIT' AND t.amount > 0 AND t.amount <= $2 AND t.narration IS NOT NULL`,
      [userId, MAX_SCHEME_DEBIT],
    ),
    pool.query(`SELECT COUNT(*)::int AS n FROM asset_snapshots_aa WHERE user_id = $1 AND fi_type::text = 'DEPOSIT'`, [userId]),
    pool.query(`SELECT to_char(MIN(date), 'YYYY-MM-DD') AS d FROM transactions WHERE user_id = $1`, [userId]),
    pool.query(
      `SELECT t.id, to_char(t.date, 'YYYY-MM-DD') AS d, t.type, t.amount, t.narration, t.account_id
         FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'CREDIT' AND t.amount > 0 AND t.amount <= $2
          AND t.narration ILIKE '%' || $3 || '%'`,
      [userId, KISAN_FACTS.maxCredit, KISAN_SQL_HINT],
    ),
    farmParcels(pool, userId),
    safeAge(userId, deps),
  ])

  const toTxn = (r: any) => ({
    id: r.id, date: r.d, type: r.type, amount: Number(r.amount), narration: r.narration, accountId: r.account_id,
  })
  const detected = detectSchemes(txns.rows.map(toTxn), today)
  const kisan = assessKisan(kisanTxns.rows.map(toTxn), parcels, today)

  const accountIds = [...new Set([...detected.map(d => d.accountId), kisan.lastCredit?.accountId]
    .filter((x): x is string => !!x))]
  const accountById = new Map<string, BankAccountLabel>()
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
  const bankAccountsLinked: number = accounts.rows[0].n
  return {
    asOf: today,
    found,
    notFound: SCHEME_IDS.filter(s => !foundIds.has(s)).map(info),
    bankAccountsLinked,
    historyFrom: history.rows[0].d ?? null,
    kisan: {
      ...kisan,
      name: KISAN_FACTS.name,
      yearlyPaise: KISAN_FACTS.yearlyPaise,
      lastCredit: kisan.lastCredit && {
        on: kisan.lastCredit.on,
        amountPaise: kisan.lastCredit.amountPaise,
        account: kisan.lastCredit.accountId ? accountById.get(kisan.lastCredit.accountId) ?? null : null,
      },
    },
    apy: {
      status: assessApy(foundIds.has('APY'), bankAccountsLinked > 0, age),
      age,
      joiningAge: { min: APY_JOINING_AGE.min, max: APY_JOINING_AGE.max },
      infoUrl: APY_INFO_URL,
    },
  }
}
