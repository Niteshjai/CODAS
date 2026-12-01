// Organisation fixture for the console's browser smoke test (assetmap/frontend/e2e). Local or CI
// databases only (the harness refuses anything else).
//
//   npx tsx src/testing/e2eOrg.ts create    -> prints one line: E2E_ORG {"orgId","ownerEmail","inviteUrl"}
//   npx tsx src/testing/e2eOrg.ts destroy <orgId>
//
// The org is active with sandbox only, and named "Console Smoke …" so a leftover is recognisable.
import { randomBytes } from 'node:crypto'
import { closeSharedConnections } from './harness.js'
import { destroyTestOrgs } from './orgCleanup.js'
import { createOrganization } from '../tenancy/organizations.js'
import { setOrgStatus } from '../tenancy/platformOps.js'
import { withPlatformTenant, tenantContext } from '../tenancy/context.js'
import { issueInvite } from '../console/accounts.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2)
  if (cmd === 'create') {
    const ownerEmail = `smoke-${randomBytes(4).toString('hex')}@example.test`
    const { orgId, ownerMemberId } = await createOrganization(
      { legalName: `Console Smoke ${randomBytes(3).toString('hex')} Ltd`, orgType: 'nbfc', ownerEmail },
      { type: 'system', id: 'e2e-smoke' }, { seedSandbox: false },
    )
    await setOrgStatus(orgId, 'active', { operator: 'e2e-smoke' })
    const inv = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c =>
      issueInvite(c, orgId, ownerMemberId, null, { actorType: 'platform_operator', actorId: 'e2e-smoke' }))
    console.log(`E2E_ORG ${JSON.stringify({ orgId, ownerEmail, inviteUrl: inv.url })}`)
  } else if (cmd === 'destroy' && arg && UUID.test(arg)) {
    await destroyTestOrgs([arg])
    console.log(`E2E_ORG destroyed ${arg}`)
  } else {
    throw new Error('usage: e2eOrg.ts create | destroy <orgId>')
  }
}

main()
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
  .finally(() => closeSharedConnections())
