import { test, expect } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOGO_IDS, institutionLogoId } from '../src/lib/institutionLogos'

// Institution logos on asset cards (src/lib/institutionLogos.ts, public/logos/). The first two
// tests need no server; the last runs with the responsive audit (MOCK_MODE backend + Vite dev
// server, RESP_BASE as there): npm run test:responsive -- institutionLogos

const LOGO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'logos')
const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'

test('every logo id has its PNG, and every PNG is used', () => {
  const files = fs.readdirSync(LOGO_DIR).sort()
  expect(files).toEqual(LOGO_IDS.map((id) => `${id}.png`).sort())
  for (const f of files) {
    const buf = fs.readFileSync(path.join(LOGO_DIR, f))
    expect(buf.subarray(1, 4).toString(), `${f} is a PNG`).toBe('PNG')
    expect(buf.readUInt32BE(16), `${f} width`).toBeGreaterThanOrEqual(32)
  }
})

test('institution names map to the right logo', () => {
  const cases: [string, string | null][] = [
    // Names that contain another bank's name
    ['State Bank of India', 'sbi'], ['Bank of India', 'boi'], ['Central Bank of India', 'cbi'],
    ['Union Bank of India', 'union'], ['City Union Bank Ltd', 'cub'], ['South Indian Bank', 'sib'],
    ['Indian Overseas Bank', 'iob'], ['Indian Bank', null], ['Reserve Bank of India', null],
    ['Punjab & Sind Bank', 'psb'], ['Punjab and Sind Bank', 'psb'], ['Punjab National Bank', 'pnb'],
    ['India Post Payments Bank', 'ippb'], ['Paytm Payments Bank', null],
    // Everyday names, and the mock data's institutions
    ['HDFC Bank', 'hdfc'], ['HDFC AMC', 'hdfc'], ['ICICI Prudential', 'icici'], ['SBI Mutual Fund', 'sbi'],
    ['Axis Bank', 'axis'], ['Kotak Mahindra Bank', 'kotak'], ['Yes Bank', 'yes'], ['IDFC FIRST Bank', 'idfcfirst'],
    ['Jammu & Kashmir Bank', 'jkbank'], ['J&K Bank', 'jkbank'], ['Karur Vysya Bank', 'kvb'], ['Dhanlaxmi Bank', 'dhanlaxmi'],
    ['AU Small Finance Bank', 'au'], ['Airtel Payments Bank', 'airtelbank'], ['Standard Chartered Bank', 'sc'],
    ['LIC of India', 'lic'], ['Zerodha Broking', 'zerodha'], ['Groww', 'groww'], ['Parag Parikh AMC', 'ppfas'],
    ['NSDL CRA', 'nps'], ['PFRDA - NPS', 'nps'], ['EPFO', 'epfo'],
    // Plain substrings must not match (the old lookup gave these LIC's or Yes Bank's logo)
    ['Public Provident Fund', null], ['Republic Finance', null], ['Yesha Traders', null], ['Canaravan Ltd', null],
    ['', null],
  ]
  for (const [name, id] of cases) expect(institutionLogoId(name), name).toBe(id)
})

test('asset cards show the institution logos from this site', async ({ page }) => {
  const elsewhere: string[] = []
  page.on('request', (r) => {
    if (r.resourceType() === 'image' && new URL(r.url()).origin !== new URL(BASE).origin) elsewhere.push(r.url())
  })
  await page.goto(BASE + '/dashboard')
  await page.getByRole('button', { name: 'Asset Discovery' }).click({ timeout: 15_000 })
  const logos = page.locator('main img[src^="/logos/"]')
  await expect(logos.first()).toBeVisible({ timeout: 15_000 })

  const loaded = await logos.evaluateAll((imgs) => imgs.map((i) => {
    const img = i as HTMLImageElement
    return { src: img.getAttribute('src'), ok: img.complete && img.naturalWidth > 0 }
  }))
  expect(loaded.length).toBeGreaterThan(0)
  expect(loaded.filter((l) => !l.ok), 'logos that failed to load').toEqual([])
  expect(elsewhere, 'images fetched from another site').toEqual([])
})
