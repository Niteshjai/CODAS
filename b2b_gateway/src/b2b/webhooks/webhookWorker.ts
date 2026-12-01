import { Worker, Job, UnrecoverableError } from 'bullmq'
import crypto from 'crypto'
import { pool } from '../../db/connection.js'
import { redis } from '../../db/redis.js'
import { assertSafeWebhookUrl } from './urlGuard.js'

// 1s, 5s, 30s, 5m, 30m
const backoffDelays = [1000, 5000, 30000, 300000, 1800000]

export const webhookWorker = new Worker(
  'b2b-webhooks',
  async (job: Job) => {
    const { deliveryId, clientId, webhookUrl, payload, eventType } = job.data

    const clientResult = await pool.query(
      'SELECT webhook_secret, contact_email, business_name FROM b2b_clients WHERE id=$1',
      [clientId]
    )
    const client = clientResult.rows[0]
    
    // Retrying can't fix these, so fail the delivery now instead of 5 attempts over ~36 minutes
    if (!client || !client.webhook_secret) {
      throw new UnrecoverableError('Client or webhook_secret not found')
    }

    // Re-validate at delivery time: DNS for a previously safe host can change
    try {
      await assertSafeWebhookUrl(webhookUrl)
    } catch (err) {
      throw new UnrecoverableError((err as Error).message)
    }

    // Sign timestamp + body so captured deliveries can't be replayed later.
    // Partners verify HMAC_SHA256(`${timestamp}.${body}`) and reject stale timestamps.
    const payloadString = JSON.stringify(payload)
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = crypto
      .createHmac('sha256', client.webhook_secret)
      .update(`${timestamp}.${payloadString}`)
      .digest('hex')

    await pool.query(
      `UPDATE b2b_webhook_deliveries 
       SET attempts = attempts + 1, last_attempt_at = NOW(), status = 'retrying'
       WHERE id = $1`,
      [deliveryId]
    )

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AssetMap-Event': eventType,
        'X-AssetMap-Signature': `sha256=${signature}`,
        'X-AssetMap-Timestamp': timestamp,
        'X-AssetMap-Delivery-Id': String(deliveryId)
      },
      body: payloadString,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000)
    })

    // Response bodies are never stored: they may echo data or come from a hostile endpoint
    await response.body?.cancel()

    if (!response.ok) {
      throw new Error(`HTTP Error: ${response.status}`)
    }

    // Success
    await pool.query(
      `UPDATE b2b_webhook_deliveries 
       SET status = 'delivered', delivered_at = NOW(), response_code = $2
       WHERE id = $1`,
      [deliveryId, response.status]
    )

    return { success: true }
  },
  {
    connection: redis,
    settings: {
      backoffStrategy: (attemptsMade: number) => {
        return backoffDelays[attemptsMade - 1] || backoffDelays[backoffDelays.length - 1]
      }
    }
  }
)

webhookWorker.on('failed', async (job, err) => {
  if (!job) return;
  const final = err instanceof UnrecoverableError || err?.name === 'UnrecoverableError' ||
    job.attemptsMade >= (job.opts.attempts ?? 1)
  if (!final) return
  const { deliveryId, clientId } = job.data
  try {
    await pool.query(
      `UPDATE b2b_webhook_deliveries 
       SET status = 'failed', response_body = $2
       WHERE id = $1`,
      [deliveryId, err.message]
    )
  } catch (dbErr) {
    // An async listener's rejection is unhandled: never let it take the process down
    console.error(`Could not mark webhook delivery ${deliveryId} failed: ${(dbErr as Error).message}`)
  }

  // Simulate sending an email to the client contact
  console.error(`Webhook delivery failed permanently for client ${clientId}: ${err.message}`)
  // sendEmail(client.contact_email, "Webhook delivery failing", ...)
})

// An EventEmitter 'error' with no listener throws and kills the gateway (e.g. on a Redis blip)
webhookWorker.on('error', (err) => {
  console.error(`[webhooks] worker error: ${err.message}`)
})
