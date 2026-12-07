// Builds one esbuild bundle per service: dist/services/<name>.js (+ .js.map, + <name>.meta.json).
//   npm run build:services                 all six services + the edge
//   npm run build:services -- accounts     only the named ones
// Each bundle starts from src/entry/<name>.ts, which registers only that service's code catalog,
// so it contains that service's code and the shared kit. Dependencies stay external
// (node_modules, as in the all-in-one image). `npm run build` (tsc, dist/index.js) is unchanged.
import * as esbuild from 'esbuild'
import * as fs from 'fs'
import * as path from 'path'

export const BUNDLE_NAMES = ['identity', 'accounts', 'spend', 'legacy', 'family', 'commerce', 'edge'] as const
export type BundleName = (typeof BUNDLE_NAMES)[number]

const ROOT = path.resolve(__dirname, '..')

export function bundleOptions(name: BundleName): esbuild.BuildOptions {
  return {
    entryPoints: [path.join(ROOT, 'src', 'entry', `${name}.ts`)],
    outfile: path.join(ROOT, 'dist', 'services', `${name}.js`),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    sourcemap: true,
    metafile: true,
    logLevel: 'warning',
    absWorkingDir: ROOT,
  }
}

/** Source files (relative to src/, no extension) that went into a bundle, from its metafile. */
export function bundledSources(metafile: esbuild.Metafile): string[] {
  return Object.keys(metafile.inputs)
    .map(p => p.split(String.fromCharCode(92)).join('/'))
    .filter(p => p.startsWith('src/'))
    .map(p => p.slice('src/'.length).replace(/\.(ts|js|json)$/, ''))
    .sort()
}

/** Builds in memory (no files written), for tests. */
export async function buildInMemory(name: BundleName): Promise<esbuild.Metafile> {
  const r = await esbuild.build({ ...bundleOptions(name), write: false, outfile: undefined, outdir: path.join(ROOT, 'dist', 'services') })
  return r.metafile!
}

async function main(): Promise<void> {
  const wanted = process.argv.slice(2)
  const names = wanted.length ? wanted : [...BUNDLE_NAMES]
  const unknown = names.filter(n => !(BUNDLE_NAMES as readonly string[]).includes(n))
  if (unknown.length) throw new Error(`Unknown bundle ${unknown.join(', ')} (valid: ${BUNDLE_NAMES.join(', ')})`)
  fs.mkdirSync(path.join(ROOT, 'dist', 'services'), { recursive: true })
  for (const name of names as BundleName[]) {
    const r = await esbuild.build(bundleOptions(name))
    fs.writeFileSync(path.join(ROOT, 'dist', 'services', `${name}.meta.json`), JSON.stringify(r.metafile))
    const size = fs.statSync(path.join(ROOT, 'dist', 'services', `${name}.js`)).size
    console.log(`${name.padEnd(9)} dist/services/${name}.js  ${(size / 1024).toFixed(0)} KB  ${bundledSources(r.metafile!).length} source files`)
  }
}

if (require.main === module) {
  main().catch((err) => { console.error(err); process.exit(1) })
}
