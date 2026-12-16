// ═══════════════════════════════════════════════════════════════
// Recovery Engine — Main Orchestrator
// Manages the full lifecycle of asset recovery cases
// ═══════════════════════════════════════════════════════════════

import { randomUUID } from 'crypto'
import { Pool } from 'pg'
import { RECOVERY_CONFIGS, calculateFee, RecoveryType, RecoveryStatus, LEGAL_DISCLAIMER } from './types/recoveryTypes'
import { documentCollector }  from './documents/documentCollector'
import { timelineEstimator }  from './tracking/timelineEstimator'
import { recoveryNotifier }   from './notifications/recoveryNotifier'
import { encryptPII }         from '../utils/encryption'
import { normalizeIp }        from '../utils/clientIp'
import { logger }             from '../utils/logger'

// Newly Integrated Modules
import { dormantBankHandler } from './handlers/dormantBankHandler'
import { epfHandler }         from './handlers/epfHandler'
import { iepfHandler }        from './handlers/iepfHandler'
import { mutualFundHandler }  from './handlers/mutualFundHandler'
import { successFeeCalculator } from './billing/successFeeCalculator'
import { statusTracker }      from './tracking/statusTracker'
import * as digilocker        from '../services/digilocker'
import { AuditLogModel }      from '../models/auditLog'
import { AuditAction }        from '../utils/constants'

// ─────────────────────────────────────────────
// Mock data store (for MOCK_MODE)
// ─────────────────────────────────────────────
interface MockCase {
  id: string
  userId: string
  recoveryType: RecoveryType
  assetDescription: string
  institutionName: string
  status: RecoveryStatus
  estimatedValuePaise: number
  recoveredValuePaise?: number
  feePct: number
  feeAmountPaise: number
  estimatedCompletion: string
  initiatedAt: string
  submittedAt?: string
  completedAt?: string
  createdAt: string
  updatedAt: string
  documents: any[]
  timeline: any[]
  feeAgreementSignedAt?: string
}

const mockCases: MockCase[] = []

/** The submission is missing a field its recovery type needs; the message is safe to show the user. */
export class RecoveryValidationError extends Error {
  constructor(readonly errors: string[]) {
    super(`Validation failed: ${errors.join(', ')}`)
    this.name = 'RecoveryValidationError'
  }
}

// ─────────────────────────────────────────────

export const recoveryEngine = {

  /**
   * Helper to get the correct handler
   */
  getHandler(recoveryType: RecoveryType) {
    if (recoveryType.startsWith('iepf')) return iepfHandler
    if (recoveryType.startsWith('epf')) return epfHandler
    if (recoveryType === 'dormant_bank') return dormantBankHandler
    if (recoveryType === 'mutual_fund') return mutualFundHandler
    return null
  },

  /**
   * Step 1: User clicks "Recover This" on a discovered asset.
   * Creates a recovery case and generates the fee agreement.
   */
  async initiateCase(
    pool:     Pool,
    userId:   string,
    params: {
      recoveryType:         RecoveryType
      assetDescription:     string
      institutionName?:     string
      estimatedValuePaise:  number
      folioNumber?:         string
      policyNumber?:        string
      uanNumber?:           string
      accountNumber?:       string
      isin?:                string
    }
  ) {
    const handler = this.getHandler(params.recoveryType)
    if (handler && handler.validateSubmission) {
      const validation = handler.validateSubmission({
        companyName: params.institutionName,
        dematId: params.accountNumber,
        folioNumber: params.folioNumber,
        uanNumber: params.uanNumber,
        bankName: params.institutionName,
        accountNumber: params.accountNumber,
        policyNumber: params.policyNumber,
      } as any)
      if (!validation.valid) {
        throw new RecoveryValidationError(validation.errors)
      }
    }

    const config = handler?.getProcessingSteps 
        ? handler.getProcessingSteps(params.recoveryType as never) 
        : RECOVERY_CONFIGS[params.recoveryType]

    const feeDetails = successFeeCalculator.calculate(params.estimatedValuePaise, params.recoveryType)

    const agreementText = generateAgreementText(
      params.assetDescription,
      params.institutionName ?? 'the institution',
      params.estimatedValuePaise,
      feeDetails.feePct,
      feeDetails.feeAmountPaise,
      (config as any).estimatedDays || (config as any).avgDaysToComplete || 30
    )

    // Mock mode
    if (process.env.MOCK_MODE === 'true') {
      // A real UUID: the audit log and the case routes (params schema) both require one
      const caseId = randomUUID()
      const now = new Date().toISOString()
      const estDate = new Date()
      estDate.setDate(estDate.getDate() + ((config as any).estimatedDays || (config as any).avgDaysToComplete || 30))

      const documents = RECOVERY_CONFIGS[params.recoveryType].documents.map((d, i) => ({
        id:          `doc-${caseId}-${i}`,
        doc_type:    d.docType,
        doc_label:   d.label,
        is_required: d.isRequired,
        is_received: d.canAutoFetch,
        is_verified: false,
        auto_fetched:d.canAutoFetch,
        notes:       d.helpText,
        uploaded_at: d.canAutoFetch ? now : null,
      }))

      const mockCase: MockCase = {
        id:                  caseId,
        userId,
        recoveryType:        params.recoveryType,
        assetDescription:    params.assetDescription,
        institutionName:     params.institutionName ?? '',
        status:              'pending_agreement',
        estimatedValuePaise: params.estimatedValuePaise,
        feePct:              feeDetails.feePct,
        feeAmountPaise:      feeDetails.feeAmountPaise,
        estimatedCompletion: estDate.toISOString().split('T')[0],
        initiatedAt:         now,
        createdAt:           now,
        updatedAt:           now,
        documents,
        timeline: [{
          title:       'Recovery initiated',
          description: `Recovery case opened for ${params.assetDescription}. Please review and accept the success fee agreement.`,
          to_status:   'pending_agreement',
          created_at:  now,
        }],
      }

      mockCases.push(mockCase)

      await AuditLogModel.insert({
        userId,
        action: 'CREATE_RECORD',
        entityType: 'recovery_case',
        entityId: caseId,
        metadata: { status: 'pending_agreement' }
      })

      return {
        caseId,
        feeDetails,
        config: {
          label:             config.label,
          avgDaysToComplete: (config as any).estimatedDays || (config as any).avgDaysToComplete,
          successRatePct:    (config as any).successRatePct || 90,
          steps:             config.steps,
          govPortalUrl:      (config as any).govPortalUrl,
        },
        agreementText,
      }
    }

    // Real DB mode
    const result = await pool.query(`
      INSERT INTO recovery_cases (
        user_id, recovery_type,
        asset_description, institution_name,
        estimated_value_paise,
        folio_number_enc, policy_number_enc,
        uan_number_enc, account_number_enc,
        isin, status, fee_pct, fee_amount_paise,
        estimated_completion
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
        'pending_agreement',$11,$12,
        CURRENT_DATE + $13 * INTERVAL '1 day'
      )
      RETURNING id
    `, [
      userId,
      params.recoveryType,
      params.assetDescription,
      params.institutionName,
      params.estimatedValuePaise,
      params.folioNumber  ? encryptPII(params.folioNumber)  : null,
      params.policyNumber ? encryptPII(params.policyNumber) : null,
      params.uanNumber    ? encryptPII(params.uanNumber)    : null,
      params.accountNumber? encryptPII(params.accountNumber): null,
      params.isin,
      feeDetails.feePct,
      feeDetails.feeAmountPaise,
      (config as any).estimatedDays || (config as any).avgDaysToComplete || 30
    ])

    const caseId = result.rows[0].id

    await documentCollector.createChecklist(pool, caseId, userId, params.recoveryType)

    await logTimeline(pool, caseId, userId, null, 'pending_agreement',
      'Recovery initiated',
      `Recovery case opened for ${params.assetDescription}. Please review and accept the success fee agreement.`
    )

    await AuditLogModel.insert({
        userId,
        action: 'CREATE_RECORD',
        entityType: 'recovery_case',
        entityId: caseId,
        metadata: { status: 'pending_agreement' }
    })

    return {
      caseId,
      feeDetails,
      config: {
        label:             config.label,
        avgDaysToComplete: (config as any).estimatedDays || (config as any).avgDaysToComplete,
        successRatePct:    (config as any).successRatePct || 90,
        steps:             config.steps,
        govPortalUrl:      (config as any).govPortalUrl,
      },
      agreementText,
    }
  },

  /**
   * Step 2: User accepts the success fee agreement.
   */
  async acceptFeeAgreement(
    pool:      Pool,
    userId:    string,
    caseId:    string,
    ipAddress: string | null | undefined,
    userAgent: string
  ) {
    // user_ip is INET: strip the ":port" Azure appends to IPv4 clients, and store NULL for
    // anything that isn't an address rather than failing the cast (and the acceptance)
    const userIp = normalizeIp(ipAddress)

    // Mock mode
    if (process.env.MOCK_MODE === 'true') {
      const mc = mockCases.find(c => c.id === caseId && c.userId === userId)
      if (!mc) throw new Error('Recovery case not found')
      if (mc.status !== 'pending_agreement') throw new Error('Agreement already accepted')

      mc.status = 'documents_collecting'
      mc.feeAgreementSignedAt = new Date().toISOString()
      mc.updatedAt = new Date().toISOString()
      mc.timeline.push({
        title:       'Fee agreement signed',
        description: `You agreed to a ${mc.feePct}% success fee. We will only charge after money reaches your account. Now collecting required documents.`,
        to_status:   'documents_collecting',
        created_at:  new Date().toISOString(),
      })
      await AuditLogModel.insert({
        userId, action: 'UPDATE_RECORD', entityType: 'recovery_case', entityId: caseId,
        metadata: { status: 'documents_collecting', ipAddress: userIp, userAgent }
      })
      return
    }

    const caseRow = await getCaseOrThrow(pool, caseId, userId)
    if (caseRow.status !== 'pending_agreement') {
      throw new Error('Agreement already accepted')
    }

    const feeDetails = successFeeCalculator.calculate(caseRow.estimated_value_paise, caseRow.recovery_type)
    const handler = this.getHandler(caseRow.recovery_type)
    const config = handler?.getProcessingSteps 
        ? handler.getProcessingSteps(caseRow.recovery_type as never) 
        : RECOVERY_CONFIGS[caseRow.recovery_type as RecoveryType]

    const agreementText = generateAgreementText(
      caseRow.asset_description,
      caseRow.institution_name,
      caseRow.estimated_value_paise,
      feeDetails.feePct,
      feeDetails.feeAmountPaise,
      (config as any).estimatedDays || (config as any).avgDaysToComplete || 30
    )

    await pool.query(`
      INSERT INTO recovery_fee_agreements (
        case_id, user_id, fee_pct,
        estimated_fee_paise, agreement_text,
        user_ip, user_agent
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)
    `, [caseId, userId, feeDetails.feePct, feeDetails.feeAmountPaise, agreementText, userIp, userAgent])

    await pool.query(`
      UPDATE recovery_cases
      SET status = 'documents_collecting',
          fee_agreement_signed_at = NOW(),
          initiated_at = NOW(),
          updated_at = NOW()
      WHERE id = $1
    `, [caseId])

    await logTimeline(pool, caseId, userId,
      'pending_agreement', 'documents_collecting',
      'Fee agreement signed',
      `You agreed to a ${feeDetails.feePct}% success fee. We will only charge after money reaches your account. Now collecting required documents.`
    )

    await AuditLogModel.insert({
        userId, action: 'UPDATE_RECORD', entityType: 'recovery_case', entityId: caseId,
        metadata: { status: 'documents_collecting', ipAddress: userIp, userAgent }
    })

    // Simulated Digilocker fetch — never in production, where 'mock-token' would hit the real gateway
    if (process.env.NODE_ENV !== 'production') try {
        const docs = await digilocker.fetchDocuments('mock-token');
        if (docs && docs.length > 0) {
            for(let doc of docs) {
                const docReq = await pool.query('SELECT * FROM recovery_documents WHERE case_id = $1 AND doc_type = $2', [caseId, doc.docType])
                if (docReq.rows.length > 0) {
                    await this.uploadDocument(pool, userId, caseId, doc.docType, doc.uri, doc.name, 1000, 'application/pdf');
                }
            }
        }
    } catch(e) {
        // ignore
    }

    await documentCollector.autoFetchDigiLocker(pool, caseId, userId)

    await recoveryNotifier.send(pool, caseId, userId, {
      channel: 'push',
      title:   'Recovery started!',
      body:    'Please upload the required documents to proceed.'
    })
  },

  /**
   * Step 3: User uploads a document.
   */
  async uploadDocument(
    pool:          Pool,
    userId:        string,
    caseId:        string,
    docType:       string,
    s3Key:         string,
    fileName:      string,
    fileSizeBytes: number,
    mimeType:      string
  ): Promise<{ allDocumentsComplete: boolean }> {
    // Mock mode
    if (process.env.MOCK_MODE === 'true') {
      const mc = mockCases.find(c => c.id === caseId && c.userId === userId)
      if (!mc) throw new Error('Recovery case not found')

      const doc = mc.documents.find(d => d.doc_type === docType)
      if (doc) {
        doc.is_received = true
        doc.file_name = fileName
        doc.uploaded_at = new Date().toISOString()
      }

      const requiredDocs = mc.documents.filter(d => d.is_required)
      const allComplete = requiredDocs.every(d => d.is_received)

      if (allComplete && mc.status === 'documents_collecting') {
        mc.status = 'documents_complete'
        mc.updatedAt = new Date().toISOString()
        mc.timeline.push({
          title:       'All documents received',
          description: 'All required documents collected. Our team will now prepare and submit your claim.',
          to_status:   'documents_complete',
          created_at:  new Date().toISOString(),
        })
        await AuditLogModel.insert({
            userId, action: 'UPDATE_RECORD', entityType: 'recovery_case', entityId: caseId,
            metadata: { status: 'documents_complete', event: 'all_docs_received' }
        })
      }

      return { allDocumentsComplete: allComplete }
    }

    // caseId comes from the URL: confirm ownership before touching documents or case status
    await getCaseOrThrow(pool, caseId, userId)

    // Real DB mode
    await pool.query(`
      UPDATE recovery_documents
      SET is_received  = true,
          s3_key       = $3,
          file_name    = $4,
          file_size_bytes = $5,
          mime_type    = $6,
          uploaded_at  = NOW()
      WHERE case_id = $1
      AND doc_type  = $2
      AND user_id   = $7
    `, [caseId, docType, s3Key, fileName, fileSizeBytes, mimeType, userId])

    await AuditLogModel.insert({
        userId, action: 'UPLOAD_DOCUMENT', entityType: 'recovery_document', entityId: caseId,
        metadata: { docType, fileName }
    })

        const docsStatus = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE is_required = true)  AS required_total,
        COUNT(*) FILTER (WHERE is_required = true AND is_received = true) AS required_received
      FROM recovery_documents
      WHERE case_id = $1 AND user_id = $2
    `, [caseId, userId])

    const total    = parseInt(docsStatus.rows[0].required_total)
    const received = parseInt(docsStatus.rows[0].required_received)
    const allComplete = received >= total && total > 0;

    if (allComplete) {
      await pool.query(`
        UPDATE recovery_cases
        SET status = 'documents_complete', updated_at = NOW()
        WHERE id = $1 AND user_id = $2 AND status = 'documents_collecting'
      `, [caseId, userId])

      await logTimeline(pool, caseId, userId,
        'documents_collecting', 'documents_complete',
        'All documents received',
        'All required documents collected. Our team will now prepare and submit your claim.'
      )

      await AuditLogModel.insert({
          userId, action: 'UPDATE_RECORD', entityType: 'recovery_case', entityId: caseId,
          metadata: { status: 'documents_complete', event: 'all_docs_received' }
      })
    }

    return { allDocumentsComplete: allComplete }
  },

  /**
   * Get full case details for user.
   */
  async getCaseDetails(
    pool:   Pool,
    userId: string,
    caseId: string
  ) {
    // Mock mode
    if (process.env.MOCK_MODE === 'true') {
      const mc = mockCases.find(c => c.id === caseId && c.userId === userId)
      if (!mc) throw new Error('Case not found')

      const handler = this.getHandler(mc.recoveryType)
      const config = handler?.getProcessingSteps 
          ? handler.getProcessingSteps(mc.recoveryType as never) 
          : RECOVERY_CONFIGS[mc.recoveryType]
          
      const feeDetails = successFeeCalculator.calculate(mc.estimatedValuePaise, mc.recoveryType)
      const progress = timelineEstimator.getProgressPercentage(mc.status)
      const estimate = timelineEstimator.estimateCompletion(mc.recoveryType, mc.status, mc.submittedAt)

      const requiredDocs = mc.documents.filter(d => d.is_required)
      const receivedDocs = requiredDocs.filter(d => d.is_received)

      return {
        id:                   mc.id,
        recovery_type:        mc.recoveryType,
        asset_description:    mc.assetDescription,
        institution_name:     mc.institutionName,
        status:               mc.status,
        estimated_value_paise:mc.estimatedValuePaise,
        recovered_value_paise:mc.recoveredValuePaise,
        fee_pct:              mc.feePct,
        fee_amount_paise:     mc.feeAmountPaise,
        estimated_completion: mc.estimatedCompletion,
        submitted_at:         mc.submittedAt,
        completed_at:         mc.completedAt,
        created_at:           mc.createdAt,
        config: {
          label:             config.label,
          avgDaysToComplete: (config as any).estimatedDays || (config as any).avgDaysToComplete,
          successRatePct:    (config as any).successRatePct || 90,
          steps:             config.steps,
          govPortalUrl:      (config as any).govPortalUrl,
        },
        documents:    mc.documents,
        docsComplete: receivedDocs.length,
        docsTotal:    requiredDocs.length,
        timeline:     mc.timeline,
        feeDetails,
        progress,
        estimate,
        legalDisclaimer: LEGAL_DISCLAIMER,
      }
    }

    // Real DB mode
    const [caseResult, docsResult, timelineResult] = await Promise.all([
      pool.query('SELECT * FROM recovery_cases WHERE id=$1 AND user_id=$2', [caseId, userId]),
      pool.query(
        `SELECT id, doc_type, doc_label, is_required, is_received, is_verified,
                file_name, uploaded_at, auto_fetched, notes
         FROM recovery_documents WHERE case_id=$1 ORDER BY is_required DESC, doc_type`,
        [caseId]
      ),
      pool.query(
        `SELECT title, description, to_status, created_at
         FROM recovery_timeline
         WHERE case_id=$1 AND is_user_visible=true ORDER BY created_at ASC`,
        [caseId]
      )
    ])

    if (!caseResult.rows[0]) throw new Error('Case not found')

    const rc     = caseResult.rows[0]
    
    const handler = this.getHandler(rc.recovery_type as RecoveryType)
    const config = handler?.getProcessingSteps 
        ? handler.getProcessingSteps(rc.recovery_type as never) 
        : RECOVERY_CONFIGS[rc.recovery_type as RecoveryType]
        
    const feeDetails = rc.recovered_value_paise
      ? successFeeCalculator.calculate(rc.recovered_value_paise, rc.recovery_type)
      : successFeeCalculator.calculate(rc.estimated_value_paise, rc.recovery_type)
    const progress = timelineEstimator.getProgressPercentage(rc.status)
    const estimate = timelineEstimator.estimateCompletion(rc.recovery_type, rc.status, rc.submitted_at)

    return {
      ...rc,
      config: {
        label:             config.label,
        avgDaysToComplete: (config as any).estimatedDays || (config as any).avgDaysToComplete,
        successRatePct:    (config as any).successRatePct || 90,
        steps:             config.steps,
        govPortalUrl:      (config as any).govPortalUrl,
      },
      documents:    docsResult.rows,
      docsComplete: docsResult.rows.filter((d: any) => d.is_required && d.is_received).length,
      docsTotal:    docsResult.rows.filter((d: any) => d.is_required).length,
      timeline:     timelineResult.rows,
      feeDetails,
      progress,
      estimate,
      legalDisclaimer: LEGAL_DISCLAIMER,
    }
  },

  /**
   * List all active cases for user dashboard.
   */
  async getUserCases(
    pool:   Pool,
    userId: string
  ) {
    // Mock mode
    if (process.env.MOCK_MODE === 'true') {
      return mockCases
        .filter(c => c.userId === userId && c.status !== 'withdrawn')
        .map(mc => {
          const handler = this.getHandler(mc.recoveryType)
          const config = handler?.getProcessingSteps 
              ? handler.getProcessingSteps(mc.recoveryType as never) 
              : RECOVERY_CONFIGS[mc.recoveryType]
              
          const requiredDocs = mc.documents.filter(d => d.is_required)
          const receivedDocs = requiredDocs.filter(d => d.is_received)
          const progress = timelineEstimator.getProgressPercentage(mc.status)
          const estimate = timelineEstimator.estimateCompletion(mc.recoveryType, mc.status, mc.submittedAt)

          return {
            id:                    mc.id,
            recovery_type:         mc.recoveryType,
            asset_description:     mc.assetDescription,
            institution_name:      mc.institutionName,
            status:                mc.status,
            estimated_value_paise: mc.estimatedValuePaise,
            recovered_value_paise: mc.recoveredValuePaise,
            fee_pct:               mc.feePct,
            fee_amount_paise:      mc.feeAmountPaise,
            estimated_completion:  mc.estimatedCompletion,
            submitted_at:          mc.submittedAt,
            completed_at:          mc.completedAt,
            created_at:            mc.createdAt,
            docs_total:            requiredDocs.length,
            docs_received:         receivedDocs.length,
            progress,
            estimate,
            config: {
              label:          config.label,
              successRatePct: (config as any).successRatePct || 90,
            },
            legalDisclaimer: LEGAL_DISCLAIMER,
          }
        })
    }

    // Real DB mode
    const result = await pool.query(`
      SELECT
        rc.id, rc.recovery_type, rc.asset_description,
        rc.institution_name, rc.status,
        rc.estimated_value_paise, rc.recovered_value_paise,
        rc.fee_pct, rc.fee_amount_paise,
        rc.estimated_completion, rc.submitted_at,
        rc.completed_at, rc.created_at,
        (SELECT COUNT(*) FROM recovery_documents rd WHERE rd.case_id = rc.id AND rd.is_required = true) AS docs_total,
        (SELECT COUNT(*) FROM recovery_documents rd WHERE rd.case_id = rc.id AND rd.is_required = true AND rd.is_received = true) AS docs_received
      FROM recovery_cases rc
      WHERE rc.user_id = $1 AND rc.status != 'withdrawn'
      ORDER BY
        CASE rc.status
          WHEN 'amount_credited' THEN 1
          WHEN 'additional_docs_needed' THEN 2
          WHEN 'documents_collecting' THEN 3
          WHEN 'submitted' THEN 4
          WHEN 'under_review' THEN 5
          ELSE 6
        END,
        rc.created_at DESC
    `, [userId])

    return result.rows.map((rc: any) => {
      const handler = this.getHandler(rc.recovery_type as RecoveryType)
      const config = handler?.getProcessingSteps 
          ? handler.getProcessingSteps(rc.recovery_type as never) 
          : RECOVERY_CONFIGS[rc.recovery_type as RecoveryType]
          
      const progress = timelineEstimator.getProgressPercentage(rc.status)
      const estimate = timelineEstimator.estimateCompletion(rc.recovery_type, rc.status, rc.submitted_at)
      return {
        ...rc,
        progress,
        estimate,
        config: {
          label:          config?.label,
          successRatePct: (config as any)?.successRatePct || 90,
        },
        legalDisclaimer: LEGAL_DISCLAIMER,
      }
    })
  },

  /**
   * Get aggregate recovery status summary for a user.
   * Delegates to statusTracker for dashboard metrics.
   */
  async getStatusSummary(pool: Pool, userId: string) {
    return statusTracker.getStatusSummary(pool, userId)
  },

  /**
   * Poll all pending cases and update statuses.
   * Called periodically by the recovery worker / cron.
   */
  async pollPendingCases(pool: Pool) {
    return statusTracker.checkAllPendingCases(pool)
  },
}

// ── Helpers ──

function generateAgreementText(
  assetDescription:    string,
  institutionName:     string,
  estimatedValuePaise: number,
  feePct:              number,
  feeAmountPaise:      number,
  avgDays:             number
): string {
  const entityName = process.env.LEGAL_ENTITY_NAME || 'AssetMap Recovery Services Pvt. Ltd.'
  return `
${entityName.toUpperCase()} — SUCCESS FEE AGREEMENT

Asset to be recovered: ${assetDescription}
Institution: ${institutionName}
Estimated value: ₹${fmtPaise(estimatedValuePaise)}

SUCCESS FEE TERMS:
${entityName} will charge ${feePct}% of the actual amount recovered, estimated at ₹${fmtPaise(feeAmountPaise)} plus 18% GST.

The success fee is charged ONLY after the money has been confirmed credited to your bank account. You pay nothing upfront. If recovery fails, you pay nothing.

PROCESS:
${entityName} will assist with document preparation, form filling, and submission tracking. The estimated timeline is ${avgDays} days. Actual timeline depends on government processing times outside our control.

DISCLAIMER:
${LEGAL_DISCLAIMER}

By accepting, you confirm you have read and understood these terms.
  `.trim()
}

async function getCaseOrThrow(pool: Pool, caseId: string, userId: string) {
  const result = await pool.query(
    'SELECT * FROM recovery_cases WHERE id=$1 AND user_id=$2',
    [caseId, userId]
  )
  if (!result.rows[0]) throw new Error('Recovery case not found')
  return result.rows[0]
}

async function logTimeline(
  pool:        Pool,
  caseId:      string,
  userId:      string,
  fromStatus:  string | null,
  toStatus:    string,
  title:       string,
  description: string
): Promise<void> {
  if (process.env.MOCK_MODE === 'true') return
  await pool.query(`
    INSERT INTO recovery_timeline (
      case_id, user_id, from_status, to_status, title, description
    ) VALUES ($1,$2,$3,$4,$5,$6)
  `, [caseId, userId, fromStatus, toStatus, title, description])
}

function fmtPaise(paise: number): string {
  const v = paise / 100
  if (v >= 10000000) return `${(v / 10000000).toFixed(2)} Cr`
  if (v >= 100000)   return `${(v / 100000).toFixed(1)} L`
  return v.toLocaleString('en-IN', { maximumFractionDigits: 0 })
}
