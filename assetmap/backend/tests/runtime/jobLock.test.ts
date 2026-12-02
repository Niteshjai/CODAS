import { describe, it, expect } from '../testFramework';
import crypto from 'crypto';
import { redis, useMemoryStore } from '../../src/db/connection';
import { acquireLock, releaseLock, runExclusive, runSerialised } from '../../src/runtime/jobLock';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unique = (p: string) => `test:${p}:${crypto.randomBytes(6).toString('hex')}`;
const redisUp = () => !useMemoryStore() && redis.status === 'ready';

export function registerJobLockTests() {
  describe('runtime: job lock (Redis SET NX PX)', () => {
    it('two concurrent runExclusive calls for the same name run exactly one', async () => {
      if (!redisUp()) return; // without Redis the lock falls back to running locally by design
      const name = unique('excl');
      let runs = 0;
      const work = async () => { runs++; await sleep(150); return 'done'; };
      const [a, b] = await Promise.all([runExclusive(name, 5000, work), runExclusive(name, 5000, work)]);
      expect(runs).toBe(1);
      expect([a.ran, b.ran].sort()).toEqual([false, true]);
      // released afterwards: the next call runs
      const c = await runExclusive(name, 5000, work);
      expect(c.ran).toBe(true);
    });

    it('a cooldown keeps the lock after the job finished (second replica ticking late)', async () => {
      if (!redisUp()) return;
      const name = unique('cool');
      const first = await runExclusive(name, 5000, async () => 1, { cooldownMs: 400 });
      const second = await runExclusive(name, 5000, async () => 2, { cooldownMs: 400 });
      expect(first.ran).toBe(true);
      expect(second.ran).toBe(false);
      await sleep(500);
      expect((await runExclusive(name, 5000, async () => 3)).ran).toBe(true);
    });

    it('releases only for the owning token', async () => {
      if (!redisUp()) return;
      const name = unique('owner');
      const token = await acquireLock(name, 5000);
      expect(token).toBeTruthy();
      expect(await acquireLock(name, 5000)).toBeNull();
      expect(await releaseLock(name, 'someone-else')).toBe(false);
      expect(await acquireLock(name, 5000)).toBeNull(); // still held
      expect(await releaseLock(name, token!)).toBe(true);
      const again = await acquireLock(name, 5000);
      expect(again).toBeTruthy();
      await releaseLock(name, again!);
    });

    it('an expired lock can be taken, and the old owner cannot release the new one', async () => {
      if (!redisUp()) return;
      const name = unique('ttl');
      const old = await acquireLock(name, 120);
      expect(old).toBeTruthy();
      await sleep(250);
      const fresh = await acquireLock(name, 5000);
      expect(fresh).toBeTruthy();
      expect(await releaseLock(name, old!)).toBe(false);
      expect(await releaseLock(name, fresh!)).toBe(true);
    });

    it('runSerialised makes concurrent callers wait their turn', async () => {
      if (!redisUp()) return;
      const name = unique('serial');
      let active = 0; let maxActive = 0;
      const work = async () => { active++; maxActive = Math.max(maxActive, active); await sleep(120); active--; };
      await Promise.all([
        runSerialised(name, 5000, work, { pollMs: 20 }),
        runSerialised(name, 5000, work, { pollMs: 20 }),
        runSerialised(name, 5000, work, { pollMs: 20 }),
      ]);
      expect(maxActive).toBe(1);
    });
  });
}
