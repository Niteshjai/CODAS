// Reads the source tree from disk for the ownership ratchet (node-only helper for tests and scripts).
import * as fs from 'fs';
import * as path from 'path';
import { scanFile, Violation } from './ownershipScan';

function walk(dir: string, out: string[]) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
}

/** Backend root = assetmap/backend (the folder holding src/). */
export function backendRoot(): string {
  return path.resolve(__dirname, '..', '..');
}

/** Root-relative module paths (no extension): backend src files, plus agent-worker/... for the worker package. */
export function listSourceFiles(root = backendRoot()): Array<{ rel: string; abs: string }> {
  const files: Array<{ rel: string; abs: string }> = [];
  const src = path.join(root, 'src');
  const all: string[] = [];
  walk(src, all);
  for (const abs of all) files.push({ rel: path.relative(src, abs).replace(/\\/g, '/').replace(/\.ts$/, ''), abs });
  const aw = path.resolve(root, '..', 'agent-worker', 'src');
  if (fs.existsSync(aw)) {
    const awFiles: string[] = [];
    walk(aw, awFiles);
    for (const abs of awFiles) {
      files.push({ rel: 'agent-worker/' + path.relative(aw, abs).replace(/\\/g, '/').replace(/\.ts$/, ''), abs });
    }
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function listSqlFiles(root = backendRoot()): string[] {
  const dir = path.join(root, 'src', 'db');
  const out = [path.join(dir, 'schema.sql')];
  const mig = path.join(dir, 'migrations');
  for (const f of fs.readdirSync(mig).sort()) if (f.endsWith('.sql')) out.push(path.join(mig, f));
  return out;
}

export function scanTree(root = backendRoot()): Violation[] {
  const out: Violation[] = [];
  for (const f of listSourceFiles(root)) out.push(...scanFile(f.rel, fs.readFileSync(f.abs, 'utf8')));
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function baselinePath(root = backendRoot()): string {
  return path.join(root, 'src', 'platform', 'ownershipBaseline.json');
}

export function readBaseline(root = backendRoot()): string[] {
  const p = baselinePath(root);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as string[]) : [];
}
