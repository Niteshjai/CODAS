import { Worker } from 'bullmq'
import { Pool }          from 'pg'
import { runSpendAnalysis } from '../spend/spendOrchestrator'
import { onShutdown } from '../utils/lifecycle'
import { logger }        from '../utils/logger'
import { getRedisConnection } from './redisConnection'
import { CLASSIFIER_QUEUE_NAME } from './queues'

// Spend analyser pipeline per user: classify → rebuild monthly summary → analyse → insights.
// Job data: { userId, reclassify?: boolean, month?: 'YYYY-MM' } (no PII).

export function startClassifierWorker(pool: Pool): void {
  const connection = getRedisConnection();

  const worker = new Worker(
    CLASSIFIER_QUEUE_NAME,
    async (job) => {
      const { userId, reclassify, month } = job.data as { userId: string; reclassify?: boolean; month?: string }
      logger.info('[Classifier] Processing user', { userId, reclassify: Boolean(reclassify) })
      const result = await runSpendAnalysis(pool, userId, { reclassify: Boolean(reclassify), month: month ?? null })
      logger.info('[Classifier] Done', {
        userId,
        classified: result.classification.classified,
        reclassified: result.classification.reclassified,
        needsReview: result.classification.needsReview,
        insights: result.insights.length,
        generatedBy: result.generatedBy,
      })
    },
    {
      connection,
      concurrency: 5,
      skipVersionCheck: true,
    } as any
  )

  worker.on('failed', (job, err) => {
    logger.error(`[Classifier] Job ${job?.id} failed`, { error: err.message })
  })
  worker.on('error', (err) => {
    logger.error('[Classifier] Worker error', { error: err.message })
  })
  // Let in-flight jobs finish on deploy instead of dropping them mid-way
  onShutdown('Classifier worker', () => worker.close())

  logger.info('[Classifier] Worker started')
}

// Producers live in ./queues so API-only processes can enqueue without this worker
export { enqueueSpendAnalysis } from './queues'
