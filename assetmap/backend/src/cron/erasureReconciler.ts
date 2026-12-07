// Retries account-deletion sagas that stopped making progress (a service's consumer group was down,
// a message reached the DLQ, Redis was away). Every 5 minutes: any erasure whose stage has not
// advanced for ERASURE_STALL_MINUTES (default 10) is republished, or run in-process without Redis.
import cron from 'node-cron'
import { logger } from '../utils/logger'
import { cronExclusive } from '../runtime/jobLock'
import { reconcileStalledErasures } from '../identity/userErasure'

export function startErasureReconciler() {
  const stallMs = Math.max(1, parseInt(process.env.ERASURE_STALL_MINUTES || '10', 10)) * 60 * 1000
  cron.schedule('*/5 * * * *', cronExclusive('erasure-reconciler', async () => {
    try {
      await reconcileStalledErasures(stallMs)
    } catch (err) {
      logger.error('Erasure reconciler failed', { error: (err as Error).message })
    }
  }))
  logger.info('Erasure reconciler cron initialized.')
}
