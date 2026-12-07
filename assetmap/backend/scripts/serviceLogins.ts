// Operator script: create or update the per-service database login roles (phase M7).
//
//   npm run db:service-logins -- --print            connection-string templates, changes nothing
//   npm run db:service-logins -- --apply            create/update svc_<service>_login for each service
//   options: --services identity,accounts           only these services (default: all six)
//
// Run it with an admin connection in DATABASE_URL (a role allowed to CREATE ROLE, e.g. the migration
// owner) after migrations 055 and 059. Passwords come from the environment, one per service:
// SVC_IDENTITY_DB_PASSWORD, SVC_ACCOUNTS_DB_PASSWORD, ... (at least 16 characters). They are sent
// to Postgres as a SCRAM-SHA-256 verifier, so the clear text is not in the server log, and are
// never printed. Each login is LOGIN, member of svc_<service> only, and not SUPERUSER, CREATEROLE,
// CREATEDB, BYPASSRLS or REPLICATION. Re-running rotates the password. The all-in-one process keeps
// the existing owner login: these logins are for the split topology (SPLIT_SERVICE_DB_LOGINS=1,
// or one DATABASE_URL per container in production).
import { Client } from 'pg';
import { SERVICES, type ServiceName } from '../src/platform/ownership';
import {
  ensureServiceLogin, isServiceName, loginRoleName, passwordEnvVar, serviceUrlTemplate,
} from '../src/platform/serviceLogins';

function parseServices(argv: string[]): ServiceName[] {
  const i = argv.indexOf('--services');
  if (i < 0) return [...SERVICES];
  const wanted = (argv[i + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const bad = wanted.filter(s => !isServiceName(s));
  if (!wanted.length || bad.length) {
    throw new Error(`--services: unknown ${bad.join(', ') || '(empty)'} (valid: ${SERVICES.join(', ')})`);
  }
  return wanted as ServiceName[];
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const print = argv.includes('--print');
  if (apply === print) {
    console.error('usage: npm run db:service-logins -- --print | --apply [--services identity,accounts]');
    return 2;
  }
  const url = process.env.DATABASE_URL;
  if (!url) { console.error('DATABASE_URL is not set'); return 1; }
  const services = parseServices(argv);

  if (print) {
    for (const s of services) {
      console.log(`${s.padEnd(9)} ${serviceUrlTemplate(url, s)}   (password: ${passwordEnvVar(s)})`);
    }
    return 0;
  }

  const missing = services.filter(s => !process.env[passwordEnvVar(s)]);
  if (missing.length) {
    console.error(`missing password env vars: ${missing.map(passwordEnvVar).join(', ')}`);
    return 1;
  }
  const client = new Client({ connectionString: url });
  await client.connect();
  let failed = 0;
  try {
    for (const s of services) {
      try {
        await client.query('BEGIN');
        const action = await ensureServiceLogin(client, s, process.env[passwordEnvVar(s)]!);
        await client.query('COMMIT');
        console.log(`${loginRoleName(s)}: ${action}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        failed++;
        console.error(`${loginRoleName(s)}: FAILED ${(err as Error).message}`);
      }
    }
  } finally {
    await client.end();
  }
  return failed ? 1 : 0;
}

main().then(code => process.exit(code), err => { console.error((err as Error).message); process.exit(1); });
