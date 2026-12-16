import { defineConfig, runnerImport, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import fs from 'node:fs'
import path from 'path'

const alias = { '@': path.resolve(__dirname, './src') }

/**
 * After the client build, renders the landing page (src/pages/landing) to static HTML:
 *   dist/index.html  served for `/`: the landing markup inside #root, plus canonical link and JSON-LD
 *   dist/app.html    the empty SPA shell, served for every other route (vercel.json, nginx, Azure)
 * The app then mounts over the static markup with createRoot, as on any other route.
 */
function prerenderLanding(): Plugin {
  let outDir = 'dist'
  return {
    name: 'prerender-landing',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    async closeBundle() {
      const indexPath = path.join(outDir, 'index.html')
      if (!fs.existsSync(indexPath)) return // SSR or library build: nothing to do

      const shell = fs.readFileSync(indexPath, 'utf8')
      // Typed by hand: importing the module's types would pull the app's TSX into tsconfig.node
      const { module } = await runnerImport<{
        SITE_URL: string
        renderLanding: () => string
        landingStructuredData: () => string
      }>(
        path.resolve(__dirname, 'src/pages/landing/prerender.tsx'),
        { configFile: false, plugins: [react()], resolve: { alias }, logLevel: 'warn' },
      )

      const root = '<div id="root"></div>'
      if (!shell.includes(root) || !shell.includes('</head>')) {
        throw new Error('prerender-landing: index.html has no empty #root or </head>')
      }
      const head =
        `  <link rel="canonical" href="${module.SITE_URL}/" />\n` +
        `  <script type="application/ld+json">${module.landingStructuredData()}</script>\n</head>`
      const landing = shell
        .replace('</head>', head)
        .replace(root, `<div id="root">${module.renderLanding()}</div>`)

      fs.writeFileSync(path.join(outDir, 'app.html'), shell)
      fs.writeFileSync(indexPath, landing)
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    prerenderLanding(),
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
