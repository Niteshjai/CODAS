import { z } from 'zod';
import dotenv from 'dotenv';
import path from 'path';
import { validServiceValues, isAllInOneProcess } from '../runtime/role';

// Load .env explicitly if needed
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.string().default('3000'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  MOCK_MODE: z.enum(['true', 'false']).default('false'),
  // Outside production only: users without any consent get an all-types consent and the mock AA
  // data when the dashboard first loads (services/accountAggregator.ts). Ignored in production.
  DEV_MOCK_DATA: z.preprocess(v => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  REDIS_URL: z.string().optional(),
  // Postgres pool sizing/timeouts (read in db/connection.ts). Keep instances × PG_POOL_MAX
  // (+ b2b gateway + agent worker) under ~80% of the server's max_connections.
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).optional(),
  PG_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).optional(),
  PG_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1).optional(),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).optional(),
  // Application Insights (src/telemetry.ts); telemetry is off when unset
  APPLICATIONINSIGHTS_CONNECTION_STRING: z.string().optional(),
  APPINSIGHTS_SAMPLING_RATIO: z.coerce.number().min(0).max(1).optional(),
  // Start the in-process cron jobs and BullMQ workers (src/index.ts). Must be a slot-sticky
  // App Service setting: false on the staging slot, true (or unset) on production.
  RUN_BACKGROUND_JOBS: z.preprocess(v => (v === '' ? undefined : v), z.enum(['true', 'false']).default('true')),
  // How often the outbox relay polls each hosted service's outbox_events table (src/platform/eventRelay.ts).
  EVENT_RELAY_INTERVAL_MS: z.preprocess(v => (v === '' ? undefined : v), z.coerce.number().int().min(50).max(60000).optional()),
  
  // Process role (src/index.ts): all (default, everything in one process), edge, api:<service> or
  // jobs:<group>; see src/runtime/serviceMap.ts. `--service=<x>` on the command line overrides it.
  SERVICE: z.preprocess(v => (v === '' ? undefined : v), z.string().refine(v => validServiceValues().includes(v), {
    message: `SERVICE must be one of: ${validServiceValues().join(', ')}`,
  }).optional()),

  // Secrets
  COOKIE_SECRET: z.string().min(16, 'COOKIE_SECRET must be at least 16 characters long'),
  JWT_PRIVATE_KEY: z.string().min(100, 'JWT_PRIVATE_KEY must be provided').transform(val => val.replace(/\\n/g, '\n')),
  JWT_PUBLIC_KEY: z.string().min(100, 'JWT_PUBLIC_KEY must be provided').transform(val => val.replace(/\\n/g, '\n')),
  ENCRYPTION_KEY: z.string().length(64, 'ENCRYPTION_KEY must be 64 hex characters (32 bytes)'),
  AADHAAR_SALT: z.string().min(16, 'AADHAAR_SALT must be at least 16 characters'),

  // External APIs
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_PHONE_NUMBER: z.string().optional(),
  TWILIO_VERIFY_SERVICE_SID: z.string().optional(),

  SETU_CLIENT_ID: z.string().optional(),
  SETU_CLIENT_SECRET: z.string().optional(),
  
  RESEND_API_KEY: z.string().optional(),
  SUPPORT_INBOX_EMAIL: z.string().email().optional(),        // new support tickets are forwarded here
  SUPPORT_AI_ASSISTANT: z.enum(['true', 'false']).default('true'), // automated first reply (needs ANTHROPIC_API_KEY)
  ANTHROPIC_API_KEY: z.string().optional(),
  // Document vault storage (optional; Azure Blob wins, then Google Cloud Storage, then S3, else
  // local disk outside production)
  AZURE_STORAGE_CONNECTION_STRING: z.string().optional(),
  AZURE_STORAGE_CONTAINER: z.string().optional(),
  GCS_BUCKET_DOCUMENTS: z.string().optional(),
  AWS_REGION: z.string().optional(),
  S3_BUCKET_DOCUMENTS: z.string().optional(),
  TERM_AFFILIATE_URL: z.string().optional(),
  HEALTH_AFFILIATE_URL: z.string().optional(),
  ZOHO_SIGN_TOKEN: z.string().optional(),
  UMANG_API_KEY: z.string().optional(),
  
  // Signs service-to-service tokens (src/platform/serviceToken.ts). Required in production when the
  // services run as separate processes (SERVICE=api:*, jobs:*, edge); SERVICE=all calls in-process.
  INTERNAL_SERVICE_SECRET: z.preprocess(v => v === '' ? undefined : v, z.string().min(32, 'INTERNAL_SERVICE_SECRET must be at least 32 characters').optional()),

  // Pre-launch lock (platform/prelaunchGate.ts): while set, the API answers only browsers that
  // unlocked with this key on the site's hidden /access page. Unset (or empty) = open to everyone.
  PRELAUNCH_ACCESS_KEY: z.preprocess(v => v === '' ? undefined : v, z.string().min(16, 'PRELAUNCH_ACCESS_KEY must be at least 16 characters').optional()),

  // Allowed Origins
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),

  UIDAI_PUBLIC_CERT: z.string().optional().transform(val => val ? val.replace(/\\n/g, '\n') : val),
}).refine(e => !(e.NODE_ENV === 'production' && !e.INTERNAL_SERVICE_SECRET && !isAllInOneProcess()), {
  message: 'INTERNAL_SERVICE_SECRET is required in production when services run as separate processes (min 32 characters)',
  path: ['INTERNAL_SERVICE_SECRET'],
}).refine(e => !(e.NODE_ENV === 'production' && e.MOCK_MODE === 'true'), {
  message: 'MOCK_MODE must not be enabled in production (it bypasses authentication)',
  path: ['MOCK_MODE'],
});

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Invalid environment variables:\n', _env.error.format());
  process.exit(1);
}

export const env = _env.data;
