import { Queue } from 'bullmq'
import { onShutdown } from '../utils/lifecycle'
import { logger } from '../utils/logger'
import { getRedisConnection, JOB_RETENTION } from './redisConnection'

// BullMQ producers for the queues that have workers in a different process. The API services add
// jobs here; the workers (classifierWorker.ts, ancestralSearchWorker.ts) consume the same queue
// names. Queues are created lazily on first use and closed on shutdown, independent of whether
// this process also runs the worker (it used to create them only inside startXWorker(), so an
// API-only process called .add on undefined). Same pattern as agent/agentRuns.ts.

export const CLASSIFIER_QUEUE_NAME = 'transaction-classifier'
export const ANCESTRAL_QUEUE_NAME = 'ancestral-search'

// How long a request path waits for Redis before giving up on the hand-off
const ADD_TIMEOUT_MS = 5000

const queues = new Map<string, Queue>()

function getQueue(name: string, defaultJobOptions: Record<string, unknown>): Queue {
  let q = queues.get(name)
  if (!q) {
    q = new Queue(name, { connection: getRedisConnection(), defaultJobOptions, skipVersionCheck: true } as any)
    // An EventEmitter 'error' with no listener crashes the process (e.g. on a Redis blip)
    q.on('error', (err) => logger.error(`[Queue ${name}] error`, { error: err.message }))
    const created = q
    onShutdown(`Queue ${name}`, () => created.close())
    queues.set(name, q)
  }
  return q
}

/** Job data is { userId, reclassify?, month? }: no PII. */
export function getClassifierQueue(): Queue {
  return getQueue(CLASSIFIER_QUEUE_NAME, JOB_RETENTION)
}

/** Job data carries ancestor names: never keep it in Redis after the job ends. */
export function getAncestralSearchQueue(): Queue {
  return getQueue(ANCESTRAL_QUEUE_NAME, { removeOnComplete: true, removeOnFail: true })
}

/** Rejects after ADD_TIMEOUT_MS so a Redis outage never hangs a request path. */
async function withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ADD_TIMEOUT_MS)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function addClassifierJob(name: 'analyze' | 'reclassify', data: { userId: string; month?: string | null; reclassify?: boolean }, dedupeId: string) {
  return withTimeout(
    getClassifierQueue().add(name, data, { deduplication: { id: dedupeId } } as any),
    'Queueing spend analysis',
  )
}

export function addAncestralSearchJob(data: Record<string, unknown>) {
  return withTimeout(getAncestralSearchQueue().add('search', data), 'Queueing ancestral search')
}

/**
 * Queue a spend analysis for a user after new transactions arrive. Deduplicated per user, so a
 * burst of refreshes runs one job. Never throws: a queueing failure (no Redis in dev) only logs.
 */
export async function enqueueSpendAnalysis(userId: string): Promise<void> {
  try {
    await addClassifierJob('analyze', { userId }, `spend-analyze:${userId}`)
  } catch (err) {
    logger.warn('[Classifier] Could not queue spend analysis', { userId, error: (err as Error).message })
  }
}

/** Tests only: closes the lazily created producer queues. */
export async function closeQueuesForTests(): Promise<void> {
  const all = [...queues.values()]
  queues.clear()
  await Promise.all(all.map((q) => q.close().catch(() => {})))
}
