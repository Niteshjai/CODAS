import { describe, it, expect } from '../testFramework';
import { getRedisConnection } from '../../src/workers/redisConnection';

// REDIS_URL is used whenever it is set, in development too: the hosted demo and local runs can
// point at a hosted Redis (e.g. Upstash, which needs TLS via rediss://).
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
  }
  try { return fn(); } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
}

export function registerRedisConnectionTests() {
  describe('BullMQ Redis connection options', () => {
    it('uses a rediss:// REDIS_URL with TLS and credentials, even in development', () => {
      const c: any = withEnv({ NODE_ENV: 'development', REDIS_URL: 'rediss://default:p%40ss@example-redis.test:6380', REDIS_HOST: '127.0.0.1' },
        () => getRedisConnection());
      expect(c.host).toBe('example-redis.test');
      expect(c.port).toBe(6380);
      expect(c.username).toBe('default');
      expect(c.password).toBe('p@ss');
      expect(c.tls?.servername).toBe('example-redis.test');
      expect(c.maxRetriesPerRequest).toBe(null);
    });

    it('leaves TLS off for redis:// and falls back to REDIS_HOST/REDIS_PORT without a URL', () => {
      const plain: any = withEnv({ NODE_ENV: 'production', REDIS_URL: 'redis://localhost:6379' }, () => getRedisConnection());
      expect(plain.tls).toBe(undefined);
      const local: any = withEnv({ NODE_ENV: 'development', REDIS_URL: undefined, REDIS_HOST: 'redis', REDIS_PORT: '6390' },
        () => getRedisConnection());
      expect(local.host).toBe('redis');
      expect(local.port).toBe(6390);
      expect(local.tls).toBe(undefined);
    });
  });
}
