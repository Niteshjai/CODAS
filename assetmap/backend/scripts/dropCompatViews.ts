// Operator script: drop (or restore) the temporary public compatibility views (phase M7).
//
//   npm run db:drop-compat-views -- --dry-run     list what would be dropped, change nothing
//   npm run db:drop-compat-views -- --apply       drop them
//   npm run db:drop-compat-views -- --restore     recreate them exactly as migration 056 did
//   (--restore --dry-run previews the restore)
//
// Migration 056 moved every domain table into its owner's schema and left `public.<table>` behind
// as a security_invoker view so connections from the previous revision (search_path = public) keep
// working during a zero-downtime deploy. Migration 058 left `public.user_current_plan` (011) next
// to `commerce.user_current_plan` for the same reason. Dropping them in a numbered migration would
// break that guarantee whenever 056 and the drop shipped in the same deploy, so this is a step the
// operator runs once the release containing 056 has fully rolled out and no old revision is serving.
//
// A view is dropped only when
//   (a) its table exists in the owner's schema (so nothing reads a missing table), and
//   (b) migrations 056, 057 and 058 are recorded in public._migrations_tracker (checked once up
//       front: if any is missing the script refuses and drops nothing),
// and it is a view that looks like the compatibility view (security_invoker). Everything runs in one
// transaction with a short lock timeout, so a busy table makes it fail cleanly instead of queueing.
// Re-running is a no-op; --restore is the inverse, so it is reversible at any time.
// Needs an admin connection in DATABASE_URL (the owner of the tables, e.g. the migration owner).
import { Client, type ClientBase } from 'pg';
import { SERVICE_SCHEMAS, TABLE_OWNERS, schemaOfTable } from '../src/platform/ownership';

export const REQUIRED_MIGRATIONS = [
  '056_move_tables_to_service_schemas.sql',
  '057_user_erasure_saga.sql',
  '058_commerce_current_plan.sql',
];

export interface ViewRef { schema: string; table: string }

/** Tables created after 056 (they never had a compatibility view): later migrations add theirs here. */
const CREATED_AFTER_056 = new Set(['user_erasures', 'org_merchant_memory', 'digilocker_connections', 'waitlist_signups',
  'benefit_dismissals', 'benefit_events']);

/** Every table migration 056 left a compatibility view for, in 056's order (schema, then name). */
export function compatViewList(): ViewRef[] {
  const out: ViewRef[] = [];
  for (const schema of SERVICE_SCHEMAS) {
    const tables = Object.keys(TABLE_OWNERS).filter(t => schemaOfTable(t) === schema && !CREATED_AFTER_056.has(t)).sort();
    for (const table of tables) out.push({ schema, table });
  }
  return out;
}

export interface Item { view: string; action: 'drop' | 'create' | 'skip'; reason?: string }
export interface Report { items: Item[]; applied: boolean }

type Log = (line: string) => void;
const nolog: Log = () => undefined;

async function relkind(client: ClientBase, qualified: string): Promise<string | null> {
  const r = await client.query(
    `SELECT c.relkind FROM pg_class c WHERE c.oid = to_regclass($1)`, [qualified]);
  return r.rowCount ? (r.rows[0].relkind as string) : null;
}

async function isCompatView(client: ClientBase, qualified: string): Promise<boolean> {
  const r = await client.query(
    `SELECT coalesce('security_invoker=true' = ANY (c.reloptions), false) AS ok
       FROM pg_class c WHERE c.oid = to_regclass($1) AND c.relkind = 'v'`, [qualified]);
  return !!r.rowCount && r.rows[0].ok === true;
}

async function trackerMissing(client: ClientBase): Promise<string[]> {
  const t = await client.query(`SELECT to_regclass('public._migrations_tracker') AS t`);
  if (!t.rows[0].t) return [...REQUIRED_MIGRATIONS];
  const r = await client.query(
    'SELECT filename FROM public._migrations_tracker WHERE filename = ANY($1)', [REQUIRED_MIGRATIONS]);
  const have = new Set((r.rows as Array<{ filename: string }>).map(x => x.filename));
  return REQUIRED_MIGRATIONS.filter(f => !have.has(f));
}

/** The user_current_plan view of migration 011, with the tables schema-qualified. */
const USER_CURRENT_PLAN_SQL = `CREATE VIEW public.user_current_plan AS
SELECT
  u.id AS user_id,
  COALESCE(s.plan_id, 'free') AS plan_id,
  COALESCE(s.status, 'active') AS subscription_status,
  COALESCE(s.billing_cycle, 'monthly') AS billing_cycle,
  s.current_period_end,
  s.cancel_at_period_end,
  p.name AS plan_name,
  p.price_monthly_paise,
  p.limit_land_parcels,
  p.limit_networth_months,
  p.limit_pdf_reports_pm,
  p.limit_unclaimed_searches_py,
  p.limit_family_members,
  p.limit_will_allocations,
  p.limit_property_valuations_pm,
  p.limit_ai_messages_pm,
  p.limit_api_calls_pm
FROM identity.users u
LEFT JOIN commerce.user_subscriptions s ON s.user_id = u.id
  AND s.status IN ('active','trialing')
LEFT JOIN commerce.plans p ON p.id = COALESCE(s.plan_id, 'free')
WHERE p.id IS NOT NULL`;

const q = (c: ClientBase, s: string) => c.escapeIdentifier(s);

export async function dropCompatViews(
  client: ClientBase, opts: { apply: boolean }, log: Log = nolog,
): Promise<Report> {
  const missing = await trackerMissing(client);
  if (missing.length) {
    throw new Error(`refusing to drop anything: not recorded as applied in public._migrations_tracker: ${missing.join(', ')}`);
  }
  const items: Item[] = [];
  const doDrop = async (view: string, owned: string) => {
    if (opts.apply) await client.query(`DROP VIEW ${view}`);
    items.push({ view, action: 'drop' });
    log(`${opts.apply ? 'dropped' : 'would drop'} ${view} (table ${owned})`);
  };
  const skip = (view: string, reason: string) => {
    items.push({ view, action: 'skip', reason });
    log(`skip ${view}: ${reason}`);
  };

  if (opts.apply) {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '5s'`);
  }
  try {
    for (const { schema, table } of compatViewList()) {
      const view = `public.${table}`;
      const owned = `${schema}.${table}`;
      const kind = await relkind(client, view);
      if (kind === null) { skip(view, 'already gone'); continue; }
      if (kind !== 'v') { skip(view, 'not a view'); continue; }
      const real = await relkind(client, owned);
      if (real !== 'r' && real !== 'p') { skip(view, `${owned} does not exist`); continue; }
      if (!(await isCompatView(client, view))) { skip(view, 'not a security_invoker compatibility view'); continue; }
      await doDrop(view, owned);
    }
    // 058: public.user_current_plan (011) next to commerce.user_current_plan
    const ucp = 'public.user_current_plan';
    const kind = await relkind(client, ucp);
    if (kind === null) skip(ucp, 'already gone');
    else if (kind !== 'v') skip(ucp, 'not a view');
    else if ((await relkind(client, 'commerce.user_current_plan')) !== 'v') skip(ucp, 'commerce.user_current_plan does not exist');
    else await doDrop(ucp, 'commerce.user_current_plan');
    if (opts.apply) await client.query('COMMIT');
  } catch (err) {
    if (opts.apply) await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  return { items, applied: opts.apply };
}

/** Inverse of dropCompatViews: recreates the views the way migration 056 (and 011) did. */
export async function restoreCompatViews(
  client: ClientBase, opts: { apply: boolean }, log: Log = nolog,
): Promise<Report> {
  const items: Item[] = [];
  if (opts.apply) {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '5s'`);
  }
  try {
    for (const { schema, table } of compatViewList()) {
      const view = `public.${table}`;
      const owned = `${schema}.${table}`;
      const real = await relkind(client, owned);
      if (real !== 'r' && real !== 'p') { items.push({ view, action: 'skip', reason: `${owned} does not exist` }); log(`skip ${view}: ${owned} does not exist`); continue; }
      if ((await relkind(client, view)) !== null) { items.push({ view, action: 'skip', reason: 'already exists' }); log(`skip ${view}: already exists`); continue; }
      if (opts.apply) {
        await client.query(
          `CREATE VIEW public.${q(client, table)} WITH (security_invoker = true) AS SELECT * FROM ${q(client, schema)}.${q(client, table)}`);
        // The table's non-owner SELECT/INSERT/UPDATE/DELETE grants, as 056 copied them. Service
        // group roles are left out: 056 ran before they got table privileges, and through a
        // security_invoker view they would only ever reach their own schema's tables anyway.
        const grants = await client.query(
          `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee,
                  a.privilege_type
             FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = $1::regclass AND a.grantee <> c.relowner
              AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
              AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) NOT LIKE 'svc\\_%')`, [owned]);
        for (const g of grants.rows as Array<{ grantee: string; privilege_type: string }>) {
          await client.query(`GRANT ${g.privilege_type} ON public.${q(client, table)} TO ${g.grantee}`);
          await client.query(`GRANT USAGE ON SCHEMA ${q(client, schema)} TO ${g.grantee}`);
        }
      }
      items.push({ view, action: 'create' });
      log(`${opts.apply ? 'created' : 'would create'} ${view}`);
    }
    const ucp = 'public.user_current_plan';
    const have = (await relkind(client, ucp)) !== null;
    const ready = (await relkind(client, 'commerce.user_subscriptions')) === 'r' && (await relkind(client, 'identity.users')) === 'r';
    if (have) { items.push({ view: ucp, action: 'skip', reason: 'already exists' }); log(`skip ${ucp}: already exists`); }
    else if (!ready) { items.push({ view: ucp, action: 'skip', reason: 'tables missing' }); log(`skip ${ucp}: tables missing`); }
    else {
      if (opts.apply) await client.query(USER_CURRENT_PLAN_SQL);
      items.push({ view: ucp, action: 'create' });
      log(`${opts.apply ? 'created' : 'would create'} ${ucp}`);
    }
    if (opts.apply) await client.query('COMMIT');
  } catch (err) {
    if (opts.apply) await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  return { items, applied: opts.apply };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const restore = argv.includes('--restore');
  const apply = argv.includes('--apply');
  const dry = argv.includes('--dry-run');
  if ((restore && apply) || (!restore && apply === dry)) {
    console.error('usage: npm run db:drop-compat-views -- --dry-run | --apply | --restore [--dry-run]');
    return 2;
  }
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); return 1; }
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const run = restore ? restoreCompatViews : dropCompatViews;
    const doApply = restore ? !dry : apply;
    const rep = await run(client, { apply: doApply }, console.log);
    const n = (a: Item['action']) => rep.items.filter(i => i.action === a).length;
    const verb = restore ? 'create' : 'drop';
    console.log(`${doApply ? 'done' : 'dry run'}: ${n(verb)} to ${verb}, ${n('skip')} skipped`);
    return 0;
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().then(code => process.exit(code), err => { console.error((err as Error).message); process.exit(1); });
}
