// Launch waitlist (commerce.waitlist_signups), for the operator.
// npm run waitlist:export > waitlist.csv          -> every signup, decrypted, as CSV (type,contact,source,created_at)
// npm run waitlist:export -- --remove <contact>    -> delete one email address or mobile number (a removal request)
// The CSV holds personal contact details: keep it off shared drives and delete it after use.
import { pool } from '../src/db/connection';
import { listWaitlist, normaliseContact, removeFromWaitlist } from '../src/commerce/waitlist';

const csv = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const ri = args.indexOf('--remove');
  if (ri >= 0) {
    const contact = normaliseContact(args[ri + 1] ?? '');
    if (!contact) { console.error('not a valid email address or Indian mobile number'); return 1; }
    console.error(await removeFromWaitlist(contact) ? 'removed' : 'not on the waitlist');
    return 0;
  }
  const rows = await listWaitlist();
  process.stdout.write('type,contact,source,created_at\n');
  for (const r of rows) process.stdout.write([r.type, csv(r.value), r.source, r.createdAt.toISOString()].join(',') + '\n');
  console.error(`${rows.length} signup(s)`);
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; })
  .finally(() => pool.end());
