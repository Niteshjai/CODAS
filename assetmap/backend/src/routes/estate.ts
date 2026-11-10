import { FastifyPluginAsync } from 'fastify';
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants';
import { encryptPII, hashAadhaar } from '../utils/encryption';
import { EstateCaseModel } from '../models/estateCase';
import { auditLogger } from '../services/auditLogger';
import { logger } from '../utils/logger';
import { verifyAccessToken } from '../middleware/auth';
import { planEnforcer } from '../plans/planEnforcer';
import { pool } from '../db/connection';
import { documentVault, VaultError } from '../services/documentVault';
import { StorageNotConfiguredError } from '../services/documentStore';

const estateRoutes: FastifyPluginAsync = async (fastify, opts) => {

  // ─────────────────────────────────────────────
  // POST /api/estate/file
  // ─────────────────────────────────────────────
  fastify.post('/file', {
    // No body schema: the body is multipart, so fields are validated below after parsing
    preHandler: [verifyAccessToken, planEnforcer.requireFeature('family_vault', pool)]
  }, async (request, reply) => {
    try {
      const parts = request.parts();
      let deceasedName, deceasedAadhaar, relationship;
      let deathCertExt, legalHeirExt;
      let deathCertBuf: Buffer | undefined, legalHeirBuf: Buffer | undefined;
      let deathCertName = '', legalHeirName = '';
      let hasDeathCert = false;
      let hasLegalHeir = false;

      for await (const part of parts) {
        if (part.type === 'file') {
          if (part.fieldname === 'deathCertificate') {
            hasDeathCert = true;
            deathCertExt = getExtension(part.filename);
            deathCertBuf = await part.toBuffer();
            deathCertName = part.filename;
          } else if (part.fieldname === 'legalHeirDoc') {
            hasLegalHeir = true;
            legalHeirExt = getExtension(part.filename);
            legalHeirBuf = await part.toBuffer();
            legalHeirName = part.filename;
          }
        } else {
          if (part.fieldname === 'deceasedName') deceasedName = part.value;
          if (part.fieldname === 'deceasedAadhaar') deceasedAadhaar = part.value;
          if (part.fieldname === 'relationship') relationship = part.value;
        }
      }

      if (!hasDeathCert || !hasLegalHeir) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Both death certificate and legal heir document are required'));
      }

      if (!deathCertExt || !legalHeirExt) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Documents must be PDF, JPG or PNG'));
      }

      if (!/^[0-9 ]{12,14}$/.test(String(deceasedAadhaar ?? '')) || String(deceasedName ?? '').length > 200 || String(relationship ?? '').length > 100) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Check the name, Aadhaar number and relationship of the deceased'));
      }

      if (!deceasedName || !deceasedAadhaar || !relationship) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Missing required form fields'));
      }

      const userId = request.user!.id;

      // Store both files in the encrypted document vault; the case keeps pointers to them
      const uploaded: string[] = [];
      let deathCertS3Key: string;
      let legalHeirS3Key: string;
      let caseId: string;
      try {
        const ctx = { ip: request.ip, userAgent: request.headers['user-agent'] };
        const deathDoc = await documentVault.upload({ userId, category: 'estate', fileName: deathCertName, buffer: deathCertBuf!, ...ctx });
        uploaded.push(deathDoc.id);
        const heirDoc = await documentVault.upload({ userId, category: 'estate', fileName: legalHeirName, buffer: legalHeirBuf!, ...ctx });
        uploaded.push(heirDoc.id);
        deathCertS3Key = `vault:${deathDoc.id}`;
        legalHeirS3Key = `vault:${heirDoc.id}`;

        caseId = await EstateCaseModel.create({
          filedByUserId: userId,
          deceasedNameEncrypted: encryptPII(deceasedName as string),
          deceasedAadhaarHash: hashAadhaar(deceasedAadhaar as string),
          deathCertificateS3Key: deathCertS3Key,
          legalHeirDocS3Key: legalHeirS3Key,
        });
        await documentVault.link(userId, uploaded, 'estate_case', caseId);
      } catch (err) {
        // Don't leave orphaned files behind a failed filing
        for (const id of uploaded) await documentVault.remove(userId, id).catch(() => {});
        throw err;
      }

      await auditLogger.log(
        userId,
        'ESTATE_FILED',
        'estate_cases',
        caseId,
        request.ip,
        request.headers['user-agent'],
        { relationship }
      );

      return reply.status(201).send(successResponse({
        caseId,
        status: 'PENDING',
        message: 'Estate case filed successfully. Documents are under verification.',
      }));
    } catch (error) {
      if (error instanceof VaultError) {
        return reply.status(error.status).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, error.message));
      }
      if (error instanceof StorageNotConfiguredError) {
        return reply.status(503).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, 'Document storage is not available right now. Please try again later.'));
      }
      logger.error('Estate filing failed', { error: (error as Error).message });
      return reply.status(500).send(errorResponse(ERROR_CODES.ESTATE_UPLOAD_FAILED, 'Failed to file estate case'));
    }
  });

  // ─────────────────────────────────────────────
  // GET /api/estate/:caseId
  // ─────────────────────────────────────────────
  fastify.get('/:caseId', {
    preHandler: [verifyAccessToken, planEnforcer.requireFeature('family_vault', pool)]
  }, async (request, reply) => {
    try {
      const { caseId } = request.params as Record<string, any>;
      const estateCase = await EstateCaseModel.findById(caseId);

      if (!estateCase) {
        return reply.status(404).send(errorResponse(ERROR_CODES.ESTATE_NOT_FOUND, 'Estate case not found'));
      }

      if (estateCase.filedByUserId !== request.user!.id) {
        return reply.status(403).send(errorResponse(ERROR_CODES.UNAUTHORIZED, 'Access denied'));
      }

      return reply.send(successResponse(estateCase));
    } catch (error) {
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to fetch estate case'));
    }
  });

  // ─────────────────────────────────────────────
  // GET /api/estate/:caseId/assets
  // ─────────────────────────────────────────────
  fastify.get('/:caseId/assets', {
    preHandler: [verifyAccessToken, planEnforcer.requireFeature('family_vault', pool)]
  }, async (request, reply) => {
    try {
      const { caseId } = request.params as Record<string, any>;
      const estateCase = await EstateCaseModel.findById(caseId);

      if (!estateCase) {
        return reply.status(404).send(errorResponse(ERROR_CODES.ESTATE_NOT_FOUND, 'Estate case not found'));
      }

      if (estateCase.filedByUserId !== request.user!.id) {
        return reply.status(403).send(errorResponse(ERROR_CODES.UNAUTHORIZED, 'Access denied'));
      }

      if (estateCase.status !== 'VERIFIED' && estateCase.status !== 'COMPLETE') {
        return reply.status(400).send(errorResponse(ERROR_CODES.ESTATE_NOT_VERIFIED, 'Estate case must be verified before assets can be viewed'));
      }

      const mockDiscoveredAssets = {
        deceasedName: estateCase.deceasedName,
        discoveredAssets: [
          {
            fiType: 'DEPOSIT',
            institutionName: 'State Bank of India',
            accountRef: 'XXXX9876',
            balance: 325000.00,
            currency: 'INR',
          },
          {
            fiType: 'INSURANCE_POLICIES',
            institutionName: 'LIC of India',
            accountRef: 'LIC-8765432',
            balance: 5000000.00,
            currency: 'INR',
          },
          {
            fiType: 'MUTUAL_FUND',
            institutionName: 'HDFC AMC',
            accountRef: 'HDFCMF-321',
            balance: 450000.00,
            currency: 'INR',
          },
        ],
        totalDiscoveredValue: 5775000.00,
      };

      await auditLogger.log(
        request.user!.id,
        'ESTATE_ASSETS_VIEWED',
        'estate_cases',
        caseId,
        request.ip,
        request.headers['user-agent']
      );

      return reply.send(successResponse(mockDiscoveredAssets));
    } catch (error) {
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to fetch estate assets'));
    }
  });

  // ─────────────────────────────────────────────
  // GET /api/estate
  // ─────────────────────────────────────────────
  fastify.get('/', {
    preHandler: [verifyAccessToken, planEnforcer.requireFeature('family_vault', pool)]
  }, async (request, reply) => {
    try {
      const cases = await EstateCaseModel.findByUserId(request.user!.id);
      return reply.send(successResponse({ cases }));
    } catch (error) {
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Failed to fetch estate cases'));
    }
  });
};

const ALLOWED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];

// Returns '' for anything outside the allowlist so client filenames never shape S3 keys
function getExtension(filename: string): string {
  const ext = `.${(filename.split('.').pop() ?? '').toLowerCase()}`;
  return ALLOWED_EXTENSIONS.includes(ext) ? ext : '';
}

export default estateRoutes;
