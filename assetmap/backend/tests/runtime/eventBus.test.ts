import { describe, it, expect } from '../testFramework';
import crypto from 'crypto';
import { pool, redis, useMemoryStore } from '../../src/db/connection';
import { publishEvent, startOutboxRelay, subscribe, type BusEvent } from '../../src/platform/events';

const redisUp = () => !useMemoryStore() && redis.status === 'ready';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RUN = `t${process.pid}${crypto.randomBytes(3).toString('hex')}`;
const SVC = 'spend' as const;
const typeOf = (n: string) => `${SVC}.${RUN}_${n}`;

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(25);
  }
  return false;
}

async function tx<T>(fn: (c: import('pg').PoolClient) => Promise<T>, commit = true): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const v = await fn(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return v;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

const outboxRows = (type: string) => pool.query(`SELECT * FROM ${SVC}.outbox_events WHERE event_type = $1`, [type]).then((r) => r.rows);

async function cleanup(types: string[], consumers: string[] = []) {
  for (const t of types) {
    await pool.query(`DELETE FROM ${SVC}.outbox_events WHERE event_type = $1`, [t]);
    await pool.query(`DELETE FROM ${SVC}.inbox_events WHERE event_type = $1`, [t]);
    await redis.del(`events:${t}`);
  }
  for (const c of consumers) await pool.query(`DELETE FROM ${SVC}.inbox_events WHERE consumer = $1`, [c]);
}

async function dlqEntriesFor(types: string[]): Promise<Array<Record<string, string>>> {
  const entries = await redis.xrange('events:dlq', '-', '+');
  const out: Array<Record<string, string>> = [];
  for (const [id, raw] of entries) {
    const f: Record<string, string> = { _id: id };
    for (let i = 0; i + 1 < raw.length; i += 2) f[raw[i]] = raw[i + 1];
    if (types.includes(f.type)) out.push(f);
  }
  return out;
}

export function registerEventBusTests() {
  describe('platform: event bus (outbox, relay, inbox)', () => {
    it('an event commits with the transaction and is gone on rollback', async () => {
      const t = typeOf('tx');
      try {
        await tx((c) => publishEvent(c, SVC, { type: t, aggregateId: 'u1', payload: { userId: 'u1' } }), true);
        expect((await outboxRows(t)).length).toBe(1);
        await tx((c) => publishEvent(c, SVC, { type: t, payload: {} }), false);
        expect((await outboxRows(t)).length).toBe(1);
      } finally { await cleanup([t]); }
    });

    it('a service may only publish its own events, with a valid type', async () => {
      const c = { query: async () => { throw new Error('must not be called'); } };
      let msg = '';
      try { await publishEvent(c as any, 'spend', { type: 'identity.user_deleted' }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain('may not publish');
      msg = '';
      try { await publishEvent(c as any, 'spend', { type: 'spend' }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain('Invalid event type');
      msg = '';
      try { await publishEvent(c as any, 'billing' as any, { type: 'billing.x' }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain('Unknown event service');
    });

    it('rejects PII keys, 9+ digit runs and oversized payloads before inserting', async () => {
      const c = { query: async () => { throw new Error('must not be called'); } };
      const bad: Array<Record<string, unknown>> = [
        { aadhaar: 'x' }, { PAN: 'x' }, { user_mobile: 'x' }, { phoneNumber: 'x' }, { Email: 'x' },
        { full_name: 'x' }, { account_number: 'x' }, { nested: { deep: [{ narration: 'x' }] } }, { homeAddress: 'x' },
        { note: 'call 9876543210 now' }, { list: ['123456789'] },
        { blob: 'a'.repeat(17 * 1024) },
      ];
      for (const payload of bad) {
        let threw = false;
        try { await publishEvent(c as any, 'spend', { type: 'spend.x', payload }); } catch { threw = true; }
        expect(threw).toBe(true);
      }
      // ids, uuids (which may hold long digit runs) and short numbers are fine
      let ok = false;
      const c2 = { query: async () => { ok = true; return { rows: [{ id: 'e' }] }; } };
      await publishEvent(c2 as any, 'spend', {
        type: 'spend.x', aggregateId: '123456789012'.slice(0, 5),
        payload: { userId: '11111111-2222-3333-4444-123456789012', count: 12345678901, ok: true, tags: ['a'] },
      });
      expect(ok).toBe(true);
    });

    it('the relay publishes to the stream and marks the row published', async () => {
      if (!redisUp()) return;
      const t = typeOf('relay');
      const stop = startOutboxRelay(pool, [SVC], { intervalMs: 50, name: `${RUN}-a` });
      try {
        const id = await tx((c) => publishEvent(c, SVC, { type: t, aggregateId: 'agg1', payload: { assetId: 'a1' } }));
        expect(await waitFor(async () => (await outboxRows(t))[0]?.published_at != null)).toBe(true);
        const entries = await redis.xrange(`events:${t}`, '-', '+');
        expect(entries.length).toBe(1);
        const raw = entries[0][1];
        const f: Record<string, string> = {};
        for (let i = 0; i < raw.length; i += 2) f[raw[i]] = raw[i + 1];
        expect(f.id).toBe(id);
        expect(f.type).toBe(t);
        expect(f.aggregateId).toBe('agg1');
        expect(f.producer).toBe(SVC);
        expect(JSON.parse(f.payload)).toEqual({ assetId: 'a1' });
      } finally { await stop(); await cleanup([t]); }
    });

    it('starting a relay twice under one name returns the running one; two replicas do not double-publish', async () => {
      if (!redisUp()) return;
      const t = typeOf('dup');
      const s1 = startOutboxRelay(pool, [SVC], { intervalMs: 20, batch: 5, name: `${RUN}-b1` });
      const s1b = startOutboxRelay(pool, [SVC], { intervalMs: 20, name: `${RUN}-b1` });
      expect(s1b).toBe(s1);
      const s2 = startOutboxRelay(pool, [SVC], { intervalMs: 20, batch: 5, name: `${RUN}-b2` });
      try {
        await tx(async (c) => { for (let i = 0; i < 40; i++) await publishEvent(c, SVC, { type: t, aggregateId: String(i) }); });
        expect(await waitFor(async () => (await outboxRows(t)).every((r) => r.published_at != null))).toBe(true);
        expect(await redis.xlen(`events:${t}`)).toBe(40);
      } finally { await s1(); await s2(); await cleanup([t]); }
    });

    it('a Redis failure keeps the event unpublished and records the error', async () => {
      const t = typeOf('fail');
      const broken = { xadd: async () => { throw new Error('redis down'); } };
      const stop = startOutboxRelay(pool, [SVC], { intervalMs: 20, redis: broken as any, name: `${RUN}-c` });
      try {
        await tx((c) => publishEvent(c, SVC, { type: t }));
        expect(await waitFor(async () => ((await outboxRows(t))[0]?.attempts ?? 0) >= 1)).toBe(true);
        const row = (await outboxRows(t))[0];
        expect(row.published_at).toBe(null);
        expect(row.last_error).toContain('redis down');
      } finally { await stop(); await cleanup([t]); }
    });

    it('the consumer handles an event once even when it is delivered twice', async () => {
      if (!redisUp()) return;
      const t = typeOf('dedupe');
      const consumer = `${RUN}_dedupe`;
      const seen: BusEvent[] = [];
      const stopRelay = startOutboxRelay(pool, [SVC], { intervalMs: 20, name: `${RUN}-d` });
      const stop = await subscribe(pool, { service: SVC, consumer, types: [t], blockMs: 100, handler: async (e) => { seen.push(e); } });
      try {
        const id = await tx((c) => publishEvent(c, SVC, { type: t, payload: { k: 1 } }));
        expect(await waitFor(() => seen.length === 1)).toBe(true);
        // Same event delivered again (a duplicate in the stream)
        const [, raw] = (await redis.xrange(`events:${t}`, '-', '+'))[0];
        await redis.xadd(`events:${t}`, '*', ...raw);
        await sleep(400);
        expect(seen.length).toBe(1);
        expect(seen[0].id).toBe(id);
        expect(seen[0].payload).toEqual({ k: 1 });
        const pending = await redis.xpending(`events:${t}`, `${SVC}.${consumer}`);
        expect(Number(pending[0])).toBe(0);
      } finally {
        await stop(); await stopRelay();
        await redis.xgroup('DESTROY', `events:${t}`, `${SVC}.${consumer}`).catch(() => undefined);
        await cleanup([t], [consumer]);
      }
    });

    it('a failing handler leaves the message unacked and a redelivery succeeds', async () => {
      if (!redisUp()) return;
      const t = typeOf('retry');
      const consumer = `${RUN}_retry`;
      let calls = 0;
      const stopRelay = startOutboxRelay(pool, [SVC], { intervalMs: 20, name: `${RUN}-e` });
      const stop = await subscribe(pool, {
        service: SVC, consumer, types: [t], blockMs: 100, minIdleMs: 100, reclaimEveryMs: 100,
        handler: async () => { calls++; if (calls === 1) throw new Error('boom'); },
      });
      try {
        await tx((c) => publishEvent(c, SVC, { type: t }));
        expect(await waitFor(() => calls >= 1)).toBe(true);
        // after the failure the inbox has no row (rolled back)
        const inboxAfterFail = await pool.query(`SELECT 1 FROM ${SVC}.inbox_events WHERE consumer = $1`, [consumer]);
        if (calls === 1) expect(inboxAfterFail.rowCount).toBe(0);
        expect(await waitFor(async () => (await pool.query(`SELECT 1 FROM ${SVC}.inbox_events WHERE consumer = $1`, [consumer])).rowCount === 1)).toBe(true);
        expect(calls).toBe(2);
        expect(await waitFor(async () => Number((await redis.xpending(`events:${t}`, `${SVC}.${consumer}`))[0]) === 0)).toBe(true);
      } finally {
        await stop(); await stopRelay();
        await redis.xgroup('DESTROY', `events:${t}`, `${SVC}.${consumer}`).catch(() => undefined);
        await cleanup([t], [consumer]);
      }
    });

    it('moves a message to the DLQ after maxDeliveries, and handler writes roll back with the inbox row', async () => {
      if (!redisUp()) return;
      const t = typeOf('dlq');
      const consumer = `${RUN}_dlq`;
      let calls = 0;
      const marker = `${RUN}-marker`;
      const stopRelay = startOutboxRelay(pool, [SVC], { intervalMs: 20, name: `${RUN}-f` });
      const stop = await subscribe(pool, {
        service: SVC, consumer, types: [t], blockMs: 100, minIdleMs: 50, reclaimEveryMs: 50, maxDeliveries: 3,
        handler: async (_e, client) => {
          calls++;
          // a write by the handler, in the same transaction as the inbox row
          await client.query(`INSERT INTO ${SVC}.outbox_events (event_type, payload) VALUES ($1, '{}')`, [`${SVC}.${marker}`]);
          throw new Error('always fails');
        },
      });
      try {
        await tx((c) => publishEvent(c, SVC, { type: t, payload: { k: 1 } }));
        expect(await waitFor(async () => (await dlqEntriesFor([t])).length === 1, 8000)).toBe(true);
        const dlq = (await dlqEntriesFor([t]))[0];
        expect(dlq.error).toContain('always fails');
        expect(dlq.group).toBe(`${SVC}.${consumer}`);
        expect(calls).toBe(3);
        expect((await pool.query(`SELECT 1 FROM ${SVC}.outbox_events WHERE event_type = $1`, [`${SVC}.${marker}`])).rowCount).toBe(0);
        expect((await pool.query(`SELECT 1 FROM ${SVC}.inbox_events WHERE consumer = $1`, [consumer])).rowCount).toBe(0);
        expect(Number((await redis.xpending(`events:${t}`, `${SVC}.${consumer}`))[0])).toBe(0);
        await sleep(200);
        expect(calls).toBe(3);
        await redis.xdel('events:dlq', dlq._id);
      } finally {
        await stop(); await stopRelay();
        await redis.xgroup('DESTROY', `events:${t}`, `${SVC}.${consumer}`).catch(() => undefined);
        await pool.query(`DELETE FROM ${SVC}.outbox_events WHERE event_type = $1`, [`${SVC}.${marker}`]);
        await cleanup([t], [consumer]);
      }
    });

    it('stop() closes the consumer connection and returns promptly', async () => {
      if (!redisUp()) return;
      const t = typeOf('stop');
      const consumer = `${RUN}_stop`;
      const before = Number(String(await redis.info('clients')).match(/connected_clients:(\d+)/)?.[1]);
      const stop = await subscribe(pool, { service: SVC, consumer, types: [t], blockMs: 5000, handler: async () => undefined });
      await sleep(100); // blocked in XREADGROUP
      const started = Date.now();
      await stop();
      expect(Date.now() - started < 2000).toBe(true);
      await sleep(100);
      const after = Number(String(await redis.info('clients')).match(/connected_clients:(\d+)/)?.[1]);
      expect(after).toBe(before);
      await stop(); // idempotent
      await redis.del(`events:${t}`);
    });
  });
}
