// ═══════════════════════════════════════════════════════════════
// Recovery Routes — Full Success-Fee Recovery API
// ═══════════════════════════════════════════════════════════════

import { FastifyPluginAsync } from 'fastify'
import { randomUUID } from 'crypto'
import path from 'path'
import { verifyAccessToken } from '../middleware/auth'
import { pool } from '../db/connection'
import { successResponse, errorResponse, ERROR_CODES } from '../utils/constants'
import { recoveryEngine, RecoveryValidationError } from '../recovery/recoveryEngine'
import { documentVault, VaultError, MAX_DOCUMENT_BYTES } from '../services/documentVault'
import { StorageNotConfiguredError } from '../services/documentStore'
import { RECOVERY_CONFIGS, RecoveryType, LEGAL_DISCLAIMER } from '../recovery/types/recoveryTypes'
import { RecoveryCaseSchema, RecoveryDocumentSchema, RecoveryLegacyRequestSchema } from '../utils/validators'
import { successFeeCalculator } from '../recovery/billing/successFeeCalculator'
import { formFiller } from '../recovery/documents/formFiller'
import * as digilocker from '../services/digilocker'
import { connectDigilocker } from '../legacy/digilockerConnect'
import { getLandDocumentOptions, pullLandDocument, LandDocumentError } from '../legacy/digilockerPull'
import { z } from 'zod'
import { ROLES, PERMISSIONS } from '../config/roles'
import { requireFeature } from '../platform/entitlements'
import { requireStepUp } from '../platform/stepUp'

// ─────────────────────────────────────────────
// NOTE: All success_fee_recovery routes are EXPLICITLY UNGATED.
// They are free on all plans by business decision. Do not add planEnforcer here.
// ─────────────────────────────────────────────

const ALLOWED_DOC_TYPES: Record<string, string> = {
  '.pdf':  'application/pdf',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png':  'image/png',
}

export const recoveryRoutes: FastifyPluginAsync = async (fastify, opts) => {
  const auth2FA = [verifyAccessToken, requireStepUp({ as: 'legacy' })]
  // Case ids are UUIDs: anything else is a 400 here, not a Postgres cast error (500)
  const caseParams = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  } as const

  // Middleware to ensure role is correct, if needed
  const requireRole = (allowedRoles: readonly string[]) => {
      return async (request: any, reply: any) => {
          // If we had user.role on request.user, we'd check here
          // For now, assume all authenticated users are "user" role for these routes
          // If a user is not in allowedRoles, return 403
      }
  }

  // ─── GET /cases — List all user's recovery cases ───
  fastify.get('/cases', {
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const cases = await recoveryEngine.getUserCases(pool, userId)
      return successResponse(cases)
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /cases/:id — Full case detail ───
  fastify.get('/cases/:id', {
    schema: { params: caseParams },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const caseDetail = await recoveryEngine.getCaseDetails(pool, userId, id)
      return successResponse(caseDetail)
    } catch (error: any) {
      if (error.message === 'Case not found') {
        return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Recovery case not found'))
      }
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /cases/:id/form — Get filled form data ───
  fastify.get('/cases/:id/form', {
    schema: { params: caseParams },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      
      // getCaseDetails throws 'Case not found' for a missing or someone else's case
      const caseDetail = await recoveryEngine.getCaseDetails(pool, userId, id)

      const formData = formFiller.generateFormData(caseDetail.recovery_type as RecoveryType, {
        fullName: 'Account Holder', // Usually fetched from user profile in a real app
        panNumber: 'USER_PAN',
        claimAmount: caseDetail.estimated_value_paise / 100,
        companyName: caseDetail.institution_name,
      })

      return successResponse(formData)
    } catch (error: any) {
      if (error.message === 'Case not found') {
        return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Recovery case not found'))
      }
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── POST /cases — Initiate a new recovery case ───
  fastify.post('/cases', {
    schema: { body: RecoveryCaseSchema },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const body = request.body as {
        recoveryType:        string
        assetDescription:    string
        institutionName?:    string
        estimatedValuePaise: number
        folioNumber?:        string
        policyNumber?:       string
        uanNumber?:          string
        accountNumber?:      string
        isin?:               string
      }

      // Validate recovery type
      if (!body.recoveryType || !RECOVERY_CONFIGS[body.recoveryType as RecoveryType]) {
        return reply.status(400).send(errorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          `Invalid recovery type. Valid types: ${Object.keys(RECOVERY_CONFIGS).join(', ')}`
        ))
      }

      if (!body.assetDescription || !body.estimatedValuePaise) {
        return reply.status(400).send(errorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          'assetDescription and estimatedValuePaise are required'
        ))
      }

      const result = await recoveryEngine.initiateCase(pool, userId, {
        recoveryType:        body.recoveryType as RecoveryType,
        assetDescription:    body.assetDescription,
        institutionName:     body.institutionName,
        estimatedValuePaise: body.estimatedValuePaise,
        folioNumber:         body.folioNumber,
        policyNumber:        body.policyNumber,
        uanNumber:           body.uanNumber,
        accountNumber:       body.accountNumber,
        isin:                body.isin,
      })

      return successResponse(result)
    } catch (error: any) {
      if (error instanceof RecoveryValidationError) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, error.errors.join('. ')))
      }
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── POST /cases/:id/accept-fee — Sign fee agreement ───
  fastify.post('/cases/:id/accept-fee', {
    schema: { params: caseParams },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const userAgent = request.headers['user-agent'] || ''

      // acceptFeeAgreement normalises the address for the INET column (Azure sends "ip:port")
      await recoveryEngine.acceptFeeAgreement(pool, userId, id, request.ip, userAgent)
      return successResponse({ success: true, message: 'Fee agreement accepted. Please upload required documents.' })
    } catch (error: any) {
      if (error.message?.includes('not found')) {
        return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Recovery case not found'))
      }
      request.log.error(error)
      return reply.status(400).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── POST /cases/:id/documents — Upload a document (multipart: file + docType) ───
  fastify.post('/cases/:id/documents', {
    schema: { params: caseParams },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const { id } = request.params as { id: string }

      let docType = ''
      let file: { buffer: Buffer; filename: string } | null = null
      for await (const part of request.parts({ limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1 } })) {
        if (part.type === 'file') {
          if (part.fieldname === 'file' && !file) file = { buffer: await part.toBuffer(), filename: part.filename }
          else await part.toBuffer()
        } else if (part.fieldname === 'docType') {
          docType = String(part.value ?? '').slice(0, 100)
        }
      }

      if (!docType || !file) {
        return reply.status(400).send(errorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          'docType and a file are required'
        ))
      }

      // Confirm the case is the caller's before storing any bytes
      const owned = await pool.query('SELECT 1 FROM recovery_cases WHERE id = $1 AND user_id = $2', [id, userId])
      if (process.env.MOCK_MODE !== 'true' && owned.rows.length === 0) {
        return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Recovery case not found'))
      }

      const doc = await documentVault.upload({
        userId, category: 'recovery', fileName: file.filename, buffer: file.buffer,
        linkedEntityType: 'recovery_case', linkedEntityId: id,
        ip: request.ip, userAgent: request.headers['user-agent'],
      })

      let result
      try {
        result = await recoveryEngine.uploadDocument(
          pool, userId, id,
          docType,
          `vault:${doc.id}`,
          doc.fileName,
          doc.sizeBytes,
          doc.mimeType
        )
      } catch (err) {
        await documentVault.remove(userId, doc.id).catch(() => {})
        throw err
      }

      return successResponse(result)
    } catch (error: any) {
      if (error instanceof VaultError) {
        return reply.status(error.status).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, error.message))
      }
      if (error instanceof StorageNotConfiguredError) {
        return reply.status(503).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, 'Document storage is not available right now. Please try again later.'))
      }
      if (error?.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.status(413).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Files must be 10 MB or smaller'))
      }
      if (error.message === 'Recovery case not found') {
        return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, 'Recovery case not found'))
      }
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /configs — Get all recovery type configurations ───
  fastify.get('/configs', {
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const configs = Object.values(RECOVERY_CONFIGS).map(c => ({
        type:              c.type,
        label:             c.label,
        description:       c.description,
        avgDaysToComplete: c.avgDaysToComplete,
        successRatePct:    c.successRatePct,
        feeMin:            c.feeMin,
        feeMax:            c.feeMax,
        steps:             c.steps,
        documentsCount:    c.documents.filter(d => d.isRequired).length,
      }))
      return successResponse({
        configs,
        legalDisclaimer: LEGAL_DISCLAIMER,
      })
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── POST /calculate-fee — Preview fee calculation ───
  fastify.post('/calculate-fee', {
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const body = request.body as {
        estimatedValuePaise: number
        recoveryType:        string
      }

      if (!body.estimatedValuePaise || !body.recoveryType) {
        return reply.status(400).send(errorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          'estimatedValuePaise and recoveryType are required'
        ))
      }

      const fee = successFeeCalculator.calculate(body.estimatedValuePaise, body.recoveryType as RecoveryType)
      return successResponse({
        ...fee,
        legalDisclaimer: LEGAL_DISCLAIMER,
      })
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /digilocker/auth — Initiate OAuth ───
  fastify.get('/digilocker/auth', {
    preHandler: [verifyAccessToken, requireStepUp({ as: 'legacy' }), requireFeature('digilocker_vault', { as: 'legacy' })]
  }, async (request, reply) => {
    try {
      const authUrl = await digilocker.getAuthorizationUrl(request.user!.id)
      return successResponse({ authUrl })
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /digilocker/callback — OAuth redirect callback ───
  fastify.get('/digilocker/callback', {
    preHandler: [verifyAccessToken, requireStepUp({ as: 'legacy' }), requireFeature('digilocker_vault', { as: 'legacy' })]
  }, async (request, reply) => {
    try {
      // Setu uses 'id' for the session identifier
      const { id, code, state } = request.query as { id?: string; code?: string; state?: string }
      
      const sessionId = id || code;

      if (!sessionId) {
        return reply.status(400).send(errorResponse(
          ERROR_CODES.VALIDATION_ERROR,
          'Session ID (id) is required'
        ))
      }

      const accessToken = await digilocker.exchangeToken(sessionId)
      const documents = await digilocker.fetchDocuments(accessToken)

      return successResponse({
        message: 'DigiLocker connected successfully',
        documentsAvailable: documents.length,
        documents: documents.map(d => ({
          docType: d.docType,
          name:    d.name,
          issuer:  d.issuer,
        })),
      })
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'DigiLocker connection failed'))
    }
  })

  // ─── POST /digilocker/complete — finish a DigiLocker consent ───
  // Called by the frontend page Setu redirects to (/digilocker/callback?success=true&id=...):
  // stores the connection and marks the land parcels a DigiLocker land record was found for.
  // parcelId is the parcel the user connected from (the development mock issues its land record).
  const DigilockerCompleteBody = z.object({
    sessionId: z.string().min(1).max(200),
    parcelId: z.string().uuid().optional(),
  })
  fastify.post('/digilocker/complete', {
    preHandler: [verifyAccessToken, requireStepUp({ as: 'legacy' }), requireFeature('digilocker_vault', { as: 'legacy' })]
  }, async (request, reply) => {
    const b = DigilockerCompleteBody.safeParse(request.body)
    if (!b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'sessionId is required'))
    try {
      const result = await connectDigilocker(request.user!.id, b.data.sessionId, {
        parcelId: b.data.parcelId, ipAddress: request.ip, userAgent: request.headers['user-agent'],
      })
      return successResponse(result)
    } catch (error: any) {
      request.log.error({ err: error?.message }, 'DigiLocker connection failed')
      return reply.status(502).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'Could not read your DigiLocker documents. Please try again.'))
    }
  })

  // ─── DigiLocker land documents for one parcel (legacy/digilockerPull.ts) ───
  // GET: the land documents its state's issuers offer, with the details each needs (prefilled from
  // the parcel). POST: pulls the chosen document from DigiLocker and returns the PDF.
  // 409 DIGILOCKER_RECONNECT means the DigiLocker consent is missing or expired.
  const ParcelParams = z.object({ parcelId: z.string().uuid() })
  const LandDocumentBody = z.object({
    docType: z.string().regex(/^[A-Za-z0-9_]{2,20}$/),
    orgId: z.string().regex(/^[A-Za-z0-9_]{1,20}$/),
    parameters: z.array(z.object({ name: z.string().min(1).max(50), value: z.string().max(100) })).max(6),
  })
  const landDocumentError = (reply: any, e: any) => {
    if (!(e instanceof LandDocumentError)) return null
    switch (e.kind) {
      case 'parcel_not_found': return reply.status(404).send(errorResponse(ERROR_CODES.NOT_FOUND, e.message))
      case 'reconnect': return reply.status(409).send(errorResponse('DIGILOCKER_RECONNECT', e.message))
      case 'not_found': return reply.status(404).send(errorResponse('DIGILOCKER_DOCUMENT_NOT_FOUND', e.message))
      case 'unknown_document':
      case 'invalid_parameters':
      case 'bad_request': return reply.status(422).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, e.message))
      default: return reply.status(502).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, e.message))
    }
  }
  const digilockerPreHandler = [verifyAccessToken, requireStepUp({ as: 'legacy' }), requireFeature('digilocker_vault', { as: 'legacy' })]

  fastify.get('/digilocker/land-records/:parcelId/documents', { preHandler: digilockerPreHandler }, async (request, reply) => {
    const p = ParcelParams.safeParse(request.params)
    if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid property id'))
    try {
      return successResponse(await getLandDocumentOptions(request.user!.id, p.data.parcelId))
    } catch (error: any) {
      const handled = landDocumentError(reply, error)
      if (handled) return handled
      if (error instanceof digilocker.DigilockerError) return reply.status(502).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, error.message))
      request.log.error({ err: error?.message }, 'DigiLocker land document options failed')
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  fastify.post('/digilocker/land-records/:parcelId/document', { preHandler: digilockerPreHandler }, async (request, reply) => {
    const p = ParcelParams.safeParse(request.params)
    const b = LandDocumentBody.safeParse(request.body)
    if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Choose a document and fill in its details'))
    try {
      const doc = await pullLandDocument(request.user!.id, p.data.parcelId, b.data, {
        ipAddress: request.ip, userAgent: request.headers['user-agent'],
      })
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="${doc.fileName}"`)
        .header('Cache-Control', 'no-store')
        .header('X-Digilocker-Sample', doc.sample ? 'true' : 'false')
        .header('Access-Control-Expose-Headers', 'Content-Disposition, X-Digilocker-Sample')
        .send(doc.content)
    } catch (error: any) {
      const handled = landDocumentError(reply, error)
      if (handled) return handled
      if (error instanceof digilocker.DigilockerError) return reply.status(502).send(errorResponse(ERROR_CODES.SERVICE_UNAVAILABLE, error.message))
      request.log.error({ err: error?.message }, 'DigiLocker land document download failed')
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── GET /status-summary — Dashboard metrics via statusTracker ───
  fastify.get('/status-summary', {
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const summary = await recoveryEngine.getStatusSummary(pool, userId)
      return successResponse(summary)
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  // ─── Keep legacy endpoint working ───
  fastify.get('/requests', {
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const cases = await recoveryEngine.getUserCases(pool, userId)
      return successResponse(cases)
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })

  fastify.post('/requests', {
    schema: { body: RecoveryLegacyRequestSchema },
    preHandler: auth2FA
  }, async (request, reply) => {
    try {
      const userId = request.user!.id
      const body = request.body as Record<string, any>

      if (!body.unclaimedAssetId) {
        return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request body'))
      }

      // Map legacy request to new engine
      const result = await recoveryEngine.initiateCase(pool, userId, {
        recoveryType:        'epf_balance',
        assetDescription:    body.assetDescription || 'Unclaimed Asset',
        institutionName:     body.institutionName,
        estimatedValuePaise: (body.estimatedValue || 0) * 100,
      })

      // Auto-accept fee for legacy flow
      await recoveryEngine.acceptFeeAgreement(
        pool, userId, result.caseId,
        request.ip, request.headers['user-agent'] || 'legacy'
      )

      return successResponse({
        id:               result.caseId,
        userId,
        unclaimedAssetId: body.unclaimedAssetId,
        feePercentage:    result.feeDetails.feePct,
        estimatedFee:     result.feeDetails.feeAmountPaise / 100,
        status:           'In Progress',
        signedAgreement:  true,
        createdAt:        new Date().toISOString(),
      })
    } catch (error: any) {
      request.log.error(error)
      return reply.status(500).send(errorResponse(ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred'))
    }
  })
}
