import type { ErrorCode } from './errorCodes.js'
import { esc, renderMarkdown, slug } from './markdown.js'
import type { PackSample } from './samples.js'
import { byTag, example, operations, refName, webhookEvents, type Op, type Spec } from './spec.js'
import { tsType } from './tsSdk.js'

// Builds the static docs site (one self-contained HTML file: inline CSS, no scripts, no fonts, no
// external requests) from the guides, the OpenAPI document and the generated tables and samples.

export interface Guide { name: string; markdown: string }
export interface SiteInput { spec: Spec; guides: Guide[]; errors: ErrorCode[]; samples: PackSample[] }

const json = (v: unknown) => JSON.stringify(v, null, 2)
const code = (lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``
const pre = (body: string) => `<pre><code>${esc(body)}</code></pre>`

function errorTable(errors: ErrorCode[]): string {
  return ['| Code | HTTP status | Meaning |', '|---|---|---|', ...errors.map(e => `| \`${e.code}\` | ${e.statuses.join(', ')} | ${e.meaning.replace(/\|/g, '\\|')} |`)].join('\n')
}

function webhookSection(spec: Spec): string {
  const events = webhookEvents(spec)
  const first = events[0]
  return [
    '| Event | When | Reference |', '|---|---|---|',
    ...events.map(e => `| \`${e.type}\` | ${e.summary.replace(/\|/g, '\\|')} | [payload](#webhook-${slug(e.type)}) |`), '',
    `Every delivery is a JSON envelope. Example for \`${first.type}\`:`, '',
    code('json', json(example(spec, first.schema, { full: true }))),
  ].join('\n')
}

function sampleSection(samples: PackSample[]): string {
  return samples.map(s => [
    `### ${s.title}`, '',
    `Persona: \`${s.persona}\` (${s.personaLabel}). Request: \`${s.request}\`.`, '', s.note, '',
    code('json', json(s.response)),
  ].join('\n')).join('\n\n')
}

const GENERATED: Record<string, (i: SiteInput) => string> = {
  'error-codes': i => errorTable(i.errors),
  'webhook-events': i => webhookSection(i.spec),
  'pack-samples': i => sampleSection(i.samples),
}

function schemaRefs(schema: unknown): string[] {
  const out = new Set<string>()
  JSON.stringify(schema ?? null, (_k, v) => { if (v && typeof v === 'object' && typeof (v as { $ref?: string }).$ref === 'string') out.add(refName((v as { $ref: string }).$ref)); return v })
  return [...out].sort()
}

const PACK_OPS = new Set(['getAssessment', 'getEstateReport', 'getWealthSummary'])

function opHtml(spec: Spec, op: Op): string {
  const params = op.params
  const rows = params.map(p => `<tr><td><code>${esc(p.name)}</code></td><td>${p.in}</td><td>${p.required ? 'yes' : 'no'}</td><td><code>${esc(tsType(p.schema).replace(/\s+/g, ' '))}</code></td><td>${esc(p.description ?? '')}</td></tr>`)
  if (op.idempotent) rows.push('<tr><td><code>Idempotency-Key</code></td><td>header</td><td>no</td><td><code>string</code></td><td>Repeat the POST safely: the same key and body within 24 h replays the first response</td></tr>')
  const respRows = Object.entries(op.responses).map(([status, r]) => {
    const types = Object.keys((r as { content?: object }).content ?? {})
    const schema = (r as { content?: Record<string, { schema: unknown }> }).content?.['application/json']?.schema
    const refs = schemaRefs(schema)
    return `<tr><td><code>${status}</code></td><td>${esc((r as { description?: string }).description ?? '')}</td><td>${types.map(t => `<code>${esc(t)}</code>`).join(' ')}${refs.length ? ' ' + refs.map(n => `<a href="#schema-${esc(n)}">${esc(n)}</a>`).join(' ') : ''}</td></tr>`
  })
  const body = op.body ? `<h5>Request body</h5>${pre(tsType(op.body))}` : ''
  const success = op.successJson ? `<h5>Success response (${op.successStatus})</h5>${pre(tsType(op.successJson))}` +
    (PACK_OPS.has(op.operationId) ? '<p>Sample responses: see <a href="#guide-packs">Use-case packs</a>.</p>' : `<details><summary>Example</summary>${pre(json(example(spec, op.successJson, { full: true })))}</details>`) : ''
  return `<section class="op" id="op-${esc(op.operationId)}">
<h4><span class="m m-${op.method.toLowerCase()}">${op.method}</span> <code>${esc(op.path)}</code></h4>
<p class="sum">${esc(op.summary)}${op.deprecated ? ' <strong>Deprecated</strong>' : ''}</p>
<p class="meta">operationId <code>${esc(op.operationId)}</code> · tag ${esc(op.tags.join(', '))} · scopes ${op.scopes.length ? op.scopes.map(s => `<code>${esc(s)}</code>`).join(' ') : 'any'}</p>
${op.description ? `<p>${esc(op.description)}</p>` : ''}
${rows.length ? `<h5>Parameters</h5><div class="table-wrap"><table><thead><tr><th>Name</th><th>In</th><th>Required</th><th>Type</th><th>Description</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>` : ''}
${body}${success}
<h5>Responses</h5><div class="table-wrap"><table><thead><tr><th>Status</th><th>Description</th><th>Content</th></tr></thead><tbody>${respRows.join('')}</tbody></table></div>
</section>`
}

const CSS = `:root{--bg:#fff;--fg:#1b1f24;--muted:#5b6572;--line:#d9dee5;--code:#f3f5f8;--accent:#0b5cad;--nav:#f7f9fb}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#12161b;--fg:#e4e8ed;--muted:#9aa5b2;--line:#2b333d;--code:#1a2028;--accent:#6cb2f5;--nav:#161b21}}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em}
code{background:var(--code);padding:.1em .3em;border-radius:4px}
pre{background:var(--code);padding:12px 14px;border-radius:6px;overflow-x:auto;line-height:1.45}pre code{background:none;padding:0}
.layout{display:grid;grid-template-columns:18rem minmax(0,1fr);min-height:100vh}
nav{background:var(--nav);border-right:1px solid var(--line);padding:16px;position:sticky;top:0;height:100vh;overflow:auto;font-size:.9rem}
nav h2{font-size:.75rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:18px 0 6px}
nav ul{list-style:none;margin:0;padding:0}nav li{margin:2px 0}nav a{text-decoration:none;display:block;padding:2px 0}
main{padding:24px 32px 64px;max-width:62rem;min-width:0}
h1{font-size:1.9rem;margin:.2em 0}h2{margin-top:2.2em;padding-top:.6em;border-top:1px solid var(--line)}h3{margin-top:1.8em}
.op{border:1px solid var(--line);border-radius:8px;padding:6px 16px 12px;margin:20px 0}.op h4{margin:.6em 0 .2em;font-size:1.05rem;word-break:break-all}.op h5{margin:1em 0 .3em;font-size:.85rem;color:var(--muted)}
.sum{font-weight:600;margin:.2em 0}.meta{color:var(--muted);font-size:.85rem;margin:.2em 0 .6em}
.m{display:inline-block;min-width:3.8em;text-align:center;padding:0 .4em;border-radius:4px;font-size:.75rem;font-weight:700;color:#fff;background:#566}
.m-get{background:#1a7f4b}.m-post{background:#0b5cad}.m-patch{background:#8a5a00}.m-delete{background:#b3261e}.m-put{background:#6b3fa0}
.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.9rem}th,td{border:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{background:var(--nav)}
blockquote{margin:1em 0;padding:.2em 1em;border-left:4px solid var(--line);color:var(--muted)}
details{margin:.5em 0}summary{cursor:pointer;color:var(--accent)}
.note{color:var(--muted);font-size:.9rem}
@media (max-width:820px){.layout{display:block}nav{position:static;height:auto;max-height:15rem;border-right:0;border-bottom:1px solid var(--line)}main{padding:16px}h1{font-size:1.5rem}}
`

export function buildSite(input: SiteInput): string {
  const { spec } = input
  const ops = operations(spec)
  const groups = byTag(spec, ops)
  const events = webhookEvents(spec)

  const nav: string[] = ['<h2>Guides</h2><ul>']
  const guideHtml: string[] = []
  for (const g of input.guides) {
    const title = /^#\s+(.*)$/m.exec(g.markdown)?.[1] ?? g.name
    nav.push(`<li><a href="#guide-${esc(g.name)}">${esc(title)}</a></li>`)
    const md = g.markdown.replace(/<!--\s*generated:([a-z-]+)\s*-->/g, (_m, k: string) => {
      const f = GENERATED[k]
      if (!f) throw new Error(`Guide ${g.name} uses an unknown generated block "${k}"`)
      return f(input)
    })
    guideHtml.push(`<section id="guide-${esc(g.name)}">${renderMarkdown(md.replace(/^#\s+/m, '# '), { idPrefix: `guide-${g.name}-`, levelOffset: 1 }).replace(/<h2 id="[^"]*">/, '<h2>')}</section>`)
  }
  nav.push('</ul><h2>API reference</h2><ul><li><a href="#reference">Overview</a></li>')
  for (const grp of groups) nav.push(`<li><a href="#tag-${esc(slug(grp.tag))}">${esc(grp.tag)}</a></li>`)
  nav.push('<li><a href="#webhook-events">Webhook events</a></li><li><a href="#schemas">Schemas</a></li></ul>',
    '<h2>Links</h2><ul><li><a href="/v1/openapi.json">openapi.json</a></li><li><a href="/status">Service status</a></li></ul>')

  const reference = [
    '<section id="reference"><h2>API reference</h2>',
    `<p>${esc(spec.info.title)}, API version ${esc(spec.info.version)}. Generated from <a href="/v1/openapi.json"><code>GET /v1/openapi.json</code></a>.
    All paths are relative to your base URL. Every operation accepts a key with the listed scopes; see <a href="#guide-authentication">Authentication</a>.</p>`,
    ...groups.map(grp => `<h3 id="tag-${esc(slug(grp.tag))}">${esc(grp.tag)}</h3>\n${grp.ops.map(o => opHtml(spec, o)).join('\n')}`),
    '</section>',
  ].join('\n')

  const hooks = [
    '<section id="webhook-events"><h2>Webhook events</h2>',
    '<p>Requests AssetMap sends to your endpoints. See <a href="#guide-webhooks">Webhooks</a> for signature verification and retries.</p>',
    ...events.map(e => `<section class="op" id="webhook-${esc(slug(e.type))}"><h4><span class="m m-post">EVENT</span> <code>${esc(e.type)}</code></h4><p class="sum">${esc(e.summary)}</p><p class="meta">operationId <code>${esc(e.operationId)}</code></p><h5>Envelope</h5>${pre(tsType(e.schema))}</section>`),
    '</section>',
  ].join('\n')

  const schemas = [
    '<section id="schemas"><h2>Schemas</h2>',
    ...Object.entries(spec.components.schemas).map(([name, s]) => `<section class="op" id="schema-${esc(name)}"><h4><code>${esc(name)}</code></h4>${(s as { description?: string }).description ? `<p>${esc((s as { description: string }).description)}</p>` : ''}${pre(tsType(s))}</section>`),
    '</section>',
  ].join('\n')

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>AssetMap Institution API docs</title>
<style>${CSS}</style>
</head>
<body>
<div class="layout">
<nav aria-label="Documentation">${nav.join('')}</nav>
<main>
<h1>AssetMap Institution API</h1>
<p class="note">Consent-based access to a customer's financial picture for regulated institutions. API version ${esc(spec.info.version)}. This page works offline and loads nothing from other sites.</p>
${guideHtml.join('\n')}
${reference}
${hooks}
${schemas}
</main>
</div>
</body>
</html>
`
}
