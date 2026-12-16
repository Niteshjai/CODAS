import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { stepNow, totp } from './totp'

// Responsive audit: visits every consumer route (and the reachable console pages) at phone, tablet
// and desktop widths and checks for horizontal page scroll, elements poking past the right edge,
// tiny text / tap targets (phones), and that menus and dialogs fit the viewport.
//
// Needs the app running (it is NOT part of CI): backend with MOCK_MODE=true (a mock user is
// injected, so authenticated pages render) and the Vite dev server. Run: npm run test:responsive
//   RESP_BASE   frontend origin            (default http://localhost:5173)
//   RESP_API    backend origin             (default http://localhost:3000)
//   RESP_PHASE  folder name for screenshots (default "after")
//   RESP_SHOTS  screenshot root            (default test-results/responsive-shots)
//   RESP_ONLY   substring filter on route names (e.g. "dashboard")
//   RESP_CONSOLE=1  also audit the institution console: creates a throwaway org through the gateway
//                   e2e fixture (gateway on :3001, local DB only), enrols its owner, and removes it after
//   RESP_GATEWAY_DIR  b2b_gateway checkout with node_modules (default ../../b2b_gateway)

const BASE = process.env.RESP_BASE ?? 'http://localhost:5173'
const API = process.env.RESP_API ?? 'http://localhost:3000'
const PHASE = process.env.RESP_PHASE ?? 'after'
const SHOTS = path.resolve(process.env.RESP_SHOTS ?? 'test-results/responsive-shots', PHASE)
const ONLY = process.env.RESP_ONLY
const WIDTHS = process.env.RESP_WIDTHS ? process.env.RESP_WIDTHS.split(',').map(Number) : [320, 375, 414, 768, 834, 1024, 1280, 1440]
const PHONE_MAX = 480
const HEIGHT = 800

interface Interaction {
  name: string
  run: (page: Page) => Promise<void>
}
interface RouteDef {
  name: string
  path: string | ((ids: Ids) => string)
  unauth?: boolean
  interactions?: Interaction[]
}
interface Ids {
  asset: string
  broker: string
}

const clickIf = async (page: Page, selector: string) => {
  const el = page.locator(selector).first()
  if (await el.isVisible().catch(() => false)) {
    await el.click({ timeout: 3000 }).catch(() => undefined)
    await page.waitForTimeout(500)
  }
}

const dashTab = (tab: string): RouteDef => ({
  name: `dashboard-${tab}`,
  path: `/dashboard?tab=${tab}`,
  interactions: tab === 'overview'
    ? [
        { name: 'sidebar-drawer', run: (p) => clickIf(p, 'button[aria-label="Open sidebar"]') },
        { name: 'add-asset', run: (p) => clickIf(p, 'button:has-text("Add"):visible') },
      ]
    : undefined,
})

const ROUTES: RouteDef[] = [
  { name: 'landing', path: '/', unauth: true },
  { name: 'login', path: '/login', unauth: true },
  { name: 'consent', path: '/consent' },
  { name: 'consent-callback', path: '/consent/callback' },
  ...['overview', 'discovery', 'land', 'unclaimed', 'audit', 'services', 'analytics', 'will', 'family', 'loan', 'insurance', 'ancestral', 'documents'].map(dashTab),
  { name: 'asset-detail', path: (i) => `/asset/${i.asset}` },
  { name: 'broker', path: (i) => `/broker/${i.broker}` },
  { name: 'estate', path: '/estate' },
  { name: 'report', path: '/report' },
  { name: 'profile', path: '/profile' },
  { name: 'settings', path: '/settings' },
  { name: 'settings-2fa', path: '/settings/2fa' },
  { name: 'settings-2fa-totp', path: '/settings/2fa/totp' },
  { name: 'settings-2fa-email', path: '/settings/2fa/email' },
  {
    name: 'help',
    path: '/help',
    interactions: [{ name: 'support-chat', run: (p) => clickIf(p, 'button:has-text("Chat"):visible, button:has-text("Support"):visible') }],
  },
  { name: 'unclaimed', path: '/unclaimed' },
  { name: 'nominee', path: '/nominee' },
  { name: 'nominee-update', path: '/nominee/update' },
  { name: 'family-join', path: '/family/join' },
  { name: 'pricing', path: '/pricing' },
  { name: 'billing', path: '/billing' },
  { name: 'insurance-gap', path: '/insurance/gap' },
  { name: 'loan-eligibility', path: '/loan/eligibility' },
  { name: 'ancestral', path: '/ancestral' },
  { name: 'not-found', path: '/definitely-not-a-page' },
]

const openIf = (selector: string) => (p: Page) => clickIf(p, selector)
// Set by the console setup below (RESP_CONSOLE=1) before any console route is visited
let consoleStatementId = ''
const CONSOLE_PUBLIC: RouteDef[] = [
  { name: 'console-login', path: '/console/login', unauth: true },
  { name: 'console-accept-invite', path: '/console/accept-invite', unauth: true },
]
const CONSOLE_ROUTES: RouteDef[] = [
  { name: 'console-overview', path: '/console/overview', interactions: [{ name: 'menu-drawer', run: openIf('button[aria-label="Open menu"]') }] },
  { name: 'console-keys', path: '/console/keys', interactions: [{ name: 'create-key', run: openIf('[data-testid=create-key]') }] },
  { name: 'console-webhooks', path: '/console/webhooks' },
  { name: 'console-consents', path: '/console/consents' },
  { name: 'console-customers', path: '/console/customers' },
  { name: 'console-assessments', path: '/console/assessments' },
  { name: 'console-billing', path: '/console/billing' },
  // Statement pages: the detail page is for the analysed synthetic PDF statement the gateway fixture seeds (consoleStatementId)
  { name: 'console-statements', path: '/console/statements', interactions: [{ name: 'upload-dialog', run: openIf('button:has-text("Upload statement")') }] },
  { name: 'console-statement-detail', path: () => `/console/statements/${consoleStatementId}`, interactions: [{ name: 'show-on-page', run: openIf('button:has-text("Show on the page")') }] },
  { name: 'console-statement-review-stats', path: '/console/statement-review-stats' },
  { name: 'console-audit', path: '/console/audit' },
  { name: 'console-team', path: '/console/team', interactions: [{ name: 'invite', run: openIf('button:has-text("Invite member")') }] },
  { name: 'console-branding', path: '/console/branding' },
  { name: 'console-account', path: '/console/account' },
]

/** Runs in the page: collects every measurement in one pass. */
function measure(phone: boolean) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const doc = document.documentElement
  const describe = (el: Element) => {
    const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''
    const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
    return `${el.tagName.toLowerCase()}${(el as HTMLElement).id ? '#' + (el as HTMLElement).id : ''}${cls ? '.' + cls.trim().split(/\s+/).slice(0, 4).join('.') : ''}${text ? ` "${text}"` : ''}`
  }
  const visible = (el: Element, r: DOMRect, cs: CSSStyleDeclaration) =>
    r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.01
  // Is the element inside a scroller/clipper that is itself within the viewport? Then it cannot
  // widen the page (an intentional overflow-x-auto strip, or decoration clipped by overflow-hidden).
  const contained = (el: Element): 'scroll' | 'clip' | null => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p)
      if (cs.position === 'fixed') return null
      if (['auto', 'scroll', 'hidden', 'clip'].includes(cs.overflowX)) {
        const pr = p.getBoundingClientRect()
        if (pr.right <= vw + 1 && pr.left >= -1) return ['auto', 'scroll'].includes(cs.overflowX) ? 'scroll' : 'clip'
      }
    }
    return null
  }
  // Content with text (or a control) cut off by overflow:hidden past the viewport edge is a real
  // bug: it is unreachable. Purely decorative boxes are fine.
  const meaningful = (el: Element) =>
    el.matches('a, button, input, select, textarea, img, canvas, video, [role=button]') ||
    Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0)
  const fixedTree = (el: Element) => {
    for (let p: Element | null = el; p; p = p.parentElement) if (getComputedStyle(p).position === 'fixed') return true
    return false
  }
  const overflowing: string[] = []
  const smallText: string[] = []
  const smallTargets: string[] = []
  const clipped: string[] = []
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    if (['SCRIPT', 'STYLE', 'PATH', 'CIRCLE', 'LINE', 'RECT', 'G', 'DEFS', 'TSPAN', 'POLYLINE', 'POLYGON', 'ELLIPSE', 'LINEARGRADIENT', 'STOP', 'CLIPPATH'].includes(el.tagName.toUpperCase())) continue
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    if (!visible(el, r, cs)) continue
    if (r.right > vw + 1) {
      const c = contained(el)
      // offscreen closed drawers use transforms and are not part of the scroll width
      if (!c && !(fixedTree(el) && r.left >= vw)) overflowing.push(`${describe(el)} [${Math.round(r.left)}..${Math.round(r.right)}]`)
      else if (c === 'clip' && r.left < vw - 4 && meaningful(el) && !el.closest('[aria-hidden=true], .leaflet-container')) overflowing.push(`(clipped) ${describe(el)} [${Math.round(r.left)}..${Math.round(r.right)}]`)
    }
    if (phone) {
      const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0)
      if (own && parseFloat(cs.fontSize) < 12) smallText.push(`${describe(el)} ${cs.fontSize}`)
      const interactive = el.matches('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=switch], [role=checkbox]')
      if (interactive && (r.width < 32 || r.height < 32) && r.right > 0 && r.left < vw) smallTargets.push(`${describe(el)} ${Math.round(r.width)}x${Math.round(r.height)}`)
    }
    // content cut off by overflow:hidden without an ellipsis (scrolling containers are fine)
    if (['hidden', 'clip'].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 2 && cs.textOverflow !== 'ellipsis' && el.clientWidth > 0) {
      clipped.push(`${describe(el)} scroll ${el.scrollWidth} > client ${el.clientWidth}`)
    }
  }
  return {
    vw,
    vh,
    scrollWidth: Math.max(doc.scrollWidth, document.body.scrollWidth),
    overflowing: overflowing.slice(0, 15),
    overflowingCount: overflowing.length,
    smallText: smallText.slice(0, 10),
    smallTextCount: smallText.length,
    smallTargets: smallTargets.slice(0, 10),
    smallTargetsCount: smallTargets.length,
    clipped: clipped.slice(0, 10),
    clippedCount: clipped.length,
  }
}

/** Open dialogs/drawers must fit the viewport, and scroll when their content is taller. */
function layerFit() {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const problems: string[] = []
  const layers = Array.from(document.querySelectorAll('[role=dialog], [role=alertdialog], [data-slot*=dialog-content], [data-slot*=sheet-content]'))
  for (const el of layers) {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden') continue
    const name = `${el.tagName.toLowerCase()}[${(el.getAttribute('data-slot') ?? el.getAttribute('role'))}]`
    if (r.left < -1 || r.right > vw + 1) problems.push(`${name} outside viewport horizontally [${Math.round(r.left)}..${Math.round(r.right)}] of ${vw}`)
    if (r.top < -1 || r.bottom > vh + 1) {
      // taller than the viewport: acceptable only when it (or a descendant) scrolls
      const scrolls = [el, ...Array.from(el.querySelectorAll('*'))].some((d) => {
        const s = getComputedStyle(d)
        return ['auto', 'scroll'].includes(s.overflowY) && d.scrollHeight > d.clientHeight
      })
      if (!scrolls || r.top < -1) problems.push(`${name} outside viewport vertically [${Math.round(r.top)}..${Math.round(r.bottom)}] of ${vh}, scrolls=${scrolls}`)
    }
  }
  return { layers: layers.length, problems }
}

async function realIds(page: Page): Promise<Ids> {
  const fallback: Ids = { asset: '00000000-0000-4000-a000-000000000099', broker: '00000000-0000-4000-a000-000000000099' }
  try {
    const res = await page.request.get(`${API}/api/assets/financial`)
    const assets = (await res.json()).data.assets as { id: string; fiType: string }[]
    return {
      asset: assets.find((a) => a.fiType === 'DEPOSIT')?.id ?? assets[0]?.id ?? fallback.asset,
      broker: assets.find((a) => a.fiType === 'EQUITY')?.id ?? assets[0]?.id ?? fallback.broker,
    }
  } catch {
    return fallback
  }
}

const report: Record<string, unknown>[] = []
const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')

async function audit(page: Page, def: RouteDef, width: number, ids: Ids) {
  await page.setViewportSize({ width, height: HEIGHT })
  if (def.unauth) {
    await page.route('**/api/auth/me', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"success":false,"error":{"code":"UNAUTHORIZED","message":"no"}}' }))
    await page.route('**/api/auth/refresh', (r) => r.fulfill({ status: 401, contentType: 'application/json', body: '{"success":false,"error":{"code":"UNAUTHORIZED","message":"no"}}' }))
  }
  const target = typeof def.path === 'function' ? def.path(ids) : def.path
  await page.goto(BASE + target, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined)
  await page.waitForTimeout(1200)

  const phone = width <= PHONE_MAX
  const m = await page.evaluate(measure, phone)
  const failures: string[] = []
  if (m.scrollWidth > m.vw) failures.push(`horizontal scroll: scrollWidth ${m.scrollWidth} > ${m.vw}`)
  if (m.overflowingCount) failures.push(`${m.overflowingCount} element(s) past right edge: ${m.overflowing.slice(0, 5).join(' | ')}`)

  const shot = path.join(SHOTS, `${slug(def.name)}-${width}.png`)
  fs.mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: shot, fullPage: true })

  const layerNotes: string[] = []
  for (const it of def.interactions ?? []) {
    await it.run(page)
    const fit = await page.evaluate(layerFit)
    const post = await page.evaluate(measure, false)
    if (post.scrollWidth > post.vw) layerNotes.push(`${it.name}: horizontal scroll ${post.scrollWidth} > ${post.vw}`)
    for (const p of fit.problems) layerNotes.push(`${it.name}: ${p}`)
    await page.screenshot({ path: path.join(SHOTS, `${slug(def.name)}-${slug(it.name)}-${width}.png`) })
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  failures.push(...layerNotes)

  report.push({
    route: def.name,
    width,
    failures,
    warnings: {
      clipped: m.clippedCount ? { n: m.clippedCount, e: m.clipped } : undefined,
      smallText: m.smallTextCount ? { n: m.smallTextCount, e: m.smallText } : undefined,
      smallTargets: m.smallTargetsCount ? { n: m.smallTargetsCount, e: m.smallTargets } : undefined,
    },
  })
  return failures
}


test.setTimeout(10 * 60_000)

let ids: Ids

test.beforeAll(async ({ browser }) => {
  const ctx = await browser.newContext()
  ids = await realIds(await ctx.newPage())
  await ctx.close()
})

test.afterAll(() => {
  fs.mkdirSync(SHOTS, { recursive: true })
  fs.writeFileSync(path.join(SHOTS, '_report.json'), JSON.stringify(report, null, 2))
})

const defs = [...ROUTES, ...CONSOLE_PUBLIC].filter((d) => !ONLY || d.name.includes(ONLY))

for (const def of defs) {
  test(`${def.name} fits 320-1440`, async ({ browser }) => {
    const all: string[] = []
    for (const width of WIDTHS) {
      const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, reducedMotion: 'reduce', hasTouch: width < 1024 })
      const page = await ctx.newPage()
      try {
        const f = await audit(page, def, width, ids)
        for (const x of f) all.push(`[${width}px] ${x}`)
      } finally {
        await ctx.close()
      }
    }
    expect(all, all.join('\n')).toEqual([])
  })
}

// ── Institution console (needs a session: enrol a throwaway org owner once, reuse the cookies)
if (process.env.RESP_CONSOLE) {
  const GATEWAY_DIR = path.resolve(process.env.RESP_GATEWAY_DIR ?? '../../b2b_gateway')
  const fixture = (...args: string[]) =>
    execFileSync('npx', ['tsx', 'src/testing/e2eOrg.ts', ...args], { cwd: GATEWAY_DIR, encoding: 'utf8', shell: process.platform === 'win32' })
  let orgId = ''
  let state: Awaited<ReturnType<BrowserContext['storageState']>>

  test.describe('console (signed in)', () => {
    test.beforeAll(async ({ browser }) => {
      const line = fixture('create').split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('E2E_ORG {'))
      if (!line) throw new Error('the gateway fixture did not create an organisation')
      const org = JSON.parse(line.slice('E2E_ORG '.length)) as { orgId: string; inviteUrl: string; statementId: string }
      orgId = org.orgId
      consoleStatementId = org.statementId
      try {
        execFileSync('npm', ['run', 'org', '--', 'seed-sandbox', orgId], { cwd: GATEWAY_DIR, encoding: 'utf8', shell: process.platform === 'win32', stdio: 'ignore' })
      } catch { /* sandbox data is optional */ }
      const ctx = await browser.newContext({ viewport: { width: 1280, height: HEIGHT } })
      const page = await ctx.newPage()
      await page.goto(`${BASE}/console/accept-invite${new URL(org.inviteUrl).hash}`)
      await page.getByRole('button', { name: 'Set up authenticator' }).click()
      const secret = ((await page.getByTestId('totp-secret').textContent()) ?? '').replace(/\s/g, '')
      const pw = 'responsive audit passphrase for the console'
      await page.locator('#new-password').fill(pw)
      await page.locator('#confirm-password').fill(pw)
      await page.locator('#setup-code').fill(totp(secret, stepNow()))
      await page.getByRole('button', { name: 'Finish setup' }).click()
      await page.getByTestId('recovery-codes').waitFor()
      await page.getByRole('checkbox', { name: /saved my recovery codes/ }).click()
      await page.getByRole('button', { name: 'Continue to the console' }).click()
      await page.waitForURL(/\/console\/overview$/)
      state = await ctx.storageState()
      await ctx.close()
    })
    test.afterAll(() => { if (orgId) fixture('destroy', orgId) })

    for (const def of CONSOLE_ROUTES.filter((d) => !ONLY || d.name.includes(ONLY))) {
      test(`${def.name} fits 320-1440`, async ({ browser }) => {
        const all: string[] = []
        for (const width of WIDTHS) {
          const ctx = await browser.newContext({ viewport: { width, height: HEIGHT }, reducedMotion: 'reduce', hasTouch: width < 1024, storageState: state })
          try {
            for (const x of await audit(await ctx.newPage(), def, width, ids)) all.push(`[${width}px] ${x}`)
          } finally {
            await ctx.close()
          }
        }
        expect(all, all.join(', ')).toEqual([])
      })
    }
  })
}
