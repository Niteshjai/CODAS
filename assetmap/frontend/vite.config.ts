import { defineConfig, runnerImport, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import fs from 'node:fs'
import path from 'path'

const alias = { '@': path.resolve(__dirname, './src') }

type PrerenderedPage = {
  path: string
  file: string
  title?: string
  description?: string
  html: string
  structuredData?: string
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Replaces one tag of the shell's head, failing loudly if index.html no longer has it. */
function replaceOnce(html: string, pattern: RegExp, replacement: string): string {
  if (!pattern.test(html)) throw new Error(`prerender-pages: index.html has no match for ${pattern}`)
  return html.replace(pattern, replacement)
}

/**
 * After the client build, renders the public pages (src/pages/landing/prerender.tsx) to static HTML:
 *   dist/index.html    `/`, the landing page, with canonical link and JSON-LD
 *   dist/privacy.html  `/privacy`;  dist/terms.html  `/terms` (own title, description, canonical)
 *   dist/app.html      the empty SPA shell, served for every other route (vercel.json, nginx, Azure)
 * The app then mounts over the static markup with createRoot, as on any other route.
 */
function prerenderPages(): Plugin {
  let outDir = 'dist'
  return {
    name: 'prerender-pages',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      const indexPath = path.join(outDir, 'index.html')
      if (!fs.existsSync(indexPath)) return // SSR or library build: nothing to do

      const shell = fs.readFileSync(indexPath, 'utf8')
      // Typed by hand: importing the module's types would pull the app's TSX into tsconfig.node
      const { module } = await runnerImport<{ SITE_URL: string; prerenderPages: () => PrerenderedPage[] }>(
        path.resolve(__dirname, 'src/pages/landing/prerender.tsx'),
        { configFile: false, plugins: [react()], resolve: { alias }, logLevel: 'warn' },
      )

      const root = '<div id="root"></div>'
      if (!shell.includes(root) || !shell.includes('</head>')) {
        throw new Error('prerender-pages: index.html has no empty #root or </head>')
      }

      for (const page of module.prerenderPages()) {
        const url = `${module.SITE_URL}${page.path}`
        let html = shell
        if (page.title) {
          const t = escapeHtml(page.title)
          html = replaceOnce(html, /<title>[\s\S]*?<\/title>/, `<title>${t}</title>`)
          html = replaceOnce(html, /<meta property="og:title"\s+content="[^"]*"/, `<meta property="og:title" content="${t}"`)
        }
        if (page.description) {
          const d = escapeHtml(page.description)
          html = replaceOnce(html, /<meta name="description"\s+content="[^"]*"/, `<meta name="description" content="${d}"`)
          html = replaceOnce(html, /<meta property="og:description"\s+content="[^"]*"/, `<meta property="og:description" content="${d}"`)
        }
        html = replaceOnce(html, /<meta property="og:url" content="[^"]*"/, `<meta property="og:url" content="${url}"`)
        const head =
          `  <link rel="canonical" href="${url}" />\n` +
          (page.structuredData ? `  <script type="application/ld+json">${page.structuredData}</script>\n` : '') +
          '</head>'
        html = html.replace('</head>', head).replace(root, `<div id="root">${page.html}</div>`)
        fs.writeFileSync(path.join(outDir, page.file), html)
      }
      fs.writeFileSync(path.join(outDir, 'app.html'), shell)
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    prerenderPages(),
  ],
  resolve: {
    alias,
  },
  server: {
    port: 5173,
    host: true, // 0.0.0.0 for Docker
    watch: {
      usePolling: true,
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
      // Institution console API (B2B gateway). Same origin, so the SameSite=Strict session
      // cookie works in development; production uses the same /gateway prefix (ADR 0011).
      '/gateway': {
        target: process.env.GATEWAY_PROXY_TARGET ?? 'http://127.0.0.1:3001',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/gateway/, ''),
      },
    },
  },
})
