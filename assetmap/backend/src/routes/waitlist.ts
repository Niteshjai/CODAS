import { FastifyInstance } from 'fastify';
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants';
import { WAITLIST_SOURCES, joinWaitlist, normaliseContact, type WaitlistSource } from '../commerce/waitlist';

// Public (no session): the pre-launch page on the website posts here. The answer is the same
// whether or not the address was already on the list, so the endpoint can't be used to check
// who signed up.
export async function waitlistRoutes(app: FastifyInstance) {
  app.post('/', {
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
    schema: {
      body: {
        type: 'object',
        required: ['contact'],
        additionalProperties: false,
        properties: {
          contact: { type: 'string', minLength: 3, maxLength: 254 },
          source: { type: 'string', enum: [...WAITLIST_SOURCES] },
        },
      },
    },
  }, async (req, reply) => {
    const { contact, source } = req.body as { contact: string; source?: WaitlistSource };
    const parsed = normaliseContact(contact);
    if (!parsed) {
      return reply.status(400).send(errorResponse(
        ERROR_CODES.VALIDATION_ERROR,
        'Enter a valid email address or a 10-digit Indian mobile number.',
      ));
    }
    await joinWaitlist(parsed, source ?? 'site');
    return reply.status(201).send(successResponse({ joined: true, type: parsed.type }));
  });
}
