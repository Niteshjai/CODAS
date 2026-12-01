// AssetMap operator CLI for institution organisations (until the staff console exists).
//
//   npm run org -- create --name "Acme Finance Ltd" --type nbfc --owner ops@acme.example --operator <you>
//   npm run org -- show <orgId>
//   npm run org -- approve <orgId> --operator <you> [--reason "KYC verified"]
//   npm run org -- suspend <orgId> --operator <you> --reason "..."
//   npm run org -- reinstate <orgId> --operator <you>
//   npm run org -- enable-production <orgId> --operator <you>
//   npm run org -- verify-audit <orgId>
//
// --operator identifies the AssetMap staff member in the audit log (a staff ID or username,
// not a personal email address).
import 'dotenv/config'
import { createOrganization, getOrganization, listMembers, ORG_TYPES, type OrgType } from '../tenancy/organizations.js'
import { setOrgStatus, enableProduction } from '../tenancy/platformOps.js'
import { withPlatformTenant, tenantContext } from '../tenancy/context.js'
import { verifyAuditChain } from '../audit/auditLog.js'
import { closeB2BPools } from '../db/tenantPool.js'
import { redis } from '../db/redis.js'

const [command, ...rest] = process.argv.slice(2)
const flags: Record<string, string> = {}
const positional: string[] = []
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { flags[rest[i].slice(2)] = rest[i + 1] ?? ''; i++ } else positional.push(rest[i])
}
const need = (name: string): string => {
  const v = flags[name]
  if (!v) throw new Error(`--${name} is required`)
  return v
}

async function main(): Promise<void> {
  switch (command) {
    case 'create': {
      const type = need('type') as OrgType
      if (!ORG_TYPES.includes(type)) throw new Error(`--type must be one of ${ORG_TYPES.join(', ')}`)
      const r = await createOrganization(
        { legalName: need('name'), displayName: flags['display-name'], orgType: type, ownerEmail: need('owner') },
        { type: 'platform_operator', id: need('operator') }
      )
      console.log(`Created organisation ${r.orgId} (pending review, sandbox enabled). Owner member ${r.ownerMemberId} invited.`)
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
    default:
      console.log('Usage: npm run org -- <create|show|approve|suspend|reinstate|enable-production|verify-audit> ... (see src/cli/org.ts)')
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
