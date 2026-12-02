// A tiny Markdown subset renderer for the docs guides: headings, paragraphs, bullet and numbered
// lists, fenced code blocks, blockquotes, horizontal rules, tables, and inline code, bold, italic
// and links. Everything is HTML-escaped first; only http(s), relative and #anchor links are kept.

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const slug = (s: string) => s.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

function inline(raw: string): string {
  const codes: string[] = []
  let s = raw.replace(/`([^`]+)`/g, (_, c: string) => { codes.push(`<code>${esc(c)}</code>`); return `\uE000${codes.length - 1}\uE000` })
  s = esc(s)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text: string, href: string) => {
    const url = href.replace(/&amp;/g, '&')
    return /^(https?:\/\/|\/|#|\.)/.test(url) ? `<a href="${esc(url)}">${text}</a>` : text
  })
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,;:]|$)/g, '$1<em>$2</em>')
  return s.replace(/\uE000(\d+)\uE000/g, (_, i: string) => codes[Number(i)])
}

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'))

export interface Heading { level: number; text: string; id: string }

export function renderMarkdown(md: string, opts: { idPrefix?: string; headings?: Heading[]; levelOffset?: number } = {}): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  const prefix = opts.idPrefix ?? ''
  const used = new Set<string>()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }

    const fence = /^```(\w*)\s*$/.exec(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++])
      i++
      out.push(`<pre><code${fence[1] ? ` class="lang-${esc(fence[1])}"` : ''}>${esc(body.join('\n'))}</code></pre>`)
      continue
    }

    const h = /^(#{1,4})\s+(.*)$/.exec(line)
    if (h) {
      const level = Math.min(6, h[1].length + (opts.levelOffset ?? 0))
      let id = `${prefix}${slug(h[2])}`
      for (let n = 2; used.has(id); n++) id = `${prefix}${slug(h[2])}-${n}`
      used.add(id)
      opts.headings?.push({ level, text: h[2].replace(/`/g, ''), id })
      out.push(`<h${level} id="${esc(id)}">${inline(h[2])}</h${level}>`)
      i++
      continue
    }

    if (/^---+\s*$/.test(line)) { out.push('<hr>'); i++; continue }

    if (line.trimStart().startsWith('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
      const head = cells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].trimStart().startsWith('|')) rows.push(cells(lines[i++]))
      out.push(`<div class="table-wrap"><table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`)
      continue
    }

    if (/^>\s?/.test(line)) {
      const body: string[] = []
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ''))
      out.push(`<blockquote>${inline(body.join(' '))}</blockquote>`)
      continue
    }

    const list = /^(\s*)([-*]|\d+\.)\s+/.exec(line)
    if (list) {
      const ordered = /\d/.test(list[2])
      const items: string[] = []
      while (i < lines.length && /^(\s*)([-*]|\d+\.)\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, '')
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) item += ' ' + lines[i++].trim()
        items.push(`<li>${inline(item)}</li>`)
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
      continue
    }

    const para: string[] = [line.trim()]
    i++
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|>|\s*([-*]|\d+\.)\s|\||---)/.test(lines[i])) para.push(lines[i++].trim())
    out.push(`<p>${inline(para.join(' '))}</p>`)
  }
  return out.join('\n')
}
