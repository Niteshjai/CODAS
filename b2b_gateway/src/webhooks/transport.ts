import https from 'node:https'
import dns from 'node:dns'
import { isIP } from 'node:net'
import { assertSafeWebhookUrl, isBlockedAddress } from './urlGuard.js'

// Sends one webhook POST. HTTPS only, no redirects followed, 10 s timeout, response body
// discarded (never stored: it may echo data or come from a hostile endpoint).
//
// SSRF: the connection's DNS lookup itself refuses internal and reserved addresses, so the
// address that is checked is the address that is connected to (no DNS-rebinding window).

export interface SendResult { statusCode: number | null; errorCode: string | null; durationMs: number }
export interface WebhookTransport {
  validateUrl(url: string): Promise<void>
  send(url: string, headers: Record<string, string>, body: string): Promise<SendResult>
}

const TIMEOUT_MS = 10_000

function pinnedLookup(hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '')
    const list = addresses as dns.LookupAddress[]
    if (!list.length || list.some(a => isBlockedAddress(a.address, a.family))) {
      return callback(Object.assign(new Error('Webhook host resolves to a disallowed address'), { code: 'URL_BLOCKED' }), '')
    }
    if (options.all) return callback(null, list)
    callback(null, list[0].address, list[0].family)
  })
}

export const httpsTransport: WebhookTransport = {
  async validateUrl(url) {
    await assertSafeWebhookUrl(url)
  },
  send(url, headers, body) {
    const started = Date.now()
    return new Promise(resolve => {
      let target: URL
      try {
        target = new URL(url)
        if (target.protocol !== 'https:') throw new Error('https only')
        // IP literals skip the DNS lookup entirely, so check them here (IPv6 hosts come bracketed)
        const host = target.hostname.replace(/^\[|\]$/g, '')
        if (isIP(host) && isBlockedAddress(host, isIP(host))) throw new Error('blocked')
      } catch {
        return resolve({ statusCode: null, errorCode: 'URL_BLOCKED', durationMs: 0 })
      }
      const req = https.request(target, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'AssetMap-Webhooks/1' },
        lookup: pinnedLookup as never,
        timeout: TIMEOUT_MS,
      }, res => {
        res.resume()                                   // discard the body
        res.on('end', () => resolve({ statusCode: res.statusCode ?? null, errorCode: null, durationMs: Date.now() - started }))
        res.on('error', () => resolve({ statusCode: res.statusCode ?? null, errorCode: 'RESPONSE_ERROR', durationMs: Date.now() - started }))
      })
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })))
      req.on('error', (err: NodeJS.ErrnoException) => {
        const code = err.code === 'URL_BLOCKED' ? 'URL_BLOCKED' : err.code === 'TIMEOUT' ? 'TIMEOUT'
          : err.code === 'ENOTFOUND' ? 'DNS_ERROR' : /CERT|SSL|TLS/i.test(err.code ?? '') ? 'TLS_ERROR' : 'CONNECTION_ERROR'
        resolve({ statusCode: null, errorCode: code, durationMs: Date.now() - started })
      })
      req.end(body)
    })
  },
}

let transport: WebhookTransport = httpsTransport
export const webhookTransport = (): WebhookTransport => transport
/** Tests: replace the network. */
export function setWebhookTransportForTests(t: WebhookTransport | null): void { transport = t ?? httpsTransport }
