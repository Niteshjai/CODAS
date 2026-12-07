import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSite } from './docsSite.js'
import { errorCodes } from './errorCodes.js'
import { generatePostman } from './postman.js'
import { generatePythonSdk } from './pySdk.js'
import { packSamples } from './samples.js'
import { loadSpec, type Spec } from './spec.js'
import { generateTypeScriptSdk } from './tsSdk.js'

// Developer-experience generator (ADR 0012).
//   npm run dx:generate   writes the artifacts
//   npm run dx:check      exits 1 and lists files that differ from what would be generated
// Everything derives from GET /v1/openapi.json of the real app plus docs/guides/*.md, so it is
// deterministic: no timestamps, stable ordering.

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))

/** Published path (relative to the gateway root) -> content. */
export async function generateAll(spec: Spec, root = ROOT): Promise<Map<string, string>> {
  const guidesDir = join(root, 'docs', 'guides')
  const guides = readdirSync(guidesDir).filter(f => /^\d+-.+\.md$/.test(f)).sort()
    .map(f => ({ name: f.replace(/^\d+-/, '').replace(/\.md$/, ''), markdown: readFileSync(join(guidesDir, f), 'utf8').replace(/\r\n/g, '\n') }))
  const out = new Map<string, string>()
  out.set('docs/site/index.html', buildSite({ spec, guides, errors: errorCodes(join(root, 'src')), samples: await packSamples() }))
  const postman = generatePostman(spec)
  out.set('postman/assetmap-gateway.postman_collection.json', postman.collection)
  out.set('postman/assetmap-sandbox.postman_environment.json', postman.environment)
  out.set('sdk/typescript/src/index.ts', generateTypeScriptSdk(spec))
  const py = generatePythonSdk(spec)
  out.set('sdk/python/assetmap_gateway/__init__.py', py.init)
  out.set('sdk/python/assetmap_gateway/client.py', py.client)
  return out
}

const norm = (s: string) => s.replace(/\r\n/g, '\n')

/** Files whose content on disk differs from what would be generated (or that are missing). */
export function differing(files: Map<string, string>, root = ROOT): string[] {
  return [...files].filter(([path, content]) => {
    const full = join(root, path)
    return !existsSync(full) || norm(readFileSync(full, 'utf8')) !== norm(content)
  }).map(([path]) => path)
}

export function writeAll(files: Map<string, string>, root = ROOT): void {
  for (const [path, content] of files) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check')
  const files = await generateAll(await loadSpec())
  if (check) {
    const stale = differing(files)
    if (stale.length) {
      console.error(`dx:check: ${stale.length} generated file(s) are out of date. Run \`npm run dx:generate\`:\n${stale.map(f => `  ${f}`).join('\n')}`)
      process.exitCode = 1
    } else console.log(`dx:check: ${files.size} generated files are up to date`)
  } else {
    writeAll(files)
    console.log(`dx:generate: wrote ${files.size} files:\n${[...files.keys()].map(f => `  ${f}`).join('\n')}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exitCode = 1 })
}
