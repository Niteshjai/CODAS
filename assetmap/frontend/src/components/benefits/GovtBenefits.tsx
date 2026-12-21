import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ShieldCheck, HeartPulse, PiggyBank, CalendarClock, AlertTriangle, Users, Landmark } from 'lucide-react';
import { ListSkeleton } from '../loading/ListSkeleton';
import { ErrorCard } from '../errors/ErrorCard';
import { formatDate } from '../insurance/insuranceData';
import { fetchGovtBenefits, SCHEME_COPY, type FoundScheme, type GovtBenefits as Data, type SchemeId } from './benefitsData';

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
const ICONS: Record<SchemeId, typeof ShieldCheck> = { PMJJBY: HeartPulse, PMSBY: ShieldCheck, APY: PiggyBank };
const FREQUENCY: Record<string, string> = { MONTHLY: 'monthly', QUARTERLY: 'every quarter', HALF_YEARLY: 'every six months' };

/** Days from `from` to `to` (both YYYY-MM-DD). */
const daysUntil = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

function Notice({ tone, icon: Icon, children }: { tone: 'amber' | 'rose'; icon: typeof ShieldCheck; children: React.ReactNode }) {
  const cls = tone === 'amber'
    ? 'bg-amber-50 text-amber-900 border-amber-200 dark:bg-amber-500/10 dark:text-amber-200 dark:border-amber-500/30'
    : 'bg-rose-50 text-rose-900 border-rose-200 dark:bg-rose-500/10 dark:text-rose-200 dark:border-rose-500/30';
  return (
    <p className={`flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[13px] leading-snug ${cls}`}>
      <Icon className="size-4 shrink-0 mt-px" strokeWidth={1.75} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function FoundCard({ s, asOf }: { s: FoundScheme; asOf: string }) {
  const copy = SCHEME_COPY[s.scheme];
  const Icon = ICONS[s.scheme];
  const from = s.account ? `${s.account.institution ?? 'your bank'}${s.account.last4 ? ` ••${s.account.last4}` : ''}` : 'your bank account';
  const active = s.status === 'ACTIVE';
  const renewsSoon = active && s.coveredUntil && daysUntil(asOf, s.coveredUntil) <= 45;

  return (
    <article className="bg-card border border-border rounded-2xl p-5 flex flex-col gap-4 min-w-0" aria-labelledby={`scheme-${s.scheme}`}>
      <header className="flex items-start gap-3">
        <div className="size-10 shrink-0 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center">
          <Icon className="size-5 text-emerald-700 dark:text-emerald-400" strokeWidth={1.75} aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 id={`scheme-${s.scheme}`} className="text-[15px] font-semibold text-foreground leading-snug">{copy.headline(s)}</h3>
          <p className="text-[13px] text-muted-foreground mt-0.5">{copy.short} · {s.name}</p>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${active
          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
          : 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'}`}>
          {active ? 'Active' : s.status === 'LAPSED' ? 'May have ended' : 'Payment late'}
        </span>
      </header>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3 text-sm">
        <div className="min-w-0">
          <dt className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Last paid</dt>
          <dd className="mt-0.5 font-semibold text-foreground break-words">
            {rupees(s.lastAmountPaise)} on {formatDate(s.lastPaidOn)} from {from}
            {s.frequency ? `, ${FREQUENCY[s.frequency]}` : ''}
          </dd>
        </div>
        {s.coveredUntil && (
          <div className="min-w-0">
            <dt className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{active ? 'Covered until' : 'Cover ended'}</dt>
            <dd className="mt-0.5 font-semibold text-foreground">{formatDate(s.coveredUntil)}</dd>
          </div>
        )}
      </dl>

      {renewsSoon && (
        <Notice tone="amber" icon={CalendarClock}>
          Your bank renews this around the end of May. Keep at least {rupees(s.lastAmountPaise)} in {from} so the cover doesn't stop.
        </Notice>
      )}
      {s.status === 'LAPSED' && (
        <Notice tone="rose" icon={AlertTriangle}>
          We didn't see this year's renewal debit, so the cover may have ended on {formatDate(s.coveredUntil)}. Ask your bank whether you're still enrolled and how to restart it.
        </Notice>
      )}
      {s.status === 'OVERDUE' && (
        <Notice tone="rose" icon={AlertTriangle}>
          No contribution since {formatDate(s.lastPaidOn)}. Late contributions can carry a fee and a long gap can stop the account, so ask your bank to check the auto-debit.
        </Notice>
      )}
      {s.confidence === 'MEDIUM' && (
        <p className="text-[12px] text-muted-foreground">
          Likely, not certain: the amount and date match this scheme, but the bank's description doesn't name it.
        </p>
      )}

      <div className="border-t border-border pt-4 flex flex-col gap-2">
        <p className="text-[13px] font-semibold text-foreground">{copy.familyTitle}</p>
        <ul className="list-disc pl-5 text-[13px] text-muted-foreground space-y-1">
          {copy.familySteps.map(step => <li key={step}>{step}</li>)}
        </ul>
        <Link
          to="/dashboard?tab=family"
          className="self-start inline-flex items-center gap-1.5 min-h-11 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2"
        >
          <Users className="size-4" strokeWidth={1.75} aria-hidden="true" /> Note it in your Family Vault
        </Link>
      </div>
    </article>
  );
}

/** Government schemes the user already pays for through their bank (PMJJBY, PMSBY, APY). */
export default function GovtBenefits() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [retrying, setRetrying] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchGovtBenefits());
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="pb-12 text-foreground font-sans">
      <div className="max-w-4xl px-2 mt-4">
        <div className="flex flex-col mb-8 gap-1">
          <h1 className="text-[26px] font-sans font-semibold text-foreground mb-1 flex items-center gap-2 tracking-tight">
            <Landmark className="size-6 text-foreground" strokeWidth={1.5} aria-hidden="true" />
            Government Benefits
          </h1>
          <p className="text-zinc-700 dark:text-zinc-300 text-[15px]">
            Government insurance and pension schemes you pay for through your bank. Families often don't know these exist, so they never claim them.
          </p>
        </div>

        {!data && !error ? (
          <ListSkeleton rows={3} />
        ) : error && !data ? (
          <ErrorCard
            error={error}
            title="We couldn't check your government benefits"
            isRetrying={retrying}
            onRetry={() => { setRetrying(true); void load().finally(() => setRetrying(false)); }}
          />
        ) : data && data.bankAccountsLinked === 0 ? (
          <div className="bg-card border border-border rounded-2xl p-6 flex flex-col items-start gap-3">
            <h2 className="text-[16px] font-semibold">Link a bank account to check</h2>
            <p className="text-[14px] text-muted-foreground">
              These schemes are paid by small automatic debits from a bank account. Link your bank and we'll look for them.
            </p>
            <Link to="/consent" className="inline-flex items-center min-h-11 px-5 rounded-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 text-sm font-semibold">
              Link a bank account
            </Link>
          </div>
        ) : data ? (
          <div className="flex flex-col gap-8">
            {data.found.length > 0 && (
              <section aria-labelledby="benefits-found" className="flex flex-col gap-3">
                <h2 id="benefits-found" className="text-[17px] font-semibold">You have {data.found.length === 1 ? 'this' : 'these'}</h2>
                {data.found.map(s => <FoundCard key={s.scheme} s={s} asOf={data.asOf} />)}
              </section>
            )}

            {data.notFound.length > 0 && (
              <section aria-labelledby="benefits-missing" className="flex flex-col gap-3">
                <div>
                  <h2 id="benefits-missing" className="text-[17px] font-semibold">Not found in your linked accounts</h2>
                  <p className="text-[13px] text-muted-foreground mt-1">
                    We looked at the transactions your banks shared{data.historyFrom ? ` since ${formatDate(data.historyFrom)}` : ''}.
                    If you pay for one of these from another bank, link that bank too. Otherwise you can ask your bank to enrol you.
                  </p>
                </div>
                <ul className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {data.notFound.map(s => {
                    const Icon = ICONS[s.scheme];
                    return (
                      <li key={s.scheme} className="bg-card border border-border rounded-2xl p-4 flex flex-col gap-2">
                        <Icon className="size-5 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                        <div>
                          <p className="text-[14px] font-semibold leading-snug">{SCHEME_COPY[s.scheme].short}</p>
                          <p className="text-[12px] text-muted-foreground leading-snug">{s.name}</p>
                        </div>
                        <p className="text-[13px] text-muted-foreground leading-snug">{SCHEME_COPY[s.scheme].about}</p>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <p className="text-[12px] text-muted-foreground">
              A summary to help you check, not advice. Your bank's terms for each scheme apply. Codas never charges to enrol you or to make a claim.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
