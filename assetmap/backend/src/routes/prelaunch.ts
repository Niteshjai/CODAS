import { FastifyInstance } from 'fastify';
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants';
import { logger } from '../utils/logger';
import {
  grantPrelaunchAccess, hasPrelaunchAccess, isAccessKey, isPrelaunchLocked, revokePrelaunchAccess,
} from '../platform/prelaunchGate';

// Pre-launch lock (platform/prelaunchGate.ts): the site asks /status before showing the app, and the
// hidden /access page posts the key to /unlock. All three stay reachable while the API is locked.
export async function prelaunchRoutes(app: FastifyInstance) {
  app.get('/status', async (request) => {
    const locked = isPrelaunchLocked();
    return successResponse({ locked, unlocked: !locked || hasPrelaunchAccess(request) });
  });

  app.post('/unlock', {
    // Guessing protection: 5 tries per 15 minutes per IP
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['key'],
        additionalProperties: false,
        properties: { key: { type: 'string', minLength: 1, maxLength: 256 } },
      },
    },
  }, async (request, reply) => {
    if (!isPrelaunchLocked()) return successResponse({ unlocked: true });
    const { key } = request.body as { key: string };
    if (!isAccessKey(key)) {
      logger.warn('[Prelaunch] wrong access key');
      return reply.status(403).send(errorResponse(ERROR_CODES.PRELAUNCH_LOCKED, 'That access code is not right.'));
    }
    grantPrelaunchAccess(reply);
    return successResponse({ unlocked: true });
  });

  app.post('/lock', async (_request, reply) => {
    revokePrelaunchAccess(reply);
    return successResponse({ unlocked: !isPrelaunchLocked() });
  });
}
