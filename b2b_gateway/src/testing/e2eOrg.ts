// Organisation fixture for the console's browser smoke test (assetmap/frontend/e2e). Local or CI
// databases only (the harness refuses anything else).
//
//   npx tsx src/testing/e2eOrg.ts create    -> prints one line: E2E_ORG {"orgId","ownerEmail","inviteUrl"}
//   npx tsx src/testing/e2eOrg.ts destroy <orgId>
//   npx tsx src/testing/e2eOrg.ts sample-pdf <file>   -> writes a synthetic digital PDF statement (no real data) for an upload test
//
// The org is active with sandbox only, and named "Console Smoke …" so a leftover is recognisable.
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { closeSharedConnections } from './harness.js'
import { destroyTestOrgs } from './orgCleanup.js'
import { createOrganization } from '../tenancy/organizations.js'
import { setOrgStatus } from '../tenancy/platformOps.js'
import { withPlatformTenant, tenantContext } from '../tenancy/context.js'
import { issueInvite } from '../console/accounts.js'
import { createCustomer } from '../customers/customers.js'
import { recordConsent } from '../consent/consents.js'
import { receiveStatement } from '../statements/service.js'
import { runNextJob } from '../packs/jobs.js'
import { generateStatement } from '../sandbox/statementFiles.js'
import { salariedPersona } from '../sandbox/statementPersonas.js'
import { useClassifier } from './statementClassifier.js'
import { platformPool } from '../db/tenantPool.js'
import { withTenant } from '../tenancy/context.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A consented sandbox customer and one analysed statement with a broken running balance (an integrity signal to review). */
async function seedStatement(orgId: string): Promise<{ customerId: string; statementId: string }> {
  const persona = salariedPersona('e2e')
  useClassifier(persona)
  const ctx = tenantContext(orgId, 'sandbox')
  const actor = { apiKeyId: null, systemId: 'e2e-smoke' }
  const customerId = await withTenant(ctx, async c => {
    const { customer } = await createCustomer(c, ctx, {}, actor)
    await recordConsent(c, ctx, customer.id, {
      purpose: 'bank_statement_analysis', dataScopes: ['statements'], collectedBy: 'institution_digital',
      grantedAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    } as never, actor)
    return customer.id
  })
  const rows = persona.script.rows.map((r, i) => (i === 9 ? { ...r, printedBalancePaise: 1_23_456_00 } : r))
  const g = await generateStatement({ seed: 'e2e', layout: 'zenith', kind: 'pdf', script: { openingPaise: persona.script.openingPaise, rows }, rowsPerPage: 25 })
  const { statementId } = await receiveStatement(ctx, customerId, { file: g.bytes, filename: g.filename, mimetype: g.contentType, password: null, applicationDate: null }, actor)
  const log = { info: () => {}, warn: () => {}, error: () => {} }
  while (await runNextJob('e2e-seed', log)) { /* parse, then analyse (classification, analysis, integrity) */ }
  const status = (await platformPool().query(`SELECT status FROM b2b.statements WHERE id = $1`, [statementId])).rows[0]?.status
  if (status !== 'analysed') throw new Error(`the seeded statement ended as ${status}`)
  return { customerId, statementId }
}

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
    const seeded = await seedStatement(orgId)
    console.log(`E2E_ORG ${JSON.stringify({ orgId, ownerEmail, inviteUrl: inv.url, ...seeded })}`)
  } else if (cmd === 'sample-pdf' && arg) {
    const g = await generateStatement({ seed: 'e2e-upload', layout: 'saffron', kind: 'pdf', rows: 30 })
    writeFileSync(arg, g.bytes)
    console.log(`E2E_ORG wrote ${g.bytes.length} bytes`)
  } else if (cmd === 'destroy' && arg && UUID.test(arg)) {
    await destroyTestOrgs([arg])
    console.log(`E2E_ORG destroyed ${arg}`)
  } else {
    throw new Error('usage: e2eOrg.ts create | destroy <orgId> | sample-pdf <file>')
  }
}

main()
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1 })
  .finally(() => closeSharedConnections())
