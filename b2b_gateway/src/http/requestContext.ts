import type { IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'

// Every request gets an ID, echoed in the X-Request-Id response header and in every error body,
// so partners can quote it to support and we can find the matching log lines.
//
// A caller may send its own X-Request-Id (useful for tracing across their systems). It is only
// accepted when it is a short opaque token: anything else is replaced, because the ID is written
// to our logs and must never carry injected text or personal data.
const CALLER_ID = /^[A-Za-z0-9._-]{8,64}$/

export function genRequestId(req: IncomingMessage): string {
  const raw = req.headers['x-request-id']
  const supplied = Array.isArray(raw) ? raw[0] : raw
  if (supplied && CALLER_ID.test(supplied)) return supplied
  return `req_${randomUUID().replace(/-/g, '')}`
}

export function registerRequestContext(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Request-Id', request.id)
  })
}
