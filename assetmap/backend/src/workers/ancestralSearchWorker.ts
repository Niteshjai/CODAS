import { Worker } from 'bullmq'
import { Pool }          from 'pg'
import { ancestralSearch } from '../ancestral/ancestralSearch'
import { onShutdown } from '../utils/lifecycle'
import { logger }          from '../utils/logger'
import { getRedisConnection } from './redisConnection'
import { ANCESTRAL_QUEUE_NAME } from './queues'

export function startAncestralSearchWorker(pool: Pool): void {
  const connection = getRedisConnection();

  const worker = new Worker(
    ANCESTRAL_QUEUE_NAME,
    async (job) => {
      const { searchId, userId, input, variants } = job.data
      logger.info('[AncestralSearch] Processing search', { searchId })
      await ancestralSearch.executeSearch(
        pool, searchId, userId, input, variants
      )
    },
    {
      connection,
      concurrency: 3,    // Max 3 concurrent searches (Surepass rate limits)
      skipVersionCheck: true,
    } as any
  )

  worker.on('failed', (job, err) => {
    // err can carry ancestor names / raw API bodies — log the message only
    logger.error(`[AncestralSearch] Job ${job?.id} failed`, { error: err.message })
  })
  worker.on('error', (err) => {
    logger.error('[AncestralSearch] Worker error', { error: err.message })
  })
  // Let in-flight jobs finish on deploy instead of dropping them mid-way
  onShutdown('AncestralSearch worker', () => worker.close())

  logger.info('[AncestralSearch] Worker started')
}

