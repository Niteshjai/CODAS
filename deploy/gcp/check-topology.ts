// Fails when SPLIT_SERVICES / SPLIT_JOB_GROUPS in names.sh drift from the backend's service map.
// Run from assetmap/backend:  npx tsx ../../deploy/gcp/check-topology.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_SERVICES, JOB_GROUPS } from '../../assetmap/backend/src/runtime/serviceMap';

const names = readFileSync(join(__dirname, 'names.sh'), 'utf8');
const list = (v: string): string[] => {
  const m = names.match(new RegExp(`^${v}="([^"]*)"`, 'm'));
  if (!m) throw new Error(`${v} not found in names.sh`);
  return m[1].trim().split(/\s+/);
};
const expectedServices = API_SERVICES.map(s => `${s.name}:${s.pgPoolMax}`);
const expectedGroups = JOB_GROUPS.map(g => `${g.name}:${g.service}:${g.pgPoolMax}`);
let bad = false;
for (const [v, want] of [['SPLIT_SERVICES', expectedServices], ['SPLIT_JOB_GROUPS', expectedGroups]] as const) {
  const have = list(v);
  if (have.join(' ') !== want.join(' ')) {
    console.error(`${v} in names.sh is out of date.\n  have: ${have.join(' ')}\n  want: ${want.join(' ')}`);
    bad = true;
  }
}
process.exit(bad ? 1 : 0);
