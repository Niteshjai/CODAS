import type { FastifyInstance, FastifyError } from 'fastify'

// One error envelope for every response the gateway sends:
//   { success: false, error: { code, message, requestId, details? } }
// `code` is stable and documented; `message` is safe to show to a partner. Internal details
// (stack traces, SQL, upstream bodies, personal data) only ever go to our logs.

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export interface ErrorBody {
  success: false
  error: { code: string; message: string; requestId: string; details?: Record<string, unknown> }
}

export function errorBody(requestId: string, code: string, message: string, details?: Record<string, unknown>): ErrorBody {
  return { success: false, error: { code, message, requestId, ...(details ? { details } : {}) } }
}

const GENERIC: Record<number, [string, string]> = {
  400: ['BAD_REQUEST', 'The request could not be processed'],
  401: ['UNAUTHENTICATED', 'Authentication is required'],
  403: ['FORBIDDEN', 'You do not have access to this resource'],
  404: ['NOT_FOUND', 'Resource not found'],
  405: ['METHOD_NOT_ALLOWED', 'Method not allowed'],
  409: ['CONFLICT', 'The request conflicts with the current state of the resource'],
  413: ['PAYLOAD_TOO_LARGE', 'The request body is too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'Unsupported content type'],
  429: ['RATE_LIMIT_EXCEEDED', 'Too many requests'],
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | ApiError, request, reply) => {
    if (err instanceof ApiError) {
      if (err.statusCode >= 500) request.log.error({ err }, 'request failed')
      return reply.status(err.statusCode).send(errorBody(request.id, err.code, err.message, err.details))
    }

    const fe = err as FastifyError
    if (fe.validation) {
      // Report which field and rule failed, never the submitted value
      const fields = fe.validation.map(v => ({
        field: (v.instancePath || '').replace(/^\//, '').replace(/\//g, '.') ||
               String((v.params as { missingProperty?: string })?.missingProperty ?? ''),
        rule: v.keyword,
      }))
      return reply.status(400).send(errorBody(request.id, 'VALIDATION_ERROR', 'The request is invalid', {
        location: fe.validationContext ?? 'body',
        fields,
      }))
    }

    const status = fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 600 ? fe.statusCode : 500
    if (status >= 500) {
      request.log.error({ err }, 'request failed')
      return reply.status(500).send(errorBody(request.id, 'INTERNAL_ERROR', 'An internal error occurred'))
    }
    request.log.warn({ code: fe.code, statusCode: status }, 'request rejected')
    const [code, message] = GENERIC[status] ?? GENERIC[400]
    return reply.status(status).send(errorBody(request.id, code, message))
  })

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send(errorBody(request.id, 'NOT_FOUND', 'Resource not found'))
  })

  // Handlers that build their own error envelope still get the request ID in the body
  app.addHook('preSerialization', async (request, _reply, payload: unknown) => {
    if (payload && typeof payload === 'object' && (payload as { success?: unknown }).success === false) {
      const error = (payload as { error?: unknown }).error
      if (error && typeof error === 'object' && !(error as { requestId?: unknown }).requestId) {
        (error as { requestId: string }).requestId = request.id
      }
    }
    return payload
  })
}
