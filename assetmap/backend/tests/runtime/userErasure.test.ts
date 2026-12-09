// Account deletion saga (platform/erasure.ts, identity/userErasure.ts and the per-service erasers):
// real Postgres + Redis, a relay and the real subscriptions started in the test under unique
// consumer names. Skips the bus tests when Redis is not available.
import { describe, it, expect } from '../testFramework';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Pool } from 'pg';
import { pool, redis, useMemoryStore } from '../../src/db/connection';
import { startOutboxRelay, subscribe, EVENT_SERVICES } from '../../src/platform/events';
import {
  ERASURE_STAGES, ERASURE_SERVICES, eraserSubscription, type ErasureStep,
} from '../../src/platform/erasure';
import { EVENT_SUBSCRIPTIONS } from '../../src/runtime/catalog';
import type { SubscriptionSpec } from '../../src/platform/subscriptions';
import {
  requestUserErasure, runErasureInProcess, reconcileStalledErasures, getErasureStatus,
  isDeletionPending, isDeletionPendingForAadhaar, AccountDeletionPendingError,
} from '../../src/identity/userErasure';
import { issueTokenPair } from '../../src/services/tokenService';
import { sessionStore } from '../../src/services/sessionStore';
import { documentStore, setDocumentDriverForTests, createLocalDriverForTests } from '../../src/services/documentStore';
import * as accountsErasure from '../../src/accounts/userErasure';
import * as legacyErasure from '../../src/legacy/userErasure';
import * as familyErasure from '../../src/family/userErasure';
import * as commerceErasure from '../../src/commerce/userErasure';
import * as spendErasure from '../../src/spend/userErasure';

const redisUp = () => !useMemoryStore() && redis.status === 'ready';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RUN = `er${process.pid}${crypto.randomBytes(2).toString('hex')}`;
const SCHEMAS = ['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce'] as const;
const USER_COLS = ['user_id', 'primary_user_id', 'created_by_user_id', 'filed_by_user_id'];

const ERASERS: Record<string, readonly ErasureStep[]> = {
  accounts: accountsErasure.ERASE_STEPS, legacy: legacyErasure.ERASE_STEPS, family: familyErasure.ERASE_STEPS,
  commerce: commerceErasure.ERASE_STEPS, spend: spendErasure.ERASE_STEPS,
};

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 20000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(50);
  }
  return false;
}

// ─── fixtures: a row in a table, filled from the catalog ──────────────────────

interface Col { column_name: string; data_type: string; udt_name: string; is_nullable: string; column_default: string | null; character_maximum_length: number | null }
const colCache = new Map<string, Col[]>();

async function columnsOf(schema: string, table: string): Promise<Col[]> {
  const key = `${schema}.${table}`;
  if (!colCache.has(key)) {
    const r = await pool.query(
      `SELECT column_name, data_type, udt_name, is_nullable, column_default, character_maximum_length
         FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [schema, table]);
    colCache.set(key, r.rows);
  }
  return colCache.get(key)!;
}

async function valueFor(c: Col): Promise<unknown> {
  const rnd = crypto.randomBytes(3).toString('hex');
  switch (c.data_type) {
    case 'uuid': return crypto.randomUUID();
    case 'integer': case 'bigint': case 'smallint': case 'numeric': case 'real': case 'double precision': return 1;
    case 'boolean': return false;
    case 'date': return new Date().toISOString().slice(0, 10);
    case 'timestamp with time zone': case 'timestamp without time zone': return new Date().toISOString();
    case 'jsonb': case 'json': return '{}';
    case 'ARRAY': return '{}';
    case 'inet': return '127.0.0.1';
    case 'bytea': return Buffer.from('x');
    case 'USER-DEFINED': {
      const e = await pool.query('SELECT enumlabel FROM pg_enum WHERE enumtypid = $1::regtype ORDER BY enumsortorder LIMIT 1', [c.udt_name]);
      return e.rows[0]?.enumlabel;
    }
    default: return (`x${rnd}`).slice(0, c.character_maximum_length ?? 99);
  }
}


/** Values for columns with CHECK constraints (the catalog cannot guess them). */
const TABLE_DEFAULTS: Record<string, Record<string, unknown>> = {
  ancestral_search_results: { confidence_label: 'likely', user_status: 'pending_review', current_owner_type: 'unknown', match_type: 'exact' },
  ancestral_searches: { relationship: 'father', status: 'pending', search_method: 'offline_guide' },
  canonical_assets: { asset_class: 'OTHER' },
  classified_transactions: { classified_by: 'rule_engine', transaction_type: 'debit', category_group: 'expense' },
  family_activity_feed: { activity_type: 'goal_created' },
  family_goals: { goal_type: 'other', status: 'active' },
  family_vault_members: { status: 'active', relationship: 'other' },
  land_records: { source: 'manual', mutation_status: 'pending', ownership_type: 'self', title_status: 'clear' },
  land_sync_log: { status: 'success', trigger: 'manual' },
  loan_scorecards: { decision: 'APPROVE', loan_product: 'home_loan' },
  manual_assets: { valuation_method: 'self_assessed', asset_category: 'CASH' },
  nominee_update_batches: { status: 'pending' },
  nominee_update_tasks: { update_method: 'manual_branch', status: 'pending', institution_type: 'bank' },
  recovery_cases: { recovery_type: 'epf_balance', status: 'pending_agreement' },
  recovery_notifications: { channel: 'sms' },
  spend_insights: { insight_type: 'overspend', generated_by: 'template' },
  subscription_payments: { status: 'paid' },
  support_messages: { sender: 'user', body: 'hello' },
  support_tickets: { category: 'other', status: 'open', channel: 'chat' },
  user_alerts: { alert_type: 'balance_drop', severity: 'info' },
  user_documents: { category: 'other' },
  user_subscriptions: { billing_cycle: 'monthly', status: 'active' },
  will_allocations: { asset_type: 'other' },
  wills: { esign_status: 'not_signed', subscription_plan: 'basic', status: 'draft' },
};

/** Inserts one row; NOT NULL columns without a default are filled by type, `values` overrides. */
async function insertRow(schema: string, table: string, values: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const cols = await columnsOf(schema, table);
  const names: string[] = [];
  const params: unknown[] = [];
  const base = TABLE_DEFAULTS[table] ?? {};
  for (const c of cols) {
    let v: unknown;
    if (c.column_name in values) v = values[c.column_name];
    else if (c.column_name in base) v = base[c.column_name];
    else if (c.is_nullable === 'NO' && c.column_default === null) v = await valueFor(c);
    else continue;
    names.push(c.column_name);
    params.push(v);
  }
  const sql = names.length
    ? `INSERT INTO ${schema}.${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`
    : `INSERT INTO ${schema}.${table} DEFAULT VALUES RETURNING *`;
  try {
    return (await pool.query(sql, params)).rows[0];
  } catch (err) {
    throw new Error(`fixture insert into ${schema}.${table} failed: ${(err as Error).message}`);
  }
}

interface Fixture { userId: string; docKey: string; landId: string }

/** A user with rows in every service's tables, including every NO ACTION FK chain of the erasers. */
async function makeUser(): Promise<Fixture> {
  const u = await insertRow('identity', 'users', { aadhaar_hash: `h${crypto.randomBytes(8).toString('hex')}` });
  const uid: string = u.id;
  const own = { user_id: uid };

  // identity (erased last)
  await insertRow('identity', 'trusted_devices', own);
  await insertRow('identity', 'user_two_factor', own);
  await insertRow('identity', 'two_factor_backup_codes', own);
  await insertRow('identity', 'two_factor_audit_log', own);
  await insertRow('identity', 'pending_2fa_sessions', own);

  // accounts
  const consent = await insertRow('accounts', 'consents', own);
  await insertRow('accounts', 'asset_snapshots_aa', { ...own, consent_id: consent.id });
  const land = await insertRow('accounts', 'land_records', own);
  await insertRow('accounts', 'land_sync_log', { ...own, land_record_id: land.id });
  await insertRow('accounts', 'land_mutations', { ...own, land_record_id: land.id });
  const asset = await insertRow('accounts', 'canonical_assets', own);
  const manual = await insertRow('accounts', 'manual_assets', own);
  await insertRow('accounts', 'manual_asset_value_history', { ...own, asset_id: manual.id });
  await insertRow('accounts', 'user_alerts', own);
  await insertRow('accounts', 'net_worth_history', own);
  await insertRow('accounts', 'reports', own);

  // spend (references canonical_assets)
  await insertRow('spend', 'classified_transactions', { ...own, source_account_id: asset.id });
  await insertRow('spend', 'category_budgets', own);
  await insertRow('spend', 'spend_insights', own);

  // family (references canonical_assets)
  const search = await insertRow('family', 'ancestral_searches', own);
  await insertRow('family', 'ancestral_search_results', { ...own, search_id: search.id, canonical_asset_id: asset.id });
  const vault = await insertRow('family', 'family_vaults', { primary_user_id: uid });
  await insertRow('family', 'family_vault_members', { vault_id: vault.id, user_id: uid, primary_user_id: uid });
  const goal = await insertRow('family', 'family_goals', { vault_id: vault.id, created_by_user_id: uid });
  await insertRow('family', 'family_goal_contributions', { ...own, goal_id: goal.id });
  await insertRow('family', 'family_activity_feed', { ...own, vault_id: vault.id });

  // legacy
  const will = await insertRow('legacy', 'wills', own);
  const ben = await insertRow('legacy', 'will_beneficiaries', { ...own, will_id: will.id });
  await insertRow('legacy', 'will_allocations', { ...own, will_id: will.id, beneficiary_id: ben.id });
  const rcase = await insertRow('legacy', 'recovery_cases', own);
  await insertRow('legacy', 'recovery_notifications', { ...own, case_id: rcase.id });
  await insertRow('legacy', 'recovery_revenue', { ...own, case_id: rcase.id });
  const batch = await insertRow('legacy', 'nominee_update_batches', own);
  const task = await insertRow('legacy', 'nominee_update_tasks', { ...own, batch_id: batch.id });
  await insertRow('legacy', 'nominee_task_timeline', { ...own, task_id: task.id });
  const docKey = `erasure-test/${RUN}/${crypto.randomBytes(4).toString('hex')}`;
  await documentStore.put(docKey, Buffer.from('secret'));
  await insertRow('legacy', 'user_documents', { ...own, storage_key: docKey });
  await insertRow('legacy', 'digilocker_connections', own);

  // commerce
  const plan = (await pool.query('SELECT id FROM commerce.plans LIMIT 1')).rows[0];
  const sub = await insertRow('commerce', 'user_subscriptions', { ...own, plan_id: plan.id });
  await insertRow('commerce', 'subscription_payments', { ...own, subscription_id: sub.id });
  const card = await insertRow('commerce', 'loan_scorecards', own);
  const ticket = await insertRow('commerce', 'support_tickets', own);
  await insertRow('commerce', 'support_messages', { ticket_id: ticket.id });
  await insertRow('commerce', 'feature_usage', own);
  void card;
  return { userId: uid, docKey, landId: land.id };
}

/** Every table of every service schema with a user column, and the rows left for the user. */
async function remainingRows(userId: string): Promise<string[]> {
  const t = await pool.query(
    `SELECT table_schema, table_name, column_name FROM information_schema.columns
      WHERE table_schema = ANY($1) AND table_name <> 'user_erasures' AND (column_name = ANY($2) OR (table_schema = 'identity' AND table_name = 'users' AND column_name = 'id'))`,
    [[...SCHEMAS], USER_COLS]);
  const left: string[] = [];
  for (const r of t.rows) {
    const n = await pool.query(`SELECT count(*)::int AS n FROM ${r.table_schema}.${r.table_name} WHERE ${r.column_name} = $1`, [userId]);
    if (n.rows[0].n > 0) left.push(`${r.table_schema}.${r.table_name}.${r.column_name}=${n.rows[0].n}`);
  }
  return left;
}

async function purge(userIds: string[]) {
  for (const uid of userIds) {
    // a failed test can leave rows behind: delete the user, its FKs cascade or are cleaned by the erasers
    for (const mod of [spendErasure, familyErasure, legacyErasure, commerceErasure, accountsErasure]) {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await mod.eraseUserData(c, uid); await c.query('COMMIT'); } catch { await c.query('ROLLBACK').catch(() => undefined); } finally { c.release(); }
    }
    await pool.query('DELETE FROM identity.user_erasures WHERE user_id = $1', [uid]);
    await pool.query('DELETE FROM identity.users WHERE id = $1', [uid]).catch(() => undefined);
    for (const s of SCHEMAS) await pool.query(`DELETE FROM ${s}.outbox_events WHERE aggregate_id = $1`, [uid]).catch(() => undefined);
    await pool.query('DELETE FROM platform.audit_logs WHERE user_id = $1', [uid]).catch(() => undefined);
  }
}

// ─── bus harness ──────────────────────────────────────────────────────────────

interface Bus { stop: () => Promise<void> }

async function startBus(opts: { override?: Partial<Record<string, SubscriptionSpec>> } = {}): Promise<Bus> {
  const stops: Array<() => Promise<void>> = [];
  const groups: Array<[string, string]> = [];
  stops.push(startOutboxRelay(pool as Pool, [...EVENT_SERVICES], { intervalMs: 50, name: `${RUN}-relay` }));
  for (const service of EVENT_SERVICES) {
    const override = opts.override?.[service];
    const specs: SubscriptionSpec[] = [];
    if (override) specs.push(override);
    else for (const load of EVENT_SUBSCRIPTIONS[service]) { const l = await load(); specs.push(...(Array.isArray(l) ? l : [l])); }
    for (const spec of specs) {
      const consumer = `${spec.consumer}-${RUN}`;
      const own = { ...spec, consumer, minIdleMs: Math.min(spec.minIdleMs ?? 60000, 200), blockMs: 200 };
      stops.push(await subscribe(pool as Pool, own));
      for (const t of spec.types) groups.push([`events:${t}`, `${service}.${consumer}`]);
    }
  }
  return {
    stop: async () => {
      for (const s of stops) await s().catch(() => undefined);
      for (const [stream, group] of groups) await redis.xgroup('DESTROY', stream, group).catch(() => undefined);
      for (const s of SCHEMAS) await pool.query(`DELETE FROM ${s}.inbox_events WHERE consumer LIKE $1`, [`%-${RUN}`]).catch(() => undefined);
    },
  };
}

async function dropStreamEntries(userIds: string[]) {
  for (const stream of [
    'events:identity.user_erasure_requested', 'events:identity.user_deleted',
    ...ERASURE_SERVICES.flatMap((s) => [`events:${s}.user_data_erased`, `events:${s}.user_erasure_failed`]),
  ]) {
    const entries = await redis.xrange(stream, '-', '+').catch(() => []);
    for (const [id, raw] of entries) {
      const f: Record<string, string> = {};
      for (let i = 0; i + 1 < raw.length; i += 2) f[raw[i]] = raw[i + 1];
      if (userIds.includes(f.aggregateId)) await redis.xdel(stream, id).catch(() => undefined);
    }
  }
}

const completed = (userId: string) => async () => (await getErasureStatus(userId))?.completedAt != null;

export function registerUserErasureTests() {
  describe('identity: account deletion saga (static checks)', () => {
    it('stages follow the cross-service foreign keys of the live schema', async () => {
      const fks = await pool.query(
        `SELECT cn.nspname AS child_schema, c.relname AS child, pn.nspname AS parent_schema, p.relname AS parent
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
           JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
          WHERE k.contype = 'f' AND cn.nspname = ANY($1) AND pn.nspname = ANY($1) AND cn.nspname <> pn.nspname
            AND NOT (pn.nspname = 'identity' AND p.relname = 'users')`, [[...SCHEMAS]]);
      const stageOf = (svc: string) => ERASURE_STAGES.findIndex((s) => (s as readonly string[]).includes(svc));
      expect(fks.rows.length > 0).toBe(true); // ancestral_search_results and classified_transactions -> canonical_assets
      for (const f of fks.rows) {
        const child = stageOf(f.child_schema), parent = stageOf(f.parent_schema);
        if (child < 0 || parent < 0 || !(child < parent)) {
          throw new Error(`${f.child_schema}.${f.child} references ${f.parent_schema}.${f.parent} but its service does not erase in an earlier stage`);
        }
      }
      expect([...ERASURE_SERVICES].sort()).toEqual(EVENT_SERVICES.filter((s) => s !== 'identity').sort());
    });

    it('each eraser lists its tables child-first and covers every table with a user column', async () => {
      for (const [service, steps] of Object.entries(ERASERS)) {
        const order = steps.map((s) => s.table);
        const fks = await pool.query(
          `SELECT c.relname AS child, p.relname AS parent FROM pg_constraint k
             JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_namespace pn ON pn.oid = p.relnamespace
            WHERE k.contype = 'f' AND n.nspname = $1 AND pn.nspname = $1 AND k.confdeltype IN ('a', 'r')`, [service]);
        for (const f of fks.rows) {
          if (f.child === f.parent) continue; // self-reference: one statement deletes the user's rows together
          const ci = order.indexOf(f.child), pi = order.indexOf(f.parent);
          if (ci >= 0 && pi >= 0 && !(ci < pi)) throw new Error(`${service}: ${f.child} must be erased before ${f.parent}`);
        }
        const withUser = await pool.query(
          `SELECT DISTINCT c.table_name FROM information_schema.columns c
               JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
              WHERE c.table_schema = $1 AND c.column_name = ANY($2) AND t.table_type = 'BASE TABLE'`, [service, USER_COLS]);
        for (const r of withUser.rows) {
          // family_goals rows go with their vault (ON DELETE CASCADE), the rest must be listed
          if (!order.includes(r.table_name) && r.table_name !== 'family_goals') {
            throw new Error(`${service}.${r.table_name} has a user column but is not in the eraser`);
          }
        }
      }
    });
  });

  describe('identity: account deletion saga (bus)', () => {
    it('erases every service, then the user, and leaves other users alone', async () => {
      if (!redisUp()) return;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'erasure-docs-'));
      setDocumentDriverForTests(createLocalDriverForTests(tmp));
      const a = await makeUser();
      const b = await makeUser();
      const bus = await startBus();
      // The gateway owns public.b2b_user_consents: identity no longer deletes it (the gateway
      // consumes identity.user_erasure_requested itself, and sweeps rows of users that are gone)
      const consentsTable = !!(await pool.query(`SELECT to_regclass('public.b2b_user_consents') AS t`)).rows[0].t;
      if (consentsTable) await pool.query('INSERT INTO public.b2b_user_consents (user_id) VALUES ($1)', [a.userId]);
      try {
        expect((await remainingRows(a.userId)).length > 5).toBe(true);
        expect(await requestUserErasure(a.userId)).toBe('started');
        expect(await waitFor(completed(a.userId))).toBe(true);
        if (consentsTable) {
          expect((await pool.query('SELECT 1 FROM public.b2b_user_consents WHERE user_id = $1', [a.userId])).rowCount).toBe(1);
        }
        // the trigger the gateway consumes was published
        expect((await pool.query("SELECT 1 FROM identity.outbox_events WHERE aggregate_id = $1 AND event_type = 'identity.user_erasure_requested'", [a.userId])).rowCount! > 0).toBe(true);

        expect(await remainingRows(a.userId)).toEqual([]);
        expect((await pool.query('SELECT 1 FROM identity.users WHERE id = $1', [a.userId])).rowCount).toBe(0);
        // the document file went with its row
        let gone = false;
        try { await documentStore.get(a.docKey); } catch { gone = true; }
        expect(gone).toBe(true);
        const st = await getErasureStatus(a.userId);
        expect(st!.pending).toEqual([]);
        expect(st!.stage).toBe(ERASURE_STAGES.length);
        // events: completion published, audit entries written
        expect((await pool.query("SELECT 1 FROM identity.outbox_events WHERE aggregate_id = $1 AND event_type = 'identity.user_deleted'", [a.userId])).rowCount).toBe(1);
        const audit = await pool.query('SELECT action::text FROM platform.audit_logs WHERE user_id = $1', [a.userId]);
        const actions = audit.rows.map((r) => r.action);
        expect(actions).toContain('USER_DELETION_REQUESTED');
        expect(actions).toContain('USER_DATA_DELETED');

        // the other user is untouched
        expect((await remainingRows(b.userId)).length > 5).toBe(true);
        expect((await pool.query('SELECT 1 FROM identity.users WHERE id = $1', [b.userId])).rowCount).toBe(1);
        expect(await getErasureStatus(b.userId)).toBe(null);
        expect(await documentStore.get(b.docKey)).toEqual(Buffer.from('secret'));
      } finally {
        await bus.stop();
        if (consentsTable) await pool.query('DELETE FROM public.b2b_user_consents WHERE user_id = $1', [a.userId]);
        await purge([a.userId, b.userId]);
        await dropStreamEntries([a.userId, b.userId]);
        setDocumentDriverForTests(null);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('stage 2 (accounts) only runs once family and spend have erased', async () => {
      if (!redisUp()) return;
      const a = await makeUser();
      let ranWithDependentsLeft: string[] | null = null;
      const accounts = eraserSubscription({
        service: 'accounts', minIdleMs: 200,
        erase: async (client, userId) => {
          const left = await client.query(
            `SELECT (SELECT count(*) FROM family.ancestral_search_results WHERE user_id = $1)
                  + (SELECT count(*) FROM spend.classified_transactions WHERE user_id = $1) AS n`, [userId]);
          ranWithDependentsLeft = Number(left.rows[0].n) === 0 ? [] : ['dependents still present'];
          await accountsErasure.eraseUserData(client, userId);
        },
      });
      const bus = await startBus({ override: { accounts } });
      try {
        await requestUserErasure(a.userId);
        expect(await waitFor(completed(a.userId))).toBe(true);
        expect(ranWithDependentsLeft).toEqual([]);
        const maxStage1 = await pool.query(
          `SELECT max(occurred_at) AS t FROM (
             SELECT occurred_at FROM legacy.outbox_events WHERE aggregate_id = $1 AND event_type = 'legacy.user_data_erased'
             UNION ALL SELECT occurred_at FROM family.outbox_events WHERE aggregate_id = $1 AND event_type = 'family.user_data_erased'
             UNION ALL SELECT occurred_at FROM commerce.outbox_events WHERE aggregate_id = $1 AND event_type = 'commerce.user_data_erased'
             UNION ALL SELECT occurred_at FROM spend.outbox_events WHERE aggregate_id = $1 AND event_type = 'spend.user_data_erased') x`, [a.userId]);
        const acc = await pool.query("SELECT min(occurred_at) AS t FROM accounts.outbox_events WHERE aggregate_id = $1 AND event_type = 'accounts.user_data_erased'", [a.userId]);
        expect(new Date(acc.rows[0].t).getTime() >= new Date(maxStage1.rows[0].t).getTime()).toBe(true);
      } finally {
        await bus.stop();
        await purge([a.userId]);
        await dropStreamEntries([a.userId]);
      }
    });

    it('an eraser that fails is retried, the failure is recorded, and the saga completes', async () => {
      if (!redisUp()) return;
      const a = await makeUser();
      let calls = 0;
      const spend = eraserSubscription({
        service: 'spend', minIdleMs: 200, maxDeliveries: 10,
        erase: async (client, userId) => {
          calls++;
          if (calls <= 2) throw new Error(`boom for ${userId} account 1234567890123`);
          await spendErasure.eraseUserData(client, userId);
        },
      });
      const bus = await startBus({ override: { spend } });
      try {
        await requestUserErasure(a.userId);
        expect(await waitFor(completed(a.userId), 30000)).toBe(true);
        expect(calls >= 3).toBe(true);
        expect(await remainingRows(a.userId)).toEqual([]);
        const st = await getErasureStatus(a.userId);
        expect(st!.attempts >= 1).toBe(true);
        // the failure reason was recorded without the user id or the long number
        const failed = await pool.query("SELECT payload FROM spend.outbox_events WHERE aggregate_id = $1 AND event_type = 'spend.user_erasure_failed'", [a.userId]);
        expect(failed.rows.length >= 1).toBe(true);
        const reason = String(failed.rows[0].payload.reason);
        expect(reason).not.toContain(a.userId);
        expect(reason).not.toContain('1234567890123');
      } finally {
        await bus.stop();
        await purge([a.userId]);
        await dropStreamEntries([a.userId]);
      }
    });

    it('the reconciler republishes a stage whose events were lost', async () => {
      if (!redisUp()) return;
      const a = await makeUser();
      let bus: Bus | null = null;
      try {
        // Lose the request event before any relay publishes it (best effort: another running
        // backend's relay may win the race, then the saga simply completes without the reconciler)
        expect(await requestUserErasure(a.userId)).toBe('started');
        await pool.query("DELETE FROM identity.outbox_events WHERE aggregate_id = $1 AND published_at IS NULL", [a.userId]);
        await pool.query("UPDATE identity.user_erasures SET updated_at = now() - interval '1 hour' WHERE user_id = $1 AND completed_at IS NULL", [a.userId]);
        bus = await startBus();
        await reconcileStalledErasures(5 * 60 * 1000);
        expect(await waitFor(completed(a.userId))).toBe(true);
        expect(await remainingRows(a.userId)).toEqual([]);
      } finally {
        await bus?.stop();
        await purge([a.userId]);
        await dropStreamEntries([a.userId]);
      }
    });
  });

  describe('identity: account deletion request', () => {
    it('refuses login and token issue while pending, and revokes existing sessions', async () => {
      const a = await makeUser();
      try {
        const sessionId = crypto.randomUUID();
        await sessionStore.create(a.userId, sessionId, 'user', true);
        expect((await sessionStore.get(sessionId))?.userId).toBe(a.userId);
        await new Promise((r) => setTimeout(r, 5)); // authTime must be earlier than the revocation marker
        expect(await requestUserErasure(a.userId)).toBe('started');
        expect(await sessionStore.get(sessionId)).toBe(null);
        const row = await pool.query('SELECT deletion_requested_at FROM identity.users WHERE id = $1', [a.userId]);
        // a running backend may already have finished the saga, then the user is simply gone
        if (row.rows.length > 0) {
          expect(row.rows[0].deletion_requested_at != null).toBe(true);
          expect(await isDeletionPending(a.userId)).toBe(true);
          let refused = false;
          try { await issueTokenPair({} as any, a.userId, 'user', {} as any, true); } catch (e) { refused = e instanceof AccountDeletionPendingError; }
          expect(refused).toBe(true);
          // Sign-up again with the same Aadhaar is answered with a clear 409, not a unique-index 500
          const { aadhaar_hash } = (await pool.query('SELECT aadhaar_hash FROM identity.users WHERE id = $1', [a.userId])).rows[0];
          expect(await isDeletionPendingForAadhaar(aadhaar_hash)).toBe(true);
          expect(await isDeletionPendingForAadhaar(`${aadhaar_hash}-other`)).toBe(false);
        }
      } finally {
        await purge([a.userId]);
        await dropStreamEntries([a.userId]);
      }
    });

    it('a repeated request is a no-op while one is under way and once the user is gone', async () => {
      const a = await makeUser();
      try {
        expect(await requestUserErasure(a.userId)).toBe('started');
        expect(await requestUserErasure(a.userId)).toBe('already_in_progress');
        const events = await pool.query(
          "SELECT 1 FROM identity.outbox_events WHERE aggregate_id = $1 AND event_type = 'identity.user_erasure_requested'", [a.userId]);
        expect(events.rowCount).toBe(1);
        expect((await pool.query('SELECT 1 FROM identity.user_erasures WHERE user_id = $1', [a.userId])).rowCount).toBe(1);
        // finish it in this process (also exercises the no-Redis driver and duplicate handling)
        await runErasureInProcess(a.userId);
        await runErasureInProcess(a.userId);
        expect((await getErasureStatus(a.userId))?.completedAt != null).toBe(true);
        expect(await remainingRows(a.userId)).toEqual([]);
        expect(await requestUserErasure(a.userId)).toBe('not_found');
        expect(await requestUserErasure(crypto.randomUUID())).toBe('not_found');
      } finally {
        await purge([a.userId]);
        await dropStreamEntries([a.userId]);
      }
    });
  });
}
