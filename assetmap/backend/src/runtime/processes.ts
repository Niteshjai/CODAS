// What a process does for each role: `all` (everything in one process), `api:<service>` (one
// service's routes) and `jobs:<group>` (one group of background jobs plus a small health server).
// index.ts picks the role and calls one of these. Shutdown handling is identical in every role.
import Fastify, { FastifyInstance } from 'fastify'
import cron from 'node-cron'
import { flushTelemetry } from '../telemetry'
import { pool, closeConnections, connectRedis, checkDatabaseHealth, checkRedisHealth, isRedisAvailable } from '../db/connection'
import { logger } from '../utils/logger'
import { isShuttingDown, markShuttingDown, runClosers, onShutdown } from '../utils/lifecycle'
import { startOutboxRelay, EVENT_SERVICES, type EventService } from '../platform/events'
import { successResponse } from '../utils/constants'
import { env } from '../config/env'
import { buildApiApp } from './httpApp'
import { ALL_JOBS, startJobs, EVENT_SUBSCRIPTIONS, ensureMockUser } from './catalog'
import { startSubscriptions } from '../platform/subscriptions'
import type { Role } from './role'
import type { JobName } from './serviceMap'

const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '25000', 10)

// Deploys send SIGTERM. Drain instead of dropping work: stop accepting requests and let in-flight
// ones finish, stop scheduling cron runs, let BullMQ jobs finish, then close DB/Redis.
function installProcessHandlers(app: FastifyInstance): void {
  async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
    if (isShuttingDown()) return;
    markShuttingDown();
    logger.info(`Received ${signal}. Starting graceful shutdown...`);

    // The final telemetry flush is bounded (see telemetry.ts), so worst case is SHUTDOWN_TIMEOUT_MS
    // plus a few seconds — keep that under the platform's SIGTERM→SIGKILL grace period.
    const force = setTimeout(() => {
      logger.error('Graceful shutdown timed out — forcing exit', { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      void flushTelemetry().finally(() => process.exit(1));
    }, SHUTDOWN_TIMEOUT_MS);
    force.unref();

    try {
      for (const task of cron.getTasks().values()) task.stop();
      await app.close();               // waits for in-flight HTTP requests
      await runClosers();              // BullMQ workers finish their current job
      await closeConnections();
      logger.info('Shutdown complete');
    } catch (err) {
      logger.error('Error during shutdown', { error: (err as Error).message });
      exitCode = 1;
    }
    await flushTelemetry();            // export the last batched spans/logs, including this shutdown's
    process.exit(exitCode);
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  // A stray rejected promise should be logged, not crash every in-flight request.
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { error: reason instanceof Error ? reason.message : String(reason) });
  });
  // After an uncaught exception the process state is unknown: drain and exit so the platform restarts it.
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception — shutting down', { error: err.message, stack: err.stack });
    void gracefulShutdown('uncaughtException', 1);
  });
}

async function connectDependencies(): Promise<void> {
  if (process.env.MOCK_MODE === 'true') {
    logger.info('Running in MOCK_MODE. Bypassing PostgreSQL and Redis connections.');
    // Actually we still need Postgres for mock mode because we query it.
    // The original code was bypassing Postgres for mock mode but we shouldn't bypass it.
    await pool.query('SELECT 1');
    logger.info('PostgreSQL connection established for MOCK_MODE');

    // Ensure mock user exists to prevent foreign key violations (e.g. net worth history)
    await ensureMockUser(pool);

    const redisConnected = await connectRedis();
    if (redisConnected) {
      logger.info('Redis connection established');
    }
  } else {
    await pool.query('SELECT 1');
    logger.info('PostgreSQL connection established');

    const redisConnected = await connectRedis();
    if (redisConnected) {
      logger.info('Redis connection established');
    }
  }
}

async function failStartup(error: unknown): Promise<never> {
  logger.error('Failed to start server', { error: (error as Error).message });
  await flushTelemetry();
  process.exit(1);
}

/**
 * Publishes the outbox events of the service(s) this process hosts to Redis streams (see
 * src/platform/events.ts). Needs Redis; `all` follows RUN_BACKGROUND_JOBS so a staging slot sharing
 * the production database does not relay. Stopped in graceful shutdown.
 */
function startEventRelay(role: Extract<Role, { kind: 'all' | 'api' }>): void {
  if (!isRedisAvailable()) {
    logger.info('Event relay not started: Redis is not available')
    return
  }
  if (role.kind === 'all' && env.RUN_BACKGROUND_JOBS !== 'true') return
  const services: EventService[] = role.kind === 'all' ? [...EVENT_SERVICES] : [role.name as EventService]
  const stop = startOutboxRelay(pool, services, { intervalMs: env.EVENT_RELAY_INTERVAL_MS, name: `relay:${role.label}` })
  onShutdown('Event relay', stop)
}

/**
 * Starts the event consumers (runtime/catalog.ts EVENT_SUBSCRIPTIONS) of the service(s) this
 * process hosts. Same gates as the relay: needs Redis, and `all` follows RUN_BACKGROUND_JOBS so a
 * staging slot never consumes production events. Stopped in graceful shutdown.
 */
async function startEventSubscriptions(role: Extract<Role, { kind: 'all' | 'api' }>): Promise<void> {
  if (!isRedisAvailable()) {
    logger.info('Event subscriptions not started: Redis is not available')
    return
  }
  if (role.kind === 'all' && env.RUN_BACKGROUND_JOBS !== 'true') return
  const services: EventService[] = role.kind === 'all' ? [...EVENT_SERVICES] : [role.name as EventService]
  const { stop } = await startSubscriptions(pool, services, EVENT_SUBSCRIPTIONS)
  onShutdown('Event subscriptions', stop)
}

/** `all`, or one API service: routes on a port, jobs only when `all` and RUN_BACKGROUND_JOBS=true. */
export async function runApi(role: Extract<Role, { kind: 'all' | 'api' }>): Promise<FastifyInstance> {
  let app: FastifyInstance | undefined
  try {
    app = await buildApiApp({ services: role.kind === 'all' ? 'all' : [role.name] })
    installProcessHandlers(app)
    await connectDependencies()

    startEventRelay(role)
    await startEventSubscriptions(role)

    // SERVICE=all may run without the secret (its own calls stay in-process), but the agent worker
    // calls /internal/* over HTTP with a token signed with it: without it those calls get 401.
    if (env.NODE_ENV === 'production' && !env.INTERNAL_SERVICE_SECRET) {
      logger.warn('INTERNAL_SERVICE_SECRET is not set: the agent worker cannot call internal routes (unclaimed findings, PAN), so its runs end partial')
    }

    if (role.kind === 'all') {
      // Cron sweepers and BullMQ workers. RUN_BACKGROUND_JOBS is a slot-sticky App Service setting:
      // false on the staging slot so the warming-up release, and the old release left there after a
      // swap, never run jobs (duplicate alerts, paid lookups, feed entries) against production data.
      if (env.RUN_BACKGROUND_JOBS === 'true') {
        await startJobs(ALL_JOBS, pool, (msg, meta) => logger.error(msg, meta));
      } else {
        logger.info('RUN_BACKGROUND_JOBS=false — cron jobs and queue workers are not started on this instance');
      }
    }

    await app.listen({ port: role.port, host: '0.0.0.0' });
    if (role.kind === 'all') {
      logger.info(`AssetMap backend running on port ${role.port}`);
    } else {
      logger.info(`AssetMap API service ${role.label} running on port ${role.port}`, {
        prefixes: role.service.prefixes, pgPoolMax: process.env.PG_POOL_MAX,
      });
    }
    return app
  } catch (error) {
    return failStartup(error)
  }
}

/** One group of background jobs, plus a tiny health server (/health/live, /health). */
export async function runJobGroup(role: Extract<Role, { kind: 'jobs' }>): Promise<FastifyInstance> {
  try {
    const app = Fastify({ logger: false })
    const started: JobName[] = []

    app.get('/health/live', async (_req, reply) => {
      reply.status(isShuttingDown() ? 503 : 200).send(successResponse({ status: isShuttingDown() ? 'shutting_down' : 'alive', role: role.label }))
    })
    app.get('/health', async (_req, reply) => {
      if (isShuttingDown()) return reply.status(503).send(successResponse({ status: 'shutting_down' }))
      const [dbHealthy, redisHealthy] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()])
      const ok = dbHealthy && redisHealthy
      reply.status(ok ? 200 : 503).send(successResponse({
        status: ok ? 'healthy' : 'degraded',
        role: role.label,
        jobs: started,
        services: { database: dbHealthy ? 'connected' : 'disconnected', redis: redisHealthy ? 'connected' : 'disconnected' },
        dbPool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      }))
    })

    installProcessHandlers(app)
    await connectDependencies()

    // RUN_BACKGROUND_JOBS=false stays a kill switch (staging slots): the process and its health
    // endpoint stay up so the platform doesn't restart-loop it, but nothing is scheduled.
    if (env.RUN_BACKGROUND_JOBS === 'true') {
      started.push(...await startJobs(role.group.jobs, pool, (msg, meta) => logger.error(msg, meta)))
    } else {
      logger.warn(`RUN_BACKGROUND_JOBS=false: job group ${role.label} (${role.group.jobs.join(', ')}) is NOT started on this instance`)
    }

    await app.listen({ port: role.port, host: '0.0.0.0' })
    logger.info(`AssetMap job group ${role.label} running`, {
      healthPort: role.port, jobs: started, configured: role.group.jobs, pgPoolMax: process.env.PG_POOL_MAX,
    })
    return app
  } catch (error) {
    return failStartup(error)
  }
}
