// npm run erasure:status                 -> incomplete account-deletion sagas
// npm run erasure:status -- --minutes 30 -> only those without progress for 30 minutes
// npm run erasure:status -- <userId>     -> one erasure, complete or not
// Prints ids, stages and error codes only (no PII). Exit code 1 if any listed erasure is incomplete.
import { pool } from '../src/db/connection';
import { getErasureStatus, listIncompleteErasures } from '../src/identity/userErasure';

async function main() {
  const args = process.argv.slice(2);
  const mi = args.indexOf('--minutes');
  const minutes = mi >= 0 ? Math.max(0, parseInt(args[mi + 1] ?? '0', 10) || 0) : 0;
  const userId = args.find((a, i) => !a.startsWith('--') && i !== mi + 1);

  const rows = userId
    ? [await getErasureStatus(userId)].filter((r): r is NonNullable<typeof r> => r !== null)
    : await listIncompleteErasures(minutes);
  if (rows.length === 0) {
    console.log(userId ? 'no erasure recorded for that user' : 'no incomplete erasures');
    return 0;
  }
  const now = Date.now();
  for (const r of rows) {
    const idleMin = Math.round((now - r.updatedAt.getTime()) / 60000);
    console.log([
      r.userId,
      r.completedAt ? `completed ${r.completedAt.toISOString()}` : `stage ${r.stage}, pending [${r.pending.join(', ')}], idle ${idleMin} min`,
      `attempts ${r.attempts}`,
      r.lastError ? `last error: ${r.lastError}` : '',
    ].filter(Boolean).join(' | '));
  }
  return rows.some((r) => !r.completedAt) ? 1 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; })
  .finally(() => pool.end());
