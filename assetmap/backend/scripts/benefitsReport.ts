// How the Govt. Benefits suggestions are doing (plan phase 3: "Measure, then widen"), for the operator.
// npm run benefits:report                 -> all time
// npm run benefits:report -- --days 30    -> users whose last view, link open or dismissal was in the last 30 days
// npm run benefits:report -- --json       -> the same numbers as JSON
// Counts of users only: no user ids, names or scheme details are printed.
import { pool } from '../src/db/connection';
import { benefitsReport, type CardReport } from '../src/accounts/benefitCards';

const LABELS: Record<CardReport['card'], string> = {
  KISAN_MAY_QUALIFY: 'PM-KISAN: may qualify',
  KISAN_STOPPED: 'PM-KISAN: payments stopped',
  APY_CAN_JOIN: 'Atal Pension Yojana: can join',
};

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : '-');

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const di = args.indexOf('--days');
  let since: Date | null = null;
  if (di >= 0) {
    const days = Number(args[di + 1]);
    if (!Number.isInteger(days) || days < 1) { console.error('--days needs a whole number of days, 1 or more'); return 1; }
    since = new Date(Date.now() - days * 86_400_000);
  }
  const report = await benefitsReport(pool, since);
  if (args.includes('--json')) { process.stdout.write(JSON.stringify(report, null, 2) + '\n'); return 0; }

  const rows = [
    ['Suggestion', 'Shown to', 'Opened site', 'Opened %', 'Not for me', 'Hidden now'],
    ...report.cards.map(c => [
      LABELS[c.card], String(c.shown), String(c.openedLink), pct(c.openedLink, c.shown), String(c.dismissed), String(c.hiddenNow),
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  const line = (r: string[]) => r.map((v, i) => (i === 0 ? v.padEnd(widths[i]) : v.padStart(widths[i]))).join('  ');
  console.log(`Govt. Benefits suggestions, ${report.since ? `since ${report.since.slice(0, 10)}` : 'all time'} (users)`);
  console.log(`Opened the Govt. Benefits tab: ${report.pageViewers}`);
  console.log('');
  for (const r of rows) console.log(line(r));
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => { console.error(err instanceof Error ? err.message : err); process.exitCode = 2; })
  .finally(() => pool.end());
