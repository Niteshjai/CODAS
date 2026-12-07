// Telemetry must load first so it can instrument fastify/pg/ioredis/winston as they are imported
import './telemetry';
import 'dotenv/config';
import type { FastifyInstance } from 'fastify';
import { resolveRoleOrExit } from './runtime/role';

// The process role (SERVICE env var or --service=<x>) decides what this process runs; see
// src/runtime/serviceMap.ts and docs/service-architecture.md:
//   all           every route and (RUN_BACKGROUND_JOBS=true) every background job: the default
//   api:<name>    one API service's routes, never any jobs
//   jobs:<group>  one group of background jobs plus a small health server
//   edge          the public router in front of the API services
// The role is resolved, and its Postgres pool size applied, BEFORE anything imports
// db/connection (which creates the pool on import), hence the dynamic imports below.
const role = resolveRoleOrExit();

// Started by the split supervisor (runtime/supervisor.ts) with an IPC channel: on Windows signals
// cannot be caught, so it asks for a graceful stop with a message, handled like SIGTERM.
process.on('message', (msg) => {
  if (msg === 'shutdown') (process as any).emit('SIGTERM', 'SIGTERM');
});

async function start(): Promise<FastifyInstance | null> {
  switch (role.kind) {
    case 'edge': {
      await (await import('./edge/edgeServer')).startEdge();
      return null;
    }
    case 'jobs':
      await import('./runtime/catalog'); // registers every service's code (the bundles register one)
      return (await import('./runtime/processes')).runJobGroup(role);
    default:
      await import('./runtime/catalog');
      return (await import('./runtime/processes')).runApi(role);
  }
}

const started = start().catch((err) => {
  console.error('Failed to start', err);
  process.exit(1);
});

// Resolves to the running Fastify app (null for the edge role)
export default started;
