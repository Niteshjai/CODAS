#!/usr/bin/env node
// Tells IndexNow search engines (Bing, and through it DuckDuckGo, Ecosia and Yahoo; also Yandex,
// Seznam, Naver) that the site's pages changed, so they re-crawl them instead of showing old
// snippets. Run by .github/workflows/indexnow.yml after frontend changes reach main.
//
// The key is public by design: it is the file public/<key>.txt, whose content is the key itself,
// and the engines fetch it to confirm the submission comes from the site's owner.
//
//   node scripts/indexnow.mjs            submit every URL in public/sitemap.xml
//   node scripts/indexnow.mjs --wait     first wait (up to 15 min) until the live site serves the key file
//   node scripts/indexnow.mjs --dry-run  print what would be sent
//
// SITE_URL overrides the site (default https://www.codas.co.in).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public')
const site = (process.env.SITE_URL || 'https://www.codas.co.in').replace(/\/+$/, '')
const args = new Set(process.argv.slice(2))

const keyFiles = fs.readdirSync(publicDir).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f))
if (keyFiles.length !== 1) throw new Error(`expected one IndexNow key file in public/, found ${keyFiles.length}`)
const key = keyFiles[0].slice(0, -4)
if (fs.readFileSync(path.join(publicDir, keyFiles[0]), 'utf8').trim() !== key) {
  throw new Error(`${keyFiles[0]} must contain exactly its own name without .txt`)
}
const keyLocation = `${site}/${key}.txt`

const sitemap = fs.readFileSync(path.join(publicDir, 'sitemap.xml'), 'utf8')
const urlList = [...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1])
const host = new URL(site).host
const foreign = urlList.filter((u) => new URL(u).host !== host)
if (urlList.length === 0) throw new Error('no <loc> entries in public/sitemap.xml')
if (foreign.length) throw new Error(`sitemap URLs not on ${host}: ${foreign.join(', ')}`)

const body = { host, key, keyLocation, urlList }

if (args.has('--dry-run')) {
  console.log(JSON.stringify(body, null, 2))
  process.exit(0)
}

if (args.has('--wait')) {
  const deadline = Date.now() + 15 * 60_000
  for (;;) {
    const res = await fetch(keyLocation, { cache: 'no-store' }).catch(() => null)
    if (res?.ok && (await res.text()).trim() === key) break
    if (Date.now() > deadline) throw new Error(`${keyLocation} is not live after 15 minutes`)
    console.log(`waiting for ${keyLocation} (status ${res?.status ?? 'unreachable'})`)
    await new Promise((r) => setTimeout(r, 30_000))
  }
}

const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
})
// 200: accepted; 202: accepted, key check pending. 400 bad request, 403 key not valid,
// 422 URLs not on the host, 429 too many requests.
if (res.status !== 200 && res.status !== 202) {
  throw new Error(`IndexNow answered ${res.status}: ${(await res.text()).slice(0, 300)}`)
}
console.log(`IndexNow accepted ${urlList.length} URL(s) for ${host} (HTTP ${res.status})`)
