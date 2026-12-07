import { Link } from 'react-router-dom';
import { Shield, CalendarClock, AlertTriangle, UserX, Info, ArrowUpRight } from 'lucide-react';
import { formatINRFull } from '../land/landFormat';
import {
  type PolicyItem, POLICY_TYPE_LABELS, FREQUENCY_LABELS, formatDate,
} from './insuranceData';

const rupees = (paise: number) => formatINRFull(paise / 100);

function dueText(p: PolicyItem): string[] {
  const r = p.renewal;
  const out: string[] = [];
  if (r.dueReasons.includes('PREMIUM_DUE') && r.nextPremiumDate) {
    const days = r.premiumDueInDays ?? 0;
    out.push(`Premium due about ${formatDate(r.nextPremiumDate)}${days === 0 ? ' (today)' : ` (in ${days} day${days === 1 ? '' : 's'})`}${r.nextPremiumEstimated ? ', estimated' : ''}`);
  }
  if (r.dueReasons.includes('ENDS_SOON') && r.endDate) {
    const days = r.endsInDays ?? 0;
    out.push(`Ends ${formatDate(r.endDate)} (${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`})`);
  }
  return out;
}

const name = (p: PolicyItem) => [p.insurer, p.planName].filter(Boolean).join(' · ') || `${POLICY_TYPE_LABELS[p.policyType] ?? 'Insurance'} policy`;

function Badge({ tone, children }: { tone: 'amber' | 'rose' | 'muted'; children: React.ReactNode }) {
  const cls = {
    amber: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    rose: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300',
    muted: 'bg-muted text-muted-foreground',
  }[tone];
  return <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${cls}`}>{children}</span>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm font-semibold text-foreground break-words">{children}</dd>
    </div>
  );
}

function PolicyCard({ p }: { p: PolicyItem }) {
  const r = p.renewal;
  const end = p.endDate && p.maturityDate ? [p.endDate, p.maturityDate].sort()[0] : (p.endDate || p.maturityDate);
  const inactive = p.status && p.status !== 'ACTIVE';
  return (
    <article className="bg-card border border-border rounded-2xl p-4 sm:p-5 flex flex-col gap-3 min-w-0">
      <header className="flex items-start gap-3">
        <div className="size-9 shrink-0 rounded-xl bg-muted flex items-center justify-center">
          <Shield className="size-4 text-foreground" strokeWidth={1.75} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-bold text-foreground leading-snug break-words">{name(p)}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {POLICY_TYPE_LABELS[p.policyType] ?? p.policyType}
            {p.policyNumberMasked ? ` · ${p.policyNumberMasked}` : ''}
          </p>
        </div>
        {inactive && <Badge tone="muted">{p.status}</Badge>}
      </header>

      {(r.dueSoon || r.checkStatus || p.nomineePresent === false) && (
        <div className="flex flex-wrap gap-1.5">
          {r.dueSoon && <Badge tone="amber"><CalendarClock className="size-3" />Due soon</Badge>}
          {r.checkStatus && <Badge tone="rose"><AlertTriangle className="size-3" />Check status</Badge>}
          {p.nomineePresent === false && (
            <Link
              to="/nominee/update"
              state={p.nomineeAssetId ? { assetIds: [p.nomineeAssetId], institutionName: p.insurer ?? undefined } : undefined}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap bg-rose-100 text-rose-800 hover:bg-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25 transition"
            >
              <UserX className="size-3" />No nominee<ArrowUpRight className="size-3" />
            </Link>
          )}
        </div>
      )}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        {p.sumAssuredPaise != null && <Field label="Sum assured">{rupees(p.sumAssuredPaise)}</Field>}
        {p.sumAssuredPaise == null && p.reportedValuePaise != null && <Field label="Reported value">{rupees(p.reportedValuePaise)}</Field>}
        {p.premiumPaise != null && (
          <Field label="Premium">
            {rupees(p.premiumPaise)}{p.premiumFrequency ? ` / ${FREQUENCY_LABELS[p.premiumFrequency] ?? p.premiumFrequency.toLowerCase()}` : ''}
          </Field>
        )}
        {p.startDate && <Field label="Started">{formatDate(p.startDate)}</Field>}
        {end && <Field label={p.endDate && p.endDate === end ? 'Ends' : 'Matures'}>{formatDate(end)}</Field>}
        {r.nextPremiumDate && (
          <Field label="Next premium">{formatDate(r.nextPremiumDate)}{r.nextPremiumEstimated ? <span className="text-muted-foreground font-normal"> (estimated)</span> : null}</Field>
        )}
        <Field label="Nominee">{p.nomineePresent === true ? 'Yes' : p.nomineePresent === false ? 'No' : 'Not checked'}</Field>
      </dl>

      <footer className="mt-auto pt-2 border-t border-border text-[11px] text-muted-foreground flex items-center gap-1.5">
        <Info className="size-3 shrink-0" />
        <span>
          {p.origin === 'canonical_assets' ? `Found by your asset scan via ${p.sourceLabel}` : `From ${p.sourceLabel}`}
        </span>
      </footer>
    </article>
  );
}

export default function InsurancePolicies({ policies }: { policies: PolicyItem[] }) {
  const due = policies.filter(p => p.renewal.dueSoon);
  const check = policies.filter(p => p.renewal.checkStatus);

  return (
    <section aria-label="Your policies" className="space-y-3 text-left">
      <h2 className="text-lg font-bold text-foreground">Your policies</h2>

      {(due.length > 0 || check.length > 0) && (
        <div className="rounded-2xl border border-amber-300/60 bg-amber-50 dark:bg-amber-500/10 dark:border-amber-500/30 p-4 flex gap-3">
          <CalendarClock className="size-5 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
          <div className="min-w-0 space-y-1 text-sm text-amber-900 dark:text-amber-100">
            {due.map(p => (
              <p key={p.id} className="break-words"><span className="font-semibold">{name(p)}:</span> {dueText(p).join('; ')}</p>
            ))}
            {check.map(p => (
              <p key={p.id} className="break-words"><span className="font-semibold">{name(p)}:</span> still marked active but ended {formatDate(p.renewal.endDate)}. Check its status with the insurer.</p>
            ))}
          </div>
        </div>
      )}

      {policies.length === 0 ? (
        <div className="bg-card border border-border rounded-2xl p-5 text-sm text-muted-foreground">
          No insurance policies found yet. Policies appear here after you link your accounts through Account Aggregator, or when your asset scan finds them.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {policies.map(p => <PolicyCard key={p.id} p={p} />)}
        </div>
      )}
    </section>
  );
}
