import { b2bConfig } from '../config/b2bConfig.js'
import { tenantPool, platformPool } from '../db/tenantPool.js'
import { verifyAuditChain } from '../audit/auditLog.js'
import { withPlatformTenant, tenantContext } from '../tenancy/context.js'
import { listAuditedOrgIds } from '../tenancy/platformOps.js'
import { registerHealthCheck, type HealthCheck } from './checks.js'

// Org registry tables: RLS enabled but not forced, so platform operations can list them as the
// owner role (see migration 041). Every other b2b table must also FORCE row-level security.
export const RLS_UNFORCED_REGISTRY = new Set(['organizations', 'org_environments', 'audit_chain_heads', 'api_key_index', 'job_queue', 'job_org_cursor', 'vendors', 'key_rotation_runs', 'plans',
  'console_login_index', 'console_session_index', 'member_invite_index'])

export function tenantDbRoleCheck(): HealthCheck {
  const production = b2bConfig().production
  return {
    name: 'tenant_db_role',
    critical: production,
    description: 'The tenant connection uses a role that cannot bypass row-level security',
    run: async () => {
      const r = await tenantPool().query(
        `SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      )
      const { role, rolsuper, rolbypassrls } = r.rows[0]
      if (rolsuper || rolbypassrls) {
        const detail = `tenant connection role "${role}" bypasses row-level security` +
          (b2bConfig().tenantPoolIsFallback ? ' (B2B_APP_DATABASE_URL not set: using DATABASE_URL)' : '')
        return { status: production ? 'fail' : 'warn', detail }
      }
      const owns = await tenantPool().query(
        `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'b2b' AND tableowner = current_user`
      )
      if (owns.rows[0].n > 0) return { status: 'fail', detail: `role "${role}" owns b2b tables, so unforced RLS does not apply to it` }
      return { status: 'pass', detail: `role "${role}"` }
    },
  }
}

export function rlsCoverageCheck(): HealthCheck {
  return {
    name: 'rls_coverage',
    critical: true,
    description: 'Every b2b table has RLS enabled, forced (except the org registry), and at least one policy',
    run: async () => {
      const r = await tenantPool().query(`
        SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
               (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'b2b' AND p.tablename = c.relname)::int AS policies
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'b2b' AND c.relkind IN ('r', 'p')
         ORDER BY c.relname
      `)
      if (!r.rows.length) return { status: 'fail', detail: 'no tables in schema b2b (migrations 041+ not applied?)' }
      const problems: string[] = []
      for (const t of r.rows) {
        if (!t.enabled) problems.push(`${t.table}: RLS disabled`)
        else if (!t.forced && !RLS_UNFORCED_REGISTRY.has(t.table)) problems.push(`${t.table}: RLS not forced`)
        if (t.policies === 0) problems.push(`${t.table}: no policy`)
      }
      return problems.length
        ? { status: 'fail', detail: problems.join('; ') }
        : { status: 'pass', detail: `${r.rows.length} tables covered` }
    },
  }
}

export function auditChainCheck(lastN = 200): HealthCheck {
  return {
    name: 'audit_chain',
    critical: false,
    description: `The newest ${lastN} audit events of every organisation hash-verify`,
    run: async () => {
      // The platform pool reads the registry of chains; each chain is verified inside its own org
      await platformPool().query('SELECT 1')
      const orgIds = await listAuditedOrgIds()
      const broken: string[] = []
      for (const orgId of orgIds) {
        const v = await withPlatformTenant(tenantContext(orgId, 'sandbox'), c => verifyAuditChain(c, orgId, { lastN }))
        if (!v.ok) broken.push(`${orgId} at seq ${v.brokenAtSeq} (${v.reason})`)
      }
      return broken.length
        ? { status: 'fail', detail: `broken chains: ${broken.join('; ')}` }
        : { status: 'pass', detail: `${orgIds.length} chains verified` }
    },
  }
}

export function apiKeyStoreCheck(): HealthCheck {
  return {
    name: 'api_key_store',
    critical: true,
    description: 'The tenant role can resolve API keys (b2b.resolve_api_key)',
    run: async () => {
      // A syntactically valid id that cannot exist: exercises the grant and the function
      await tenantPool().query(`SELECT * FROM b2b.resolve_api_key('healthcheck00')`)
      return { status: 'pass' }
    },
  }
}

/**
 * The tenant role reaches nothing outside schema b2b: no consumer-app table (users, AA data,
 * canonical_assets, land records, ...) and no role it could switch to. This is what guarantees
 * that institution keys, sandbox ones above all, never touch AssetMap's own customers' data.
 */
export function tenantRoleConfinedCheck(): HealthCheck {
  return {
    name: 'tenant_role_confined',
    critical: true,
    description: 'The tenant role has no privileges outside schema b2b (except reading the migration tracker) and no role memberships',
    run: async () => {
      const who = await tenantPool().query(`SELECT current_user AS role, rolsuper FROM pg_roles WHERE rolname = current_user`)
      if (who.rows[0].rolsuper) return { status: 'warn', detail: `tenant connection is the superuser "${who.rows[0].role}": confinement cannot apply` }
      const r = await tenantPool().query(`
        SELECT n.nspname || '.' || c.relname AS t
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
           AND n.nspname NOT IN ('b2b', 'pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
           AND (has_any_column_privilege(current_user, c.oid, 'INSERT') OR has_any_column_privilege(current_user, c.oid, 'UPDATE')
             OR has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE')
             -- Read access is allowed only to the migration tracker (file names; db/roles/001 grants it)
             OR (has_any_column_privilege(current_user, c.oid, 'SELECT') AND (n.nspname, c.relname) <> ('public', '_migrations_tracker')))
         ORDER BY 1 LIMIT 10`)
      const m = await tenantPool().query(`
        SELECT r.rolname FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid
         WHERE am.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)`)
      const problems = [
        ...r.rows.map(x => `can access ${x.t}`),
        ...m.rows.map(x => `member of role ${x.rolname}`),
      ]
      return problems.length
        ? { status: 'fail', detail: problems.join('; ') }
        : { status: 'pass', detail: `role "${who.rows[0].role}" confined to schema b2b` }
    },
  }
}

/**
 * Field-encryption keys: every ciphertext's key id must be in the keyring (critical: otherwise
 * that data cannot be read); ciphertexts not on the active key mean a rotation is unfinished
 * (warn: run `npm run org -- reencrypt`). Walks every tenant, so it is a platform (CLI) check.
 */
export function encryptionKeysCheck(): HealthCheck {
  return {
    name: 'encryption_keys',
    critical: true,
    description: 'Every encrypted field uses a key in the keyring; reports fields not yet on the active key',
    run: async () => {
      const { keyUsage } = await import('../crypto/reencrypt.js')
      const { activeKeyProvider } = await import('../crypto/keyProviders.js')
      const provider = activeKeyProvider()
      const active = provider.activeKeyId()
      const totals = new Map<string, number>()
      for (const perKey of Object.values(await keyUsage())) for (const [kid, n] of Object.entries(perKey)) totals.set(kid, (totals.get(kid) ?? 0) + n)
      const unknown = [...totals.keys()].filter(kid => { try { provider.getKey(kid); return false } catch { return true } })
      if (unknown.length) return { status: 'fail', detail: `ciphertexts use keys missing from the keyring: ${unknown.join(', ')}` }
      const stale = [...totals].filter(([kid]) => kid !== active)
      const summary = [...totals].map(([k, n]) => `${k}:${n}`).join(' ') || 'no ciphertexts'
      return stale.length ? { status: 'warn', detail: `rotation unfinished (${summary}; active ${active})` } : { status: 'pass', detail: `${summary} (active ${active})` }
    },
  }
}

export function registerTenancyChecks(opts: { includePlatformChecks: boolean }): void {
  registerHealthCheck(tenantDbRoleCheck())
  registerHealthCheck(tenantRoleConfinedCheck())
  registerHealthCheck(rlsCoverageCheck())
  registerHealthCheck(apiKeyStoreCheck())
  if (opts.includePlatformChecks) {
    registerHealthCheck(auditChainCheck())
    registerHealthCheck(encryptionKeysCheck())
  }
}
