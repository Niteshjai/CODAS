import axios     from 'axios'
import type { Queryable } from '../../db/types'
import { config } from '../../config'

// ─────────────────────────────────────────────
// Fetch MCA21 Data Tool
// Searches Ministry of Corporate Affairs data
// for directorships and shareholdings linked
// to the user's PAN.
// External call: only reachable when AGENT_ENABLE_EXTERNAL_SOURCES=true
// (the backend has no MCA21 storage yet) AND a real endpoint is configured
// (MCA_API_URL + MCA_API_KEY); otherwise skipped, so the PAN never goes to a
// placeholder host. Never logs the PAN.
// ─────────────────────────────────────────────

interface FetchMCAParams {
  userId: string
  pan?:   string
}

export async function fetchMCADataTool(
  _db: Queryable,
  params: FetchMCAParams
): Promise<any> {
  const { userId, pan } = params

  const api = config.mcaApi()
  if (!api) {
    return {
      success: false,
      skipped: true,
      source:  'mca21',
      error:   'MCA21 is not configured (MCA_API_URL / MCA_API_KEY)',
      companies: [],
    }
  }

  if (!pan) {
    return {
      success: false,
      source:  'mca21',
      error:   'PAN is required for MCA21 search',
      data:    null,
      metadata: { fetchedAt: new Date().toISOString() }
    }
  }

  try {
    const mcaRes = await axios.post(
      api.url,
      { pan },
      { headers: { 'Authorization': `Bearer ${api.key}` }, timeout: 15000 }
    )

    const companies = mcaRes.data?.companies ?? []

    return {
      success:   true,
      source:    'mca21',
      companies,
      metadata: {
        fetchedAt: new Date().toISOString(),
        companiesFound: companies.length,
      }
    }
  } catch (error: any) {
    console.error(`[FetchMCA] Search failed (${error.response?.status ?? 'no status'})`)

    return {
      success:   false,
      source:    'mca21',
      // Status only: an axios message can echo the request
      error:     `MCA21 search failed (${error.response?.status ?? 'no response'})`,
      companies: [],
      metadata: {
        fetchedAt: new Date().toISOString(),
        errorCode: error.response?.status,
      }
    }
  }
}
