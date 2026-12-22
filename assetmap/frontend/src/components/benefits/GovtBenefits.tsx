import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ShieldCheck, HeartPulse, PiggyBank, CalendarClock, AlertTriangle, Users, Landmark, Sprout, MapPin, Banknote,
  ExternalLink, Plus, EyeOff,
} from 'lucide-react';
import { ListSkeleton } from '../loading/ListSkeleton';
import { ErrorCard } from '../errors/ErrorCard';
import { formatDate } from '../insurance/insuranceData';
import {
  fetchGovtBenefits, hideBenefitCard, showBenefitCard, countLinkOpen, suggestedCards,
  SCHEME_COPY, KISAN_COPY, KISAN_QUESTIONS, KISAN_PORTAL_URL, APY_COPY,
  type ApyCheck, type BankAccountLabel, type BenefitCard, type FoundScheme, type GovtBenefits as Data, type KisanCheck, type SchemeId,
} from './benefitsData';

/** Page order of the "You may be missing" cards */
const CARD_ORDER: BenefitCard[] = ['KISAN_MAY_QUALIFY', 'KISAN_STOPPED', 'APY_CAN_JOIN'];

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
const ICONS: Record<SchemeId, typeof ShieldCheck> = { PMJJBY: HeartPulse, PMSBY: ShieldCheck, APY: PiggyBank };
const FREQUENCY: Record<string, string> = { MONTHLY: 'monthly', QUARTERLY: 'every quarter', HALF_YEARLY: 'every six months' };
const accountLabel = (a: BankAccountLabel | null) =>
  a ? `${a.institution ?? 'your bank'}${a.last4 ? ` ••${a.last4}` : ''}` : 'your bank account';

/** Days from `from` to `to` (both YYYY-MM-DD). */
const daysUntil = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const cardCls = 'bg-card border border-border rounded-2xl p-5 flex flex-col gap-4 min-w-0';
const labelCls = 'text-[11px] font-medium uppercase tracking-wider text-muted-foreground';
const linkCls = 'self-start inline-flex items-center gap-1.5 min-h-11 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2';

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

function Chip({ tone, children }: { tone: 'emerald' | 'rose' | 'sky'; children: React.ReactNode }) {
  const cls = {
    emerald: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
    rose: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300',
    sky: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
  }[tone];
  return <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${cls}`}>{children}</span>;
}

function CardHeader({ id, icon: Icon, title, sub, chip }: {
  id: string; icon: typeof ShieldCheck; title: string; sub: string; chip: React.ReactNode;
}) {
  return (
    <header className="flex items-start gap-3">
      <div className="size-10 shrink-0 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center">
        <Icon className="size-5 text-emerald-700 dark:text-emerald-400" strokeWidth={1.75} aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <h3 id={id} className="text-[15px] font-semibold text-foreground leading-snug">{title}</h3>
        <p className="text-[13px] text-muted-foreground mt-0.5">{sub}</p>
      </div>
      {chip}
    </header>
  );
}

function FamilySteps({ title, steps }: { title: string; steps: string[] }) {
  return (
    <div className="border-t border-border pt-4 flex flex-col gap-2">
      <p className="text-[13px] font-semibold text-foreground">{title}</p>
      <ul className="list-disc pl-5 text-[13px] text-muted-foreground space-y-1">
        {steps.map(step => <li key={step}>{step}</li>)}
      </ul>
      <Link to="/dashboard?tab=family" className={linkCls}>
        <Users className="size-4" strokeWidth={1.75} aria-hidden="true" /> Note it in your Family Vault
      </Link>
    </div>
  );
}

function PortalLink({ children, href = KISAN_PORTAL_URL, card }: { children: React.ReactNode; href?: string; card: BenefitCard }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={linkCls} onClick={() => countLinkOpen(card)}>
      {children} <ExternalLink className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/** "Not for me": hides the suggestion until the user presses "Show again". */
function NotForMe({ what, onHide }: { what: string; onHide: () => void }) {
  return (
    <div className="border-t border-border pt-3 -mb-1">
      <button
        type="button" onClick={onHide} aria-label={`Not for me: hide the ${what} suggestion`}
        className="inline-flex items-center gap-1.5 min-h-11 text-[13px] font-medium text-muted-foreground hover:text-foreground hover:underline underline-offset-2"
      >
        <EyeOff className="size-4" strokeWidth={1.75} aria-hidden="true" /> Not for me
      </button>
    </div>
  );
}

function FoundCard({ s, asOf }: { s: FoundScheme; asOf: string }) {
  const copy = SCHEME_COPY[s.scheme];
  const from = accountLabel(s.account);
  const active = s.status === 'ACTIVE';
  const renewsSoon = active && s.coveredUntil && daysUntil(asOf, s.coveredUntil) <= 45;

  return (
    <article className={cardCls} aria-labelledby={`scheme-${s.scheme}`}>
      <CardHeader
        id={`scheme-${s.scheme}`} icon={ICONS[s.scheme]} title={copy.headline(s)} sub={`${copy.short} · ${s.name}`}
        chip={<Chip tone={active ? 'emerald' : 'rose'}>{active ? 'Active' : s.status === 'LAPSED' ? 'May have ended' : 'Payment late'}</Chip>}
      />

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3 text-sm">
        <div className="min-w-0">
          <dt className={labelCls}>Last paid</dt>
          <dd className="mt-0.5 font-semibold text-foreground break-words">
            {rupees(s.lastAmountPaise)} on {formatDate(s.lastPaidOn)} from {from}
            {s.frequency ? `, ${FREQUENCY[s.frequency]}` : ''}
          </dd>
        </div>
        {s.coveredUntil && (
          <div className="min-w-0">
            <dt className={labelCls}>{active ? 'Covered until' : 'Cover ended'}</dt>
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

      <FamilySteps title={copy.familyTitle} steps={copy.familySteps} />
    </article>
  );
}

/** "1.01 hectares (about 2.5 acres) of farm land in Nashik, Maharashtra, in your name" */
function landLine(land: NonNullable<KisanCheck['land']>): string {
  const area = land.hectares != null
    ? `${land.hectares.toLocaleString('en-IN')} hectares (about ${(land.hectares / 0.4047).toLocaleString('en-IN', { maximumFractionDigits: 1 })} acres) of farm land`
    : land.parcels === 1 ? 'Farm land' : `${land.parcels} pieces of farm land`;
  const where = land.places.length ? ` in ${land.places.join('; ')}` : '';
  const whose = land.ownership === 'SELF' ? ', in your name' : land.ownership === 'SHARED' ? ', held jointly or inherited' : '';
  return `${area}${where}${whose}.`;
}

function KisanReceivingCard({ k }: { k: KisanCheck }) {
  return (
    <article className={cardCls} aria-labelledby="scheme-KISAN">
      <CardHeader
        id="scheme-KISAN" icon={Sprout} title="You receive PM-KISAN farm income support"
        sub={`${KISAN_COPY.short} · ${k.name}`} chip={<Chip tone="emerald">Active</Chip>}
      />
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3 text-sm">
        {k.lastCredit && (
          <div className="min-w-0">
            <dt className={labelCls}>Last payment</dt>
            <dd className="mt-0.5 font-semibold text-foreground break-words">
              {rupees(k.lastCredit.amountPaise)} on {formatDate(k.lastCredit.on)} into {accountLabel(k.lastCredit.account)}
            </dd>
          </div>
        )}
        <div className="min-w-0">
          <dt className={labelCls}>Last 12 months</dt>
          <dd className="mt-0.5 font-semibold text-foreground">
            {rupees(k.receivedInWindowPaise)} in {k.creditsInWindow} {k.creditsInWindow === 1 ? 'payment' : 'payments'}
          </dd>
        </div>
      </dl>
      <FamilySteps title={KISAN_COPY.familyTitle} steps={KISAN_COPY.familySteps} />
    </article>
  );
}

function KisanStoppedCard({ k, onHide }: { k: KisanCheck; onHide: () => void }) {
  return (
    <article className={cardCls} aria-labelledby="scheme-KISAN">
      <CardHeader
        id="scheme-KISAN" icon={Sprout} title="Your PM-KISAN payments seem to have stopped"
        sub={`${KISAN_COPY.short} · ${k.name}`} chip={<Chip tone="rose">Payments stopped</Chip>}
      />
      {k.lastCredit && (
        <dl className="text-sm">
          <dt className={labelCls}>Last payment we saw</dt>
          <dd className="mt-0.5 font-semibold text-foreground break-words">
            {rupees(k.lastCredit.amountPaise)} on {formatDate(k.lastCredit.on)} into {accountLabel(k.lastCredit.account)}
          </dd>
        </dl>
      )}
      <Notice tone="rose" icon={AlertTriangle}>
        No PM-KISAN payment reached your linked accounts in the last 12 months. {KISAN_COPY.stoppedWhy}
      </Notice>
      <PortalLink card="KISAN_STOPPED">Check your status on the official portal</PortalLink>
      <NotForMe what="PM-KISAN" onHide={onHide} />
    </article>
  );
}

type Answer = 'yes' | 'no';

function YesNo({ name, legend, value, onChange }: {
  name: string; legend: string; value: Answer | undefined; onChange: (v: Answer) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-[13px] font-medium text-foreground mb-2">{legend}</legend>
      <div className="flex gap-2">
        {(['yes', 'no'] as const).map(v => (
          <label
            key={v}
            className={`inline-flex items-center gap-2 min-h-11 px-4 rounded-full border text-[13px] font-medium cursor-pointer ${value === v
              ? 'border-emerald-600 bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200'
              : 'border-border text-foreground'}`}
          >
            <input
              type="radio" name={name} value={v} checked={value === v}
              onChange={() => onChange(v)}
              className="size-4 accent-emerald-600"
            />
            {v === 'yes' ? 'Yes' : 'No'}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function KisanCheckCard({ k, bankLinked, onHide }: { k: KisanCheck; bankLinked: boolean; onHide: () => void }) {
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const anyYes = KISAN_QUESTIONS.some(q => answers[q.id] === 'yes');
  const allNo = KISAN_QUESTIONS.every(q => answers[q.id] === 'no');

  return (
    <article className={cardCls} aria-labelledby="scheme-KISAN">
      <CardHeader
        id="scheme-KISAN" icon={Sprout} title={KISAN_COPY.title} sub={KISAN_COPY.about}
        chip={<Chip tone="sky">You may qualify</Chip>}
      />

      <div className="flex flex-col gap-2">
        <p className={labelCls}>How we know</p>
        <ul className="flex flex-col gap-2 text-[13px] text-foreground">
          {k.land && (
            <li className="flex items-start gap-2">
              <MapPin className="size-4 shrink-0 mt-px text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <span>{landLine(k.land)}</span>
            </li>
          )}
          <li className="flex items-start gap-2">
            <Banknote className="size-4 shrink-0 mt-px text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            <span>
              {bankLinked
                ? 'No PM-KISAN payment reached any of your linked accounts in the last 12 months.'
                : 'Link the bank account the money would go to, and we’ll check whether payments already arrive.'}
            </span>
          </li>
        </ul>
      </div>

      <div className="border-t border-border pt-4 flex flex-col gap-3">
        <div>
          <h4 className="text-[14px] font-semibold text-foreground">Three questions we can't answer from your data</h4>
          <p className="text-[13px] text-muted-foreground mt-1">
            {KISAN_COPY.family} A “Yes” to any of them usually rules the family out. Your answers stay on this page; we don't save them.
          </p>
        </div>
        {KISAN_QUESTIONS.map(q => (
          <YesNo
            key={q.id} name={`kisan-${q.id}`} legend={q.text} value={answers[q.id]}
            onChange={v => setAnswers(a => ({ ...a, [q.id]: v }))}
          />
        ))}
      </div>

      <div aria-live="polite">
        {anyYes ? (
          <div className="rounded-xl border border-border bg-muted/40 px-4 py-3 flex flex-col gap-1">
            <p className="text-[13px] text-foreground">
              A “Yes” usually means your family can't get PM-KISAN. If you're not sure, the official portal lists every rule.
            </p>
            <PortalLink card="KISAN_MAY_QUALIFY">Check the rules on the official portal</PortalLink>
          </div>
        ) : allNo ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 dark:border-emerald-500/30 dark:bg-emerald-500/10 px-4 py-3 flex flex-col gap-1">
            <p className="text-[14px] font-semibold text-emerald-900 dark:text-emerald-200">Three times “No”? Apply for free</p>
            <p className="text-[13px] text-emerald-900 dark:text-emerald-200">
              Register on the official PM-KISAN portal or at a Common Service Centre. You'll need Aadhaar, the land record and your bank account.
              Codas never applies for you and never charges for this.
            </p>
            <PortalLink card="KISAN_MAY_QUALIFY">Open the official portal</PortalLink>
          </div>
        ) : null}
      </div>
      <NotForMe what="PM-KISAN" onHide={onHide} />
    </article>
  );
}

const ageText = (a: { min: number; max: number }) => (a.min === a.max ? String(a.min) : `${a.min} or ${a.max}`);

function ApyJoinCard({ apy, historyFrom, onHide }: { apy: ApyCheck; historyFrom: string | null; onHide: () => void }) {
  const [answer, setAnswer] = useState<Answer | undefined>();
  return (
    <article className={cardCls} aria-labelledby="scheme-APY-join">
      <CardHeader
        id="scheme-APY-join" icon={PiggyBank} title={APY_COPY.title} sub={APY_COPY.about}
        chip={<Chip tone="sky">You may qualify</Chip>}
      />

      <div className="flex flex-col gap-2">
        <p className={labelCls}>How we know</p>
        <ul className="flex flex-col gap-2 text-[13px] text-foreground">
          {apy.age && (
            <li className="flex items-start gap-2">
              <CalendarClock className="size-4 shrink-0 mt-px text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <span>
                Your Aadhaar KYC says you are {ageText(apy.age)}. You can join from {apy.joiningAge.min} to {apy.joiningAge.max}.
              </span>
            </li>
          )}
          <li className="flex items-start gap-2">
            <Banknote className="size-4 shrink-0 mt-px text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            <span>
              No Atal Pension Yojana contribution left your linked bank accounts{historyFrom ? ` since ${formatDate(historyFrom)}` : ''}.
            </span>
          </li>
        </ul>
      </div>

      <div className="border-t border-border pt-4 flex flex-col gap-3">
        <div>
          <h4 className="text-[14px] font-semibold text-foreground">One question we can't answer from your data</h4>
          <p className="text-[13px] text-muted-foreground mt-1">Your answer stays on this page; we don't save it.</p>
        </div>
        <YesNo name="apy-tax" legend={APY_COPY.question} value={answer} onChange={setAnswer} />
      </div>

      <div aria-live="polite">
        {answer === 'yes' ? (
          <div className="rounded-xl border border-border bg-muted/40 px-4 py-3 flex flex-col gap-1">
            <p className="text-[13px] text-foreground">{APY_COPY.yesAnswer}</p>
            <PortalLink href={apy.infoUrl} card="APY_CAN_JOIN">Read the rules on PFRDA's site</PortalLink>
          </div>
        ) : answer === 'no' ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 dark:border-emerald-500/30 dark:bg-emerald-500/10 px-4 py-3 flex flex-col gap-1">
            <p className="text-[14px] font-semibold text-emerald-900 dark:text-emerald-200">You can likely join</p>
            <p className="text-[13px] text-emerald-900 dark:text-emerald-200">{APY_COPY.noAnswer}</p>
            <PortalLink href={apy.infoUrl} card="APY_CAN_JOIN">Read about Atal Pension Yojana on PFRDA's site</PortalLink>
          </div>
        ) : null}
      </div>
      <NotForMe what="Atal Pension Yojana" onHide={onHide} />
    </article>
  );
}

/** Government schemes the user already has (PMJJBY, PMSBY, APY, PM-KISAN), and PM-KISAN or APY they may be missing. */
export default function GovtBenefits({ onAddFarmLand }: { onAddFarmLand?: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Where focus goes after "Not for me" (the card is gone) and after "Show again"
  const [focusAfter, setFocusAfter] = useState<'show-again' | 'missing' | null>(null);
  const showAgainRef = useRef<HTMLButtonElement>(null);
  const missingHeadingRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchGovtBenefits());
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!focusAfter) return;
    (focusAfter === 'show-again' ? showAgainRef.current : missingHeadingRef.current)?.focus();
    setFocusAfter(null);
  }, [focusAfter, data]);

  const suggestions = data ? data.suggestions ?? suggestedCards(data) : [];
  const hidden = data?.hidden ?? [];
  const showing = (card: BenefitCard) => suggestions.includes(card);
  // Moves cards between shown and hidden one by one, so a failure only undoes its own card
  const moveCards = (cards: BenefitCard[], to: 'hidden' | 'shown') => setData(d => {
    if (!d) return d;
    const sug = d.suggestions ?? suggestedCards(d);
    const hid = d.hidden ?? [];
    const applies = new Set([...sug, ...hid]);
    const nowHidden = new Set(to === 'hidden' ? [...hid, ...cards] : hid.filter(c => !cards.includes(c)));
    return {
      ...d,
      suggestions: CARD_ORDER.filter(c => applies.has(c) && !nowHidden.has(c)),
      hidden: CARD_ORDER.filter(c => applies.has(c) && nowHidden.has(c)),
    };
  });

  const hide = async (card: BenefitCard) => {
    setActionError(null);
    moveCards([card], 'hidden');
    setFocusAfter('show-again');
    try {
      await hideBenefitCard(card);
    } catch {
      moveCards([card], 'shown');
      setActionError("We couldn't hide that suggestion. Please try again.");
    }
  };

  const showAgain = async () => {
    const cards = hidden;
    setActionError(null);
    moveCards(cards, 'shown');
    setFocusAfter('missing');
    const failed: BenefitCard[] = [];
    for (const card of cards) {
      try { await showBenefitCard(card); } catch { failed.push(card); }
    }
    if (failed.length) {
      moveCards(failed, 'hidden');
      setActionError("We couldn't show every suggestion again. Please try again.");
    }
  };

  const kisan = data?.kisan ?? null;
  const bankLinked = !!data && data.bankAccountsLinked > 0;
  const found = bankLinked ? data!.found : [];
  const receiving = kisan?.status === 'RECEIVING';
  const haveCount = found.length + (receiving ? 1 : 0);
  const noFarmLand = bankLinked && kisan?.status === 'NO_FARM_LAND';
  const apy = data?.apy ?? null;
  // The pension moves to "You may be missing" when the user can join, and is left out when they can't
  const notFound = bankLinked
    ? data!.notFound.filter(s => s.scheme !== 'APY' || !(apy?.status === 'CAN_JOIN' || apy?.status === 'OUTSIDE_JOINING_AGE'))
    : [];
  const missingCount = suggestions.length;
  const notFoundCount = notFound.length + (noFarmLand ? 1 : 0);

  return (
    <div className="pb-12 text-foreground font-sans">
      <div className="max-w-4xl px-2 mt-4">
        <div className="flex flex-col mb-8 gap-1">
          <h1 className="text-[26px] font-sans font-semibold text-foreground mb-1 flex items-center gap-2 tracking-tight">
            <Landmark className="size-6 text-foreground" strokeWidth={1.5} aria-hidden="true" />
            Government Benefits
          </h1>
          <p className="text-zinc-700 dark:text-zinc-300 text-[15px]">
            Government schemes you already have through your bank, and ones you may be missing. Families often don't know these exist, so they never claim them.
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
        ) : data ? (
          <div className="flex flex-col gap-8">
            {!bankLinked && (
              <div className="bg-card border border-border rounded-2xl p-6 flex flex-col items-start gap-3">
                <h2 className="text-[16px] font-semibold">Link a bank account to check</h2>
                <p className="text-[14px] text-muted-foreground">
                  These schemes are paid by small automatic debits from a bank account. Link your bank and we'll look for them.
                </p>
                <Link to="/consent" className="inline-flex items-center min-h-11 px-5 rounded-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 text-sm font-semibold">
                  Link a bank account
                </Link>
              </div>
            )}

            {haveCount > 0 && (
              <section aria-labelledby="benefits-found" className="flex flex-col gap-3">
                <h2 id="benefits-found" className="text-[17px] font-semibold">You have {haveCount === 1 ? 'this' : 'these'}</h2>
                {found.map(s => <FoundCard key={s.scheme} s={s} asOf={data.asOf} />)}
                {receiving && kisan && <KisanReceivingCard k={kisan} />}
              </section>
            )}

            {missingCount > 0 && (
              <section aria-labelledby="benefits-missing-out" className="flex flex-col gap-3">
                <h2 id="benefits-missing-out" ref={missingHeadingRef} tabIndex={-1} className="text-[17px] font-semibold outline-none">
                  You may be missing {missingCount === 1 ? 'this' : 'these'}
                </h2>
                {kisan && showing('KISAN_MAY_QUALIFY') && (
                  <KisanCheckCard k={kisan} bankLinked={bankLinked} onHide={() => void hide('KISAN_MAY_QUALIFY')} />
                )}
                {kisan && showing('KISAN_STOPPED') && <KisanStoppedCard k={kisan} onHide={() => void hide('KISAN_STOPPED')} />}
                {apy && showing('APY_CAN_JOIN') && (
                  <ApyJoinCard apy={apy} historyFrom={data.historyFrom} onHide={() => void hide('APY_CAN_JOIN')} />
                )}
              </section>
            )}

            <div aria-live="polite" className="empty:hidden flex flex-col gap-2">
              {actionError && <Notice tone="rose" icon={AlertTriangle}>{actionError}</Notice>}
              {hidden.length > 0 && (
                <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
                  <span>You hid {hidden.length === 1 ? '1 suggestion' : `${hidden.length} suggestions`} with “Not for me”.</span>
                  <button
                    type="button" ref={showAgainRef} onClick={() => void showAgain()}
                    className="inline-flex items-center min-h-11 font-semibold text-emerald-700 dark:text-emerald-400 hover:underline underline-offset-2"
                  >
                    {hidden.length === 1 ? 'Show it again' : 'Show them again'}
                  </button>
                </p>
              )}
            </div>

            {notFoundCount > 0 && (
              <section aria-labelledby="benefits-missing" className="flex flex-col gap-3">
                <div>
                  <h2 id="benefits-missing" className="text-[17px] font-semibold">Not found in your linked accounts</h2>
                  <p className="text-[13px] text-muted-foreground mt-1">
                    We looked at the transactions your banks shared{data.historyFrom ? ` since ${formatDate(data.historyFrom)}` : ''}.
                    If you pay for one of these from another bank, link that bank too. Otherwise you can ask your bank to enrol you.
                  </p>
                </div>
                <ul className={`grid grid-cols-1 gap-3 ${notFoundCount % 3 === 0 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
                  {notFound.map(s => {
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
                  {noFarmLand && kisan && (
                    <li className="bg-card border border-border rounded-2xl p-4 flex flex-col gap-2">
                      <Sprout className="size-5 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                      <div>
                        <p className="text-[14px] font-semibold leading-snug">{KISAN_COPY.short}</p>
                        <p className="text-[12px] text-muted-foreground leading-snug">{kisan.name}</p>
                      </div>
                      <p className="text-[13px] text-muted-foreground leading-snug">
                        {KISAN_COPY.about} We didn't find farm land in your records.
                      </p>
                      {onAddFarmLand && (
                        <button type="button" onClick={onAddFarmLand} className={linkCls}>
                          <Plus className="size-4" strokeWidth={1.75} aria-hidden="true" /> Add your farm land
                        </button>
                      )}
                    </li>
                  )}
                </ul>
              </section>
            )}

            <p className="text-[12px] text-muted-foreground">
              A summary to help you check, not advice. Each scheme decides who qualifies, and your bank's terms apply. Codas never charges to enrol you, to apply or to make a claim.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
