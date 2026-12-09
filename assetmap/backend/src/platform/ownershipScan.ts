// Pure scanner behind the data-ownership ratchet (tests/runtime/dataOwnership.test.ts).
// Takes file contents, returns violations. No I/O.
import { ModuleOwner, Owner, ownerOfModule, ownerOfTable } from './ownership';

export type ViolationKind = 'table' | 'import' | 'kit';

export interface Violation {
  kind: ViolationKind;
  file: string;
  target: string;
  /** Owner of the touched table or imported module. */
  owner: string;
  /** Owner of the offending file (service name, platform or kit). */
  fileOwner: string;
  key: string;
}

export interface TableRef { table: string; op: 'insert' | 'other' }

/** Files allowed to import anything: the lazy route/job catalog and the process entry point. */
const KIT_IMPORT_EXEMPT = new Set(['runtime/catalog', 'index']);

/** Remove comments. A `//` only counts when not part of a URL or glued to a quote. */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\w\\])\/\/.*$/gm, '$1')
    .replace(/^\s*--.*$/gm, '');
}

const TABLE_RE =
  /\b(FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:ONLY\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?(?:\."?[A-Za-z_][A-Za-z0-9_]*"?)?)/gi;

export function findTableRefs(content: string): TableRef[] {
  const text = stripComments(content);
  const out: TableRef[] = [];
  for (const m of text.matchAll(TABLE_RE)) {
    const name = m[2].replace(/"/g, '').toLowerCase();
    if (!ownerOfTable(name)) continue;
    out.push({ table: name, op: m[1].toUpperCase() === 'INTO' ? 'insert' : 'other' });
  }
  return out;
}

const IMPORT_RES = [
  /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"](\.{1,2}\/[^'"]*)['"]/g,
  /\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"](\.{1,2}\/[^'"]*)['"]/g,
  /\bimport\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g,
  /\brequire\(\s*['"](\.{1,2}\/[^'"]*)['"]\s*\)/g,
];

function resolveRelative(fromFile: string, spec: string): string | undefined {
  const parts = fromFile.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      if (parts.length === 0) return undefined; // leaves the scanned root
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/').replace(/\.(js|ts|json)$/, '');
}

/** Relative imports of a file, resolved to root-relative module paths. */
export function findImports(relFile: string, content: string): string[] {
  const text = stripComments(content);
  const out = new Set<string>();
  for (const re of IMPORT_RES) {
    for (const m of text.matchAll(re)) {
      const r = resolveRelative(relFile, m[1]);
      if (r) out.add(r);
    }
  }
  return [...out];
}

export function scanFile(relFile: string, content: string): Violation[] {
  const file = relFile.replace(/\\/g, '/').replace(/\.(ts|js)$/, '');
  const fileOwner = ownerOfModule(file);
  const out: Violation[] = [];
  if (!fileOwner) return out;
  const seen = new Set<string>();
  const push = (kind: ViolationKind, target: string, owner: string, key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, file, target, owner, fileOwner, key });
  };

  for (const ref of findTableRefs(content)) {
    const owner = ownerOfTable(ref.table) as Owner;
    if (ref.table === 'audit_logs') {
      // Every service may INSERT; only platform and identity (the log viewer) may read or change.
      if (ref.op === 'insert' || fileOwner === 'platform' || fileOwner === 'identity') continue;
      push(fileOwner === 'kit' ? 'kit' : 'table', 'audit_logs', 'platform',
        fileOwner === 'kit' ? `kit:${file}->audit_logs` : `table:${file}->audit_logs(platform)`);
      continue;
    }
    if (owner === 'platform' || owner === fileOwner) continue;
    if (fileOwner === 'kit') push('kit', ref.table, owner, `kit:${file}->${ref.table}`);
    else push('table', ref.table, owner, `table:${file}->${ref.table}(${owner})`);
  }

  for (const mod of findImports(file, content)) {
    const owner: ModuleOwner | undefined = ownerOfModule(mod);
    if (!owner || owner === 'kit' || owner === 'platform' || owner === fileOwner) continue;
    if (fileOwner === 'kit') {
      if (KIT_IMPORT_EXEMPT.has(file)) continue;
      push('kit', mod, owner, `kit:${file}->${mod}`);
    } else {
      push('import', mod, owner, `import:${file}->${mod}(${owner})`);
    }
  }
  return out;
}

/** Names of tables created by `CREATE TABLE [IF NOT EXISTS] [schema.]name (` in SQL text. */
export function parseSqlTables(sql: string): string[] {
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, '');
  const out = new Set<string>();
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z_]\w*"?(?:\."?[A-Za-z_]\w*"?)?)\s*\(/gi;
  for (const m of text.matchAll(re)) out.add(m[1].replace(/"/g, '').toLowerCase());
  return [...out].sort();
}

/** Names of views created by `CREATE [OR REPLACE] [MATERIALIZED] VIEW [schema.]name` in SQL text, qualified and bare. */
export function parseSqlViews(sql: string): string[] {
  const text = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, '');
  const out = new Set<string>();
  const re = /CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z_]\w*"?(?:\."?[A-Za-z_]\w*"?)?)/gi;
  for (const m of text.matchAll(re)) {
    const name = m[1].replace(/"/g, '').toLowerCase();
    out.add(name);
    out.add(name.split('.').pop()!);
  }
  return [...out].sort();
}

// Stricter than TABLE_RE on purpose: the codebase writes SQL keywords in upper case and identifiers
// in lower case, so this skips prose such as "Failed to load from server". `IS [NOT] DISTINCT FROM
// <value>` is a comparison, not a relation.
const SQL_REF_RE = /\b(?<!\bDISTINCT\s+)(?:FROM|JOIN|INTO|UPDATE)\s+(?:ONLY\s+)?("?[a-z_][a-z0-9_]*"?(?:\."?[a-z_][a-z0-9_]*"?)?)(\s*\()?/g;
const CTE_RE = /\b([a-z_][a-z0-9_]*)\s+AS\s+(?:(?:NOT\s+)?MATERIALIZED\s+)?\(/gi;

/**
 * Relations a file's SQL reads or writes that no service owns: not an owned table, not in `known`
 * (views created by migrations), not a CTE of the same file, not a function call and not a system
 * catalog. A name found here is usually a table that no migration creates.
 */
export function findUnknownTableRefs(content: string, known: ReadonlySet<string>): string[] {
  const text = stripComments(content);
  const ctes = new Set([...text.matchAll(CTE_RE)].map(m => m[1].toLowerCase()));
  const out = new Set<string>();
  for (const m of text.matchAll(SQL_REF_RE)) {
    if (m[2]) continue; // FROM fn(...)
    const name = m[1].replace(/"/g, '');
    const bare = name.split('.').pop()!;
    if (ownerOfTable(name) || known.has(name) || known.has(bare) || ctes.has(bare)) continue;
    if (/^(pg_catalog\.|information_schema\.)/.test(name) || /^pg_/.test(bare)) continue;
    out.add(name);
  }
  return [...out].sort();
}
