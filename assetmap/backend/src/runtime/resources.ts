// Files the code reads from disk at runtime, located relative to the running code so they resolve
// in every layout:
//   tsx                 src/runtime/            -> src/db/migrations
//   tsc build           dist/runtime/           -> dist/db/migrations   (the Dockerfile copies src/db/migrations there)
//   tsc, catalog files  dist/runtime/services/  -> dist/db/migrations
//   service bundle      dist/services/<name>.js -> dist/db/migrations   (Dockerfile.services copies them)
// Kit code: no service imports.
import * as fs from 'fs'
import * as path from 'path'

/** Directories (relative to the base directory) that can hold the migration files, most specific first. */
const MIGRATION_DIRS = [
  ['..', 'db', 'migrations'],
  ['..', '..', 'db', 'migrations'],
  ['..', '..', '..', 'src', 'db', 'migrations'],
  ['..', 'src', 'db', 'migrations'],
]

/** Absolute path of a migration file; throws with the places searched when it is missing. */
export function findMigrationFile(name: string, baseDir: string = __dirname): string {
  const tried: string[] = []
  for (const parts of MIGRATION_DIRS) {
    const p = path.resolve(baseDir, ...parts, name)
    if (fs.existsSync(p)) return p
    tried.push(p)
  }
  throw new Error(`Migration file ${name} not found (looked in ${tried.join(', ')})`)
}
