// Accounts' internal API, /internal/accounts/*: alert preferences and the accounts part of the
// data export, for identity's settings page. Guarded by the service-token hook in
// platform/internalRoutes.ts. Bodies are never logged.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { pool } from '../db/connection'
import { registerInternalRoutes } from '../platform/internalRoutes'
import { errorResponse, successResponse, ERROR_CODES } from '../utils/constants'
import { SettingsError } from '../utils/settingsError'
import { NOTIFICATION_COLUMNS, getNotificationPrefs, updateNotificationPrefs } from './alertPreferences'
import { buildAccountsExport } from './dataExport'
import {
  listUserAssets, countNewBankAccounts, summariseAnomalies, summariseAlerts, summariseTransactions,
} from './scoringInputs'
import {
  listNomineeCandidates, getNomineeStates, getDigilockerUriEnc, addAncestralLandAsset,
  listLandParcelRefs, markLandDigilockerDocs,
} from './legacyAssetApi'
import { enqueueAgentRun } from '../agent/agentRuns'
import { PARTNER_DATA_CALLERS } from '../platform/partnerCallers'
import {
  PARTNER_ASSET_VIEWS, partnerAssets, partnerNetworthHistory, partnerInsuranceGap, partnerInsurancePolicies,
  partnerSalaryCredits, type PartnerAssetView,
} from './partnerData'

/** Services allowed to read encrypted asset columns (account/folio references, nominee names, DigiLocker URIs) */
export const ENCRYPTED_ASSET_CALLERS: readonly string[] = ['legacy']

const IdParam = z.object({ id: z.string().uuid() })
const AssetsQuery = z.object({
  activeOnly: z.enum(['true', 'false']).optional(),
  classes: z.string().regex(/^[A-Z_]+(,[A-Z_]+)*$/).optional(),
})
const NomineeCandidatesQuery = z.object({
  assetIds: z.string().regex(/^[0-9a-f-]{36}(,[0-9a-f-]{36})*$/i).optional(),
  encrypted: z.enum(['true', 'false']).optional(),
  order: z.enum(['value', 'class']).optional(),
})
const NomineeStatesBody = z.object({ assetIds: z.array(z.string().uuid()).max(500) })
const DigilockerQuery = z.object({ subtype: z.string().min(1).max(40) })
const LandDigilockerDocsBody = z.object({
  matches: z.array(z.object({ landRecordId: z.string().uuid(), uriEnc: z.string().min(1).max(4000) })).max(500),
})
const AncestralLandBody = z.object({
  resultId: z.string().uuid(),
  village: z.string().max(200), district: z.string().max(200), state: z.string().max(100),
  surveyNumber: z.string().max(100).nullable(), ownerName: z.string().max(300).nullable(),
  landAreaAcres: z.number().finite().nullable(), confidence: z.number().finite().nullable(),
  portalUrl: z.string().max(1000).nullable(), searchId: z.string().uuid().nullable(),
})
const AgentRunBody = z.object({
  triggerType: z.enum(['consent_granted', 'data_updated', 'user_refresh']),
  metadata: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean()])).default({}),
})
const PartnerAssetsQuery = z.object({ view: z.enum(PARTNER_ASSET_VIEWS as [PartnerAssetView, ...PartnerAssetView[]]) })
const DaysQuery = (def: number) => z.object({ days: z.coerce.number().int().min(1).max(3650).default(def) })
const PrefsBody = z.object({
  changes: z.object(Object.fromEntries(Object.keys(NOTIFICATION_COLUMNS).map(k => [k, z.boolean().optional()]))),
})

export async function registerAccountsInternalRoutes(app: FastifyInstance): Promise<void> {
  await registerInternalRoutes(app, 'accounts', (scope) => {

    scope.get('/users/:id/notification-preferences', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await getNotificationPrefs(pool, p.data.id))
    })

    // Applies the changes with the same prerequisite checks as before; a failed check keeps its
    // status (400/402) and error code so identity can answer the user exactly as it used to.
    scope.put('/users/:id/notification-preferences', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = PrefsBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      try {
        return successResponse(await updateNotificationPrefs(pool, p.data.id, b.data.changes))
      } catch (err) {
        if (err instanceof SettingsError) return reply.status(err.statusCode).send(errorResponse(err.code, err.message))
        throw err
      }
    })

    scope.get('/users/:id/data-export', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await buildAccountsExport(pool, p.data.id))
    })
    // Scoring/read inputs for other services. Values as stored (bigint as string, encrypted columns
    // are not included at all); never account numbers or transaction narrations.
    scope.get('/users/:id/assets', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = AssetsQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({
        assets: await listUserAssets(pool, p.data.id, {
          activeOnly: q.data.activeOnly === 'true',
          classes: q.data.classes ? q.data.classes.split(',') : undefined,
        }),
      })
    })

    // Assets the user could register a nominee on (has_nominee false or unknown). Encrypted columns
    // only with encrypted=true and only for the legacy service.
    scope.get('/users/:id/assets/nominee-candidates', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = NomineeCandidatesQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const encrypted = q.data.encrypted === 'true'
      if (encrypted && !ENCRYPTED_ASSET_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read encrypted asset fields'))
      }
      return successResponse({
        assets: await listNomineeCandidates(pool, p.data.id, {
          assetIds: q.data.assetIds ? q.data.assetIds.split(',') : undefined, encrypted, order: q.data.order,
        }),
      })
    })

    // Nominee flag and encrypted nominee name for assets across users (legacy's verification cron)
    scope.post('/assets/nominee-states', async (request, reply) => {
      const b = NomineeStatesBody.safeParse(request.body)
      if (!b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      if (!ENCRYPTED_ASSET_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read encrypted asset fields'))
      }
      return successResponse({ assets: await getNomineeStates(pool, [...new Set(b.data.assetIds)]) })
    })

    scope.get('/users/:id/assets/digilocker-uri', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DigilockerQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      if (!ENCRYPTED_ASSET_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read encrypted asset fields'))
      }
      return successResponse({ uriEnc: await getDigilockerUriEnc(pool, p.data.id, q.data.subtype) })
    })

    // DigiLocker land documents (legacy matches them to parcels, see legacy/digilockerConnect.ts):
    // the parcels with their survey/khasra numbers still encrypted, and marking the matched ones.
    scope.get('/users/:id/land-records/refs', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      if (!ENCRYPTED_ASSET_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read encrypted asset fields'))
      }
      return successResponse({ parcels: await listLandParcelRefs(pool, p.data.id) })
    })

    scope.post('/users/:id/land-records/digilocker-docs', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = LandDigilockerDocsBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      if (!ENCRYPTED_ASSET_CALLERS.includes(request.serviceCaller?.from ?? '')) {
        return reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not write encrypted asset fields'))
      }
      return successResponse({ updated: await markLandDigilockerDocs(pool, p.data.id, b.data.matches) })
    })

    // Family's confirmed ancestral-search lead becomes a manual land asset. Idempotent per resultId.
    scope.post('/users/:id/assets/ancestral-land', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = AncestralLandBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await addAncestralLandAsset(pool, p.data.id, b.data))
    })

    // Hands a run to the asset-orchestration agent. Keeps enqueueAgentRun's dedupe: a user with a
    // queued run gets that run back (deduped = true). enqueued = false when the hand-off failed.
    scope.post('/users/:id/agent-runs', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const b = AgentRunBody.safeParse(request.body)
      if (!p.success || !b.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      const r = await enqueueAgentRun(p.data.id, b.data.triggerType, b.data.metadata)
      return successResponse(r ? { enqueued: true, runId: r.runId, deduped: r.deduped } : { enqueued: false, runId: null, deduped: false })
    })

    scope.get('/users/:id/assets/new-bank-accounts', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(30).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ days: q.data.days, count: await countNewBankAccounts(pool, p.data.id, q.data.days) })
    })

    scope.get('/users/:id/anomalies/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(30).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseAnomalies(pool, p.data.id, q.data.days))
    })

    scope.get('/users/:id/alerts/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      const q = DaysQuery(90).safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseAlerts(pool, p.data.id, q.data.days))
    })

    scope.get('/users/:id/transactions/summary', async (request, reply) => {
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse(await summariseTransactions(pool, p.data.id))
    })

    // Partner-facing read models for the B2B gateway's legacy transforms (caller `gateway` only):
    // same columns, filters and ordering the gateway used to query itself. See partnerData.ts.
    const partnerGuard = (request: any, reply: any): boolean => {
      if (PARTNER_DATA_CALLERS.includes(request.serviceCaller?.from ?? '')) return true
      reply.status(403).send(errorResponse(ERROR_CODES.FORBIDDEN, 'This service may not read partner data'))
      return false
    }

    scope.get('/users/:id/partner/assets', async (request, reply) => {
      if (!partnerGuard(request, reply)) return
      const p = IdParam.safeParse(request.params)
      const q = PartnerAssetsQuery.safeParse(request.query)
      if (!p.success || !q.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ rows: await partnerAssets(pool, p.data.id, q.data.view) })
    })

    scope.get('/users/:id/partner/networth-history', async (request, reply) => {
      if (!partnerGuard(request, reply)) return
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ rows: await partnerNetworthHistory(pool, p.data.id) })
    })

    scope.get('/users/:id/partner/insurance-gap', async (request, reply) => {
      if (!partnerGuard(request, reply)) return
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ row: await partnerInsuranceGap(pool, p.data.id) })
    })

    scope.get('/users/:id/partner/insurance-policies', async (request, reply) => {
      if (!partnerGuard(request, reply)) return
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ rows: await partnerInsurancePolicies(pool, p.data.id) })
    })

    scope.get('/users/:id/partner/salary-credits', async (request, reply) => {
      if (!partnerGuard(request, reply)) return
      const p = IdParam.safeParse(request.params)
      if (!p.success) return reply.status(400).send(errorResponse(ERROR_CODES.VALIDATION_ERROR, 'Invalid request'))
      return successResponse({ row: await partnerSalaryCredits(pool, p.data.id) })
    })
  })
}
