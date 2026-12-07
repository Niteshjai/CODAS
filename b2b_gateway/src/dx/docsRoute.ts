import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { errorBody } from '../http/errors.js'

// GET /docs (and /docs/): the generated developer documentation (docs/site/index.html), public,
// outside /v1 (so not in the OpenAPI document). The page is one self-contained file with inline
// CSS, so the CSP allows nothing else.

const SITE = join(fileURLToPath(new URL('../../', import.meta.url)), 'docs', 'site', 'index.html')

export const DOCS_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export async function docsRoutes(app: FastifyInstance): Promise<void> {
  let page: { html: string; etag: string } | null = null
  const load = () => {
    if (page) return page
    if (!existsSync(SITE)) return null
    const html = readFileSync(SITE, 'utf8')
    page = { html, etag: `"${createHash('sha256').update(html).digest('hex').slice(0, 32)}"` }
    return page
  }

  const serve = async (request: { id: string; headers: Record<string, unknown> }, reply: import('fastify').FastifyReply) => {
    const p = load()
    if (!p) return reply.status(404).send(errorBody(request.id, 'NOT_FOUND', 'The documentation has not been generated (npm run dx:generate)'))
    reply
      .header('Content-Security-Policy', DOCS_CSP)
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header('Cache-Control', 'public, max-age=300')
      .header('ETag', p.etag)
    if (request.headers['if-none-match'] === p.etag) return reply.status(304).send()
    return reply.type('text/html; charset=utf-8').send(p.html)
  }

  app.get('/docs', serve)
  app.get('/docs/', serve)
}
