import { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { verifyAccessToken } from '../middleware/auth';
import { userRateLimit } from '../middleware/userRateLimit';
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants';
import {
  documentVault, VaultError, DocumentCategory, DOCUMENT_CATEGORIES, MAX_DOCUMENT_BYTES,
} from '../services/documentVault';
import { StorageNotConfiguredError } from '../services/documentStore';

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

const listQuery = {
  type: 'object',
  properties: { category: { type: 'string', enum: [...DOCUMENT_CATEGORIES] } },
  additionalProperties: false,
};

/** RFC 5987 filename*= plus an ASCII fallback so any original name survives the header. */
function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}

function handleError(request: FastifyRequest, reply: FastifyReply, err: any) {
  if (err instanceof StorageNotConfiguredError) {
    return reply.status(503).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, 'Document storage is not available right now. Please try again later.'));
  }
  if (err instanceof VaultError) {
    const code = err.status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR;
    return reply.status(err.status).send(errorResponse(code, err.message));
  }
  if (err?.code === 'FST_REQ_FILE_TOO_LARGE' || err?.code === 'FST_FILES_LIMIT') {
    return reply.status(413).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Files must be 10 MB or smaller'));
  }
  request.log.error(err);
  return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const documentsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post('/', {
    preHandler: [verifyAccessToken, userRateLimit('document-upload', 30, 3600)],
  }, async (request, reply) => {
    try {
      const fields: Record<string, string> = {};
      let file: { buffer: Buffer; filename: string } | null = null;
      for await (const part of request.parts({ limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } })) {
        if (part.type === 'file') {
          if (part.fieldname === 'file' && !file) file = { buffer: await part.toBuffer(), filename: part.filename };
          else await part.toBuffer();
        } else {
          fields[part.fieldname] = String(part.value ?? '');
        }
      }
      if (!file) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'A file is required'));
      const category = fields.category as DocumentCategory;
      if (!DOCUMENT_CATEGORIES.includes(category)) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'A valid category is required'));
      }
      const linkedEntityType = fields.linkedEntityType?.trim() || null;
      const linkedEntityId = fields.linkedEntityId?.trim() || null;
      if ((linkedEntityType && !/^[a-z_]{1,50}$/.test(linkedEntityType)) || (linkedEntityId && !UUID_RE.test(linkedEntityId)) || (!!linkedEntityType !== !!linkedEntityId)) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid linked entity'));
      }
      const doc = await documentVault.upload({
        userId: request.user!.id, category, fileName: file.filename, buffer: file.buffer,
        linkedEntityType, linkedEntityId, ip: request.ip, userAgent: request.headers['user-agent'],
      });
      return reply.status(201).send(successResponse({ document: doc }));
    } catch (err) {
      return handleError(request, reply, err);
    }
  });

  fastify.get('/', {
    schema: { querystring: listQuery },
    preHandler: [verifyAccessToken],
  }, async (request, reply) => {
    try {
      const { category } = request.query as { category?: DocumentCategory };
      return successResponse({ documents: await documentVault.list(request.user!.id, category) });
    } catch (err) {
      return handleError(request, reply, err);
    }
  });

  fastify.get('/:id/download', {
    schema: { params: idParams },
    preHandler: [verifyAccessToken],
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const { meta, buffer } = await documentVault.download(request.user!.id, id, {
        ip: request.ip, userAgent: request.headers['user-agent'],
      });
      return reply
        .header('Content-Type', meta.mimeType)
        .header('Content-Disposition', contentDisposition(meta.fileName))
        .header('Content-Length', buffer.length)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Access-Control-Expose-Headers', 'Content-Disposition')
        .send(buffer);
    } catch (err) {
      return handleError(request, reply, err);
    }
  });

  fastify.delete('/:id', {
    schema: { params: idParams },
    preHandler: [verifyAccessToken],
  }, async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      await documentVault.remove(request.user!.id, id, { ip: request.ip, userAgent: request.headers['user-agent'] });
      return successResponse({ deleted: true });
    } catch (err) {
      return handleError(request, reply, err);
    }
  });
};

export default documentsRoutes;
