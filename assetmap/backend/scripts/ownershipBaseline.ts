// npm run ownership:baseline  -> rewrite src/platform/ownershipBaseline.json with the current violations
// npm run ownership:report    -> print counts per service and kind and the worst files
import * as fs from 'fs';
import { baselinePath, scanTree } from '../src/platform/ownershipTree';

const mode = process.argv[2] ?? 'baseline';
const violations = scanTree();

if (mode === 'baseline') {
  const keys = [...new Set(violations.map(v => v.key))].sort();
  fs.writeFileSync(baselinePath(), JSON.stringify(keys, null, 2) + '\n');
  console.log(`ownership baseline written: ${keys.length} violations -> ${baselinePath()}`);
} else {
  const count = (f: (v: (typeof violations)[number]) => string) => {
    const m = new Map<string, number>();
    for (const v of violations) m.set(f(v), (m.get(f(v)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  console.log(`total violations: ${violations.length}`);
  console.log('\nby owner of the offending file:');
  for (const [k, n] of count(v => v.fileOwner)) console.log(`  ${k.padEnd(10)} ${n}`);
  console.log('\nby kind:');
  for (const [k, n] of count(v => v.kind)) console.log(`  ${k.padEnd(10)} ${n}`);
  console.log('\nby owner of the thing touched:');
  for (const [k, n] of count(v => v.owner)) console.log(`  ${k.padEnd(10)} ${n}`);
  console.log('\ntop offending files:');
  for (const [k, n] of count(v => v.file).slice(0, 15)) console.log(`  ${String(n).padStart(3)}  ${k}`);
}
