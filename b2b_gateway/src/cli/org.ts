// AssetMap operator CLI for institution organisations (until the staff console exists).
//
//   npm run org -- create --name "Acme Finance Ltd" --type nbfc --owner ops@acme.example --operator <you>
//   npm run org -- show <orgId>
//   npm run org -- approve <orgId> --operator <you> [--reason "KYC verified"]
//   npm run org -- suspend <orgId> --operator <you> --reason "..."
//   npm run org -- reinstate <orgId> --operator <you>
//   npm run org -- enable-production <orgId> --operator <you>
//   npm run org -- verify-audit <orgId>
//   npm run org -- create-key <orgId> --env sandbox|production --name "CI" --scopes assets:read,estate:read
//                  --operator <you> [--signing] [--ip 203.0.113.0/24,198.51.100.7] [--days 365]
//   npm run org -- list-keys <orgId> --env sandbox|production
//   npm run org -- revoke-key <orgId> <keyId> --env ... --operator <you> [--reason "..."]
//   npm run org -- rotate-key <orgId> <keyId> --env ... --operator <you> [--overlap-hours 24]
//   npm run org -- set-limits <orgId> --env ... --operator <you> [--per-key 600] [--per-org 1200] [--daily 100000]
//   npm run org -- seed-sandbox <orgId> [--as-of 2026-11-30]     (re)generate the synthetic sandbox personas
//   npm run org -- set-retention <orgId> --env ... --operator <you> [--grace-days 0] [--on-consent-end delete|anonymise]
//                  [--result-days 365] [--webhook-log-days 90]
//   npm run org -- set-statement-settings <orgId> --env ... --operator <you> [--retention-days 30] [--allow-raw-narration true|false]
//                  [--confidence-threshold 0.8] [--ai-classification true|false] [--large-txn-rupees 200000|none]
//                  [--low-balance-rupees 5000|none] [--count-possible-own-transfers-as-income true|false]   (ADR 0014)
//   npm run org -- key-usage                                       ciphertexts per field-encryption key id
//   npm run org -- reencrypt --operator <you> [--dry-run]          move every ciphertext to the active key
//   npm run org -- export-audit <orgId> [--from <iso>] [--to <iso>] > audit.ndjson   (verified chain export)
//   npm run org -- console-invite <orgId> --operator <you> [--member <memberId>] [--send-email]
//                                    (enrolment link for the admin console; default: the first owner)
//   npm run org -- list-plans
//   npm run org -- set-plan <orgId> --env production --plan growth --operator <you> [--overrides '{"monthlyAssessments":20000}']
//   npm run org -- set-billing-profile <orgId> --legal-name "..." --state-code 27 [--gstin 27ABCDE1234F1Z5] [--address "..."] --operator <you>
//   npm run org -- statement <orgId> --env production [--month 2026-11] [--format json|csv]
//   npm run org -- invoice-draft <orgId> --month 2026-11          (DRAFT for CA review; not a tax invoice)
//
// --operator identifies the AssetMap staff member in the audit log (a staff ID or username,
// not a personal email address).
import 'dotenv/config'
import { createOrganization, getOrganization, listMembers, ORG_TYPES, type OrgType } from '../tenancy/organizations.js'
import { setOrgStatus, enableProduction, setRateLimitPolicy } from '../tenancy/platformOps.js'
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey } from '../auth/apiKeys.js'
import type { Environment } from '../tenancy/context.js'
import { withPlatformTenant, tenantContext } from '../tenancy/context.js'
import { verifyAuditChain } from '../audit/auditLog.js'
import { closeB2BPools } from '../db/tenantPool.js'
import { redis } from '../db/redis.js'
import { initKeyProvider } from '../crypto/keyProviders.js'
import { keyUsage, reencryptAll } from '../crypto/reencrypt.js'
import { setRetentionPolicy } from '../privacy/retention.js'
import { setStatementSettings } from '../statements/store.js'
import { exportAuditEvents } from '../audit/export.js'
import { issueInvite, sendInviteEmail } from '../console/accounts.js'
import { listPlans, setOrgPlan } from '../billing/plans.js'
import { buildStatement, statementCsv } from '../billing/statement.js'
import { getBillingProfile, invoiceGenerator, setBillingProfile, supplierFromEnv } from '../billing/invoice.js'
import { istMonth } from '../billing/meter.js'

const [command, ...rest] = process.argv.slice(2)
const flags: Record<string, string> = {}
const positional: string[] = []
const BOOLEAN_FLAGS = new Set(['signing', 'dry-run', 'send-email'])
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const name = rest[i].slice(2)
    if (BOOLEAN_FLAGS.has(name)) flags[name] = 'true'
    else { flags[name] = rest[i + 1] ?? ''; i++ }
  } else positional.push(rest[i])
}
const env = (): Environment => {
  const e = need('env')
  if (e !== 'sandbox' && e !== 'production') throw new Error('--env must be sandbox or production')
  return e
}
const num = (name: string): number | null => (flags[name] ? Number(flags[name]) : null)
const need = (name: string): string => {
  const v = flags[name]
  if (!v) throw new Error(`--${name} is required`)
  return v
}

async function main(): Promise<void> {
  await initKeyProvider()
  switch (command) {
    case 'create': {
      const type = need('type') as OrgType
      if (!ORG_TYPES.includes(type)) throw new Error(`--type must be one of ${ORG_TYPES.join(', ')}`)
      const r = await createOrganization(
        { legalName: need('name'), displayName: flags['display-name'], orgType: type, ownerEmail: need('owner') },
        { type: 'platform_operator', id: need('operator') }
      )
      console.log(`Created organisation ${r.orgId} (pending review, sandbox enabled). Owner member ${r.ownerMemberId} invited.`)
      console.log(r.sandboxSeeded ? 'Sandbox seeded with synthetic personas.' : 'Sandbox NOT seeded: run seed-sandbox for this org.')
      return
    }
    case 'show': {
      const orgId = positional[0]
      const org = await getOrganization(orgId)
      if (!org) throw new Error('Organisation not found')
      console.log(JSON.stringify({ ...org, members: (await listMembers(orgId)).map(m => ({ id: m.id, role: m.role, status: m.status })) }, null, 2))
      return
    }
    case 'approve':
    case 'reinstate':
      await setOrgStatus(positional[0], 'active', { operator: need('operator'), reason: flags.reason })
      console.log(`Organisation ${positional[0]} is active.`)
      return
    case 'suspend':
      await setOrgStatus(positional[0], 'suspended', { operator: need('operator'), reason: need('reason') })
      console.log(`Organisation ${positional[0]} is suspended. API access stopped immediately.`)
      return
    case 'enable-production':
      await enableProduction(positional[0], { operator: need('operator') })
      console.log(`Production enabled for ${positional[0]}.`)
      return
    case 'verify-audit': {
      const orgId = positional[0]
      const v = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => verifyAuditChain(c, orgId))
      console.log(v.ok ? `Audit chain OK: ${v.checked} events, last seq ${v.lastSeq}.` : `AUDIT CHAIN BROKEN at seq ${v.brokenAtSeq}: ${v.reason}`)
      if (!v.ok) process.exitCode = 1
      return
    }
    case 'create-key': {
      const k = await createApiKey(tenantContext(positional[0], env()), {
        name: need('name'), scopes: need('scopes').split(','), signingRequired: flags.signing === 'true',
        ipAllowlist: flags.ip ? flags.ip.split(',') : [], expiresInDays: num('days') ?? undefined,
      }, { type: 'platform_operator', id: need('operator') })
      console.log(`API key ${k.id} (${k.prefix}), scopes ${k.scopes.join(', ')}, expires ${k.expiresAt}.`)
      console.log('Hand this to the institution over a secure channel. It is shown ONCE and cannot be recovered:')
      console.log(`  API key:        ${k.apiKey}`)
      if (k.signingSecret) console.log(`  Signing secret: ${k.signingSecret}`)
      return
    }
    case 'list-keys':
      console.log(JSON.stringify(await listApiKeys(tenantContext(positional[0], env())), null, 2))
      return
    case 'revoke-key':
      await revokeApiKey(tenantContext(positional[0], env()), positional[1], flags.reason, { type: 'platform_operator', id: need('operator') })
      console.log(`Key ${positional[1]} revoked. It stops working on the next request.`)
      return
    case 'rotate-key': {
      const k = await rotateApiKey(tenantContext(positional[0], env()), positional[1], { overlapHours: num('overlap-hours') ?? undefined }, { type: 'platform_operator', id: need('operator') })
      console.log(`New key ${k.id} (${k.prefix}). The old key works until ${k.oldKeyExpiresAt}. Shown ONCE:`)
      console.log(`  API key:        ${k.apiKey}`)
      if (k.signingSecret) console.log(`  Signing secret: ${k.signingSecret}`)
      return
    }
    case 'set-limits':
      await setRateLimitPolicy(positional[0], env(), { perKeyPerMinute: num('per-key'), perOrgPerMinute: num('per-org'), dailyQuota: num('daily') }, { operator: need('operator') })
      console.log('Limits updated.')
      return
    case 'seed-sandbox': {
      const { seedSandbox } = await import('../sandbox/seed.js')
      const r = await seedSandbox(positional[0], { asOf: flags['as-of'] || undefined })
      console.log(`Sandbox of ${positional[0]} seeded as of ${r.asOf} (${r.seedVersion}):`)
      for (const c of r.customers) console.log(`  ${c.personaId.padEnd(30)} ${c.customerId}${c.ingested ? `  ${c.ingested.accounts} accounts, ${c.ingested.transactions} transactions` : ''}`)
      return
    }
    case 'set-retention': {
      const p = await setRetentionPolicy(positional[0], env(), {
        postConsentGraceDays: num('grace-days') ?? undefined, onConsentEnd: (flags['on-consent-end'] as 'delete' | 'anonymise' | undefined) || undefined,
        resultRetentionDays: num('result-days') ?? undefined, webhookLogRetentionDays: num('webhook-log-days') ?? undefined,
      }, { operator: need('operator') })
      console.log(JSON.stringify(p, null, 2))
      return
    }
    case 'set-statement-settings': {
      const bool = (name: string): boolean | undefined => (flags[name] === undefined ? undefined : flags[name] === 'true')
      const large = flags['large-txn-rupees']
      const low = flags['low-balance-rupees']
      const s = await setStatementSettings(positional[0], env(), {
        retentionDays: num('retention-days') ?? undefined, allowRawNarration: bool('allow-raw-narration'), parseConfidenceThreshold: num('confidence-threshold') ?? undefined,
        aiClassificationEnabled: bool('ai-classification'),
        largeTxnThresholdPaise: large === undefined ? undefined : large === 'none' ? null : Math.round(Number(large) * 100),
        lowBalanceThresholdPaise: low === undefined ? undefined : low === 'none' ? null : Math.round(Number(low) * 100),
        countPossibleOwnTransfersAsIncome: bool('count-possible-own-transfers-as-income'),
      }, { operator: need('operator') })
      console.log(JSON.stringify(s, null, 2))
      return
    }
    case 'key-usage':
      console.log(JSON.stringify(await keyUsage(), null, 2))
      return
    case 'reencrypt': {
      const r = await reencryptAll({ operator: need('operator'), dryRun: flags['dry-run'] === 'true' })
      console.log(`${flags['dry-run'] === 'true' ? 'Would re-encrypt' : 'Re-encrypted'} to key ${r.target}:`, JSON.stringify(r.reencrypted))
      console.log('Ciphertexts per key now:', JSON.stringify(r.remaining))
      return
    }
    case 'console-invite': {
      const orgId = positional[0]
      const members = await listMembers(orgId)
      const target = flags.member ? members.find(m => m.id === flags.member) : members.find(m => m.role === 'owner' && m.status !== 'disabled')
      if (!target) throw new Error(flags.member ? 'Member not found in this organisation' : 'No owner to invite: pass --member')
      const operator = need('operator')
      const inv = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => issueInvite(c, orgId, target.id, null, { actorType: 'platform_operator', actorId: operator }))
      const emailed = flags['send-email'] !== undefined ? await sendInviteEmail(orgId, target.id, inv.url) : false
      console.log(JSON.stringify({ memberId: target.id, role: target.role, expiresAt: inv.expiresAt, emailed }, null, 2))
      // The link is a credential until used: give it to the member directly, never in a ticket or chat log
      console.log(`Enrolment link (single use, 72 h):
${inv.url}`)
      return
    }
    case 'list-plans':
      console.log(JSON.stringify(await withPlatformTenant(tenantContext(positional[0] ?? '00000000-0000-4000-8000-000000000000', 'sandbox'), c => listPlans(c)), null, 2))
      return
    case 'set-plan': {
      const overrides = flags.overrides ? JSON.parse(flags.overrides) as Record<string, unknown> : {}
      console.log(JSON.stringify(await setOrgPlan(positional[0], env(), need('plan'), overrides, { operator: need('operator') }), null, 2))
      return
    }
    case 'set-billing-profile':
      console.log(JSON.stringify(await setBillingProfile(positional[0], {
        legalName: need('legal-name'), stateCode: need('state-code'), gstin: flags.gstin || null, address: flags.address || null,
      }, { operator: need('operator') }), null, 2))
      return
    case 'statement': {
      const ctx = tenantContext(positional[0], env())
      const s = await withPlatformTenant(ctx, c => buildStatement(c, ctx, flags.month || istMonth()))
      process.stdout.write(flags.format === 'csv' ? statementCsv(s) : `${JSON.stringify(s, null, 2)}\n`)
      return
    }
    case 'invoice-draft': {
      const orgId = positional[0]
      const ctx = tenantContext(orgId, 'production')
      const draft = await withPlatformTenant(ctx, async c => invoiceGenerator().generate({
        statement: await buildStatement(c, ctx, need('month')), recipient: await getBillingProfile(c, orgId), supplier: supplierFromEnv(),
      }))
      console.log(JSON.stringify(draft, null, 2))
      return
    }
    case 'export-audit': {
      const orgId = positional[0]
      process.stdout.write(await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => exportAuditEvents(c, orgId, { from: flags.from || undefined, to: flags.to || undefined })))
      return
    }
    default:
      console.log('Usage: npm run org -- <create|show|approve|suspend|reinstate|enable-production|verify-audit|create-key|list-keys|revoke-key|rotate-key|set-limits|seed-sandbox|set-retention|set-statement-settings|key-usage|reencrypt|export-audit|console-invite|list-plans|set-plan|set-billing-profile|statement|invoice-draft> ... (see src/cli/org.ts)')
      process.exitCode = command ? 1 : 0
  }
}

try {
  await main()
} catch (err) {
  console.error(`Error: ${(err as Error).message}`)
  process.exitCode = 1
} finally {
  await closeB2BPools()
  redis.disconnect()
}
