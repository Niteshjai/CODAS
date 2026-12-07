// Per-service database logins (microservices phase M7, migration 059).
//
// Migration 059 makes the NOLOGIN group roles svc_<service> complete. A service process connects as
// a LOGIN role that is a member of its group role: svc_<service>_login, created by an operator
// with `npm run db:service-logins` (never by a migration: no passwords in SQL files).
//
// Pure helpers plus one function that talks to a pg client passed in by the caller. No top-level
// side effects, safe to import from scripts, the supervisor and tests.
import { createHmac, createHash, pbkdf2Sync, randomBytes } from 'crypto';
import type { ClientBase } from 'pg';
import { SERVICES, type ServiceName } from './ownership';

export const MIN_PASSWORD_LENGTH = 16;

export const groupRoleName = (service: string): string => `svc_${service}`;
export const loginRoleName = (service: string): string => `svc_${service}_login`;
/** Env var that holds a service login's password, e.g. SVC_IDENTITY_DB_PASSWORD. */
export const passwordEnvVar = (service: string): string => `SVC_${service.toUpperCase()}_DB_PASSWORD`;

export function isServiceName(s: string): s is ServiceName {
  return (SERVICES as readonly string[]).includes(s);
}

/**
 * DATABASE_URL of a service login: same host, port, database and query as `baseUrl`, with the
 * service's login role and password. Throws on a URL that does not parse (the message never
 * contains the URL).
 */
export function serviceDatabaseUrl(baseUrl: string, service: string, password: string): string {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  u.username = loginRoleName(service);
  u.password = password;
  return u.toString();
}

/** Connection-string template for an operator: host, port and database of `baseUrl`, no password. */
export function serviceUrlTemplate(baseUrl: string, service: string): string {
  const u = new URL(baseUrl);
  u.username = loginRoleName(service);
  u.password = `\${${passwordEnvVar(service)}}`;
  // URL-encodes the braces and dollar sign; undo that so the template reads naturally
  return u.toString().replace(/%24/gi, '$').replace(/%7B/gi, '{').replace(/%7D/gi, '}');
}

/**
 * SCRAM-SHA-256 verifier for a password, the format Postgres stores in pg_authid. Sending the
 * verifier instead of the clear text keeps the password out of the server's statement log.
 */
export function scramVerifier(password: string, iterations = 4096): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

export type LoginAction = 'created' | 'updated';

/**
 * Creates or updates `svc_<service>_login`: LOGIN, member of svc_<service>, and none of
 * SUPERUSER / CREATEROLE / CREATEDB / BYPASSRLS / REPLICATION. Verifies the attributes afterwards.
 * `role` overrides the login name (tests use random temporary names).
 */
export async function ensureServiceLogin(
  client: ClientBase, service: ServiceName, password: string, role: string = loginRoleName(service),
): Promise<LoginAction> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`${passwordEnvVar(service)} must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const group = groupRoleName(service);
  const grp = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [group]);
  if (!grp.rowCount) throw new Error(`group role ${group} does not exist: apply migrations 055 and 059 first`);

  const verifier = scramVerifier(password);
  const attrs = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION INHERIT';
  const q = (s: string) => client.escapeIdentifier(s);
  const lit = (s: string) => client.escapeLiteral(s);
  const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount! > 0;
  let action: LoginAction;
  if (!exists) {
    await client.query(`CREATE ROLE ${q(role)} ${attrs} PASSWORD ${lit(verifier)} IN ROLE ${q(group)}`);
    action = 'created';
  } else {
    await client.query(`ALTER ROLE ${q(role)} ${attrs} PASSWORD ${lit(verifier)}`);
    // Membership: exactly its own group role, never another service's
    const members = await client.query(
      `SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
         JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1`, [role]);
    for (const { rolname } of members.rows as Array<{ rolname: string }>) {
      if (rolname !== group) await client.query(`REVOKE ${q(rolname)} FROM ${q(role)}`);
    }
    await client.query(`GRANT ${q(group)} TO ${q(role)}`);
    action = 'updated';
  }

  const check = await client.query(
    `SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
       FROM pg_roles WHERE rolname = $1`, [role]);
  const r = check.rows[0] as Record<string, boolean>;
  if (!r.rolcanlogin || r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.rolreplication) {
    throw new Error(`role ${role} has unexpected attributes after ${action}`);
  }
  return action;
}
