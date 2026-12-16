import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Building2,
  Check,
  CircleX,
  Coins,
  FileText,
  Landmark,
  LineChart,
  MapPinned,
  PiggyBank,
  ShieldCheck,
  Sprout,
  Umbrella,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { Eyebrow, accent, arrow, container, muted, primaryBtn } from './site';

/* More landing page sections. Prerendered in Node like Landing.tsx: browser APIs only in effects. */

// Asset types Codas can find: Account Aggregator FI types the backend handles
// (services/accountAggregator.ts), land records and unclaimed money searches.
const ASSET_TYPES: { icon: LucideIcon; label: string }[] = [
  { icon: Wallet, label: 'Savings accounts' },
  { icon: PiggyBank, label: 'Fixed & recurring deposits' },
  { icon: LineChart, label: 'Mutual funds' },
  { icon: Building2, label: 'Shares' },
  { icon: Landmark, label: 'Pension (NPS)' },
  { icon: ShieldCheck, label: 'Life insurance' },
  { icon: Umbrella, label: 'General insurance' },
  { icon: MapPinned, label: 'Land records' },
  { icon: Coins, label: 'Unclaimed dividends' },
  { icon: Sprout, label: 'Dormant accounts' },
  { icon: FileText, label: 'DigiLocker documents' },
];

export function AssetStrip() {
  const chip = (t: (typeof ASSET_TYPES)[number], i: number, hidden = false) => (
    <li key={i} aria-hidden={hidden || undefined} className="flex shrink-0 items-center gap-2.5 rounded-full border border-black/5 bg-white px-4 py-2.5 text-[14px] font-medium shadow-sm dark:border-white/10 dark:bg-[#121a16]">
      <t.icon className={`size-[18px] ${accent}`} aria-hidden="true" />{t.label}
    </li>
  );
  return (
    <section aria-labelledby="finds-title" className="border-y border-black/5 bg-white/60 py-8 dark:border-white/10 dark:bg-white/[0.02]">
      <h2 id="finds-title" className={`text-center text-[13px] font-semibold uppercase tracking-[0.16em] ${muted}`}>What Codas finds</h2>
      <div className="landing-marquee mt-5">
        <ul className="landing-marquee-track">
          {ASSET_TYPES.map((t, i) => chip(t, i))}
          {/* Second copy makes the loop seamless; hidden from screen readers */}
          {ASSET_TYPES.map((t, i) => chip(t, i + ASSET_TYPES.length, true))}
        </ul>
      </div>
    </section>
  );
}

const COMPARE: [string, string][] = [
  ['Accounts spread across many banks and apps', 'Every account in one dashboard'],
  ['Insurance papers in a drawer somewhere', 'Policies listed, each with its nominee'],
  ['Nominees missing or out of date', 'Missing nominees flagged, with guided updates'],
  ['Land records sitting in another office', 'Land records found and saved'],
  ['Money quietly moving to unclaimed funds', 'Unclaimed money found, with help to recover it'],
  ['Family unsure where to look', 'Family invited, and a will ready to sign'],
];

export function Comparison() {
  return (
    <section aria-labelledby="compare-title" className="pt-24 sm:pt-32">
      <div className={`${container} landing-reveal`}>
        <div className="mx-auto max-w-[44rem] text-center">
          <Eyebrow>Why Codas</Eyebrow>
          <h2 id="compare-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">From scattered to sorted</h2>
        </div>
        <div className="mt-14 grid gap-5 md:grid-cols-2">
          <div className="rounded-[1.75rem] border border-black/5 bg-white p-7 sm:p-8 dark:border-white/10 dark:bg-[#121a16]">
            <h3 className={`text-[15px] font-semibold uppercase tracking-[0.12em] ${muted}`}>Without Codas</h3>
            <ul className="mt-6 space-y-4">
              {COMPARE.map(([before]) => (
                <li key={before} className={`flex gap-3 text-[16px] leading-snug ${muted}`}>
                  <CircleX className="mt-0.5 size-5 shrink-0 text-[#b45309] dark:text-[#fbbf24]" aria-hidden="true" />{before}
                </li>
              ))}
            </ul>
          </div>
          <div className="relative overflow-hidden rounded-[1.75rem] bg-[#0b1f17] p-7 text-white sm:p-8">
            <div aria-hidden="true" className="absolute -right-20 -top-20 size-64 rounded-full bg-[#10b981]/25 blur-3xl" />
            <h3 className="relative text-[15px] font-semibold uppercase tracking-[0.12em] text-[#6ee7b7]">With Codas</h3>
            <ul className="relative mt-6 space-y-4">
              {COMPARE.map(([, after]) => (
                <li key={after} className="flex gap-3 text-[16px] font-medium leading-snug">
                  <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-[#10b981] text-[#04140d]"><Check className="size-3.5" strokeWidth={3} aria-hidden="true" /></span>{after}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

// Plans as seeded in backend migration 011_plans_billing.sql (prices, limits and features).
// The signed-in pricing page reads them live from the API; keep this copy in step.
const PLANS = [
  {
    id: 'free',
    name: 'Free',
    tagline: 'Discover what you own',
    monthly: '₹0',
    yearly: '₹0',
    period: 'forever',
    features: ['Asset dashboard', 'Up to 3 land parcels', 'Nominee check', 'Dormant account finder', 'Net worth, last 3 months', 'Email alerts', '1 unclaimed money search a year'],
  },
  {
    id: 'plus',
    name: 'Plus',
    tagline: 'For serious financial health',
    monthly: '₹199',
    yearly: '₹1,799',
    yearlyPerMonth: '₹150',
    popular: true,
    features: ['Everything in Free', 'Unlimited land parcels', 'Unlimited unclaimed money searches', 'Net worth, last 24 months', 'SMS and push alerts', 'Insurance gap finder', 'Unlimited PDF reports'],
  },
  {
    id: 'pro',
    name: 'Pro',
    tagline: 'For complete financial control',
    monthly: '₹499',
    yearly: '₹4,499',
    yearlyPerMonth: '₹375',
    features: ['Everything in Plus', 'Will builder with e-signing', 'Family vault for 4 members', 'Loan eligibility', 'DigiLocker document vault', 'AI assistant', 'Spend analyser'],
  },
] as const;

export function Pricing({ signedIn }: { signedIn: boolean }) {
  const [yearly, setYearly] = useState(false);
  const toggle = 'rounded-full px-4 py-2 text-[14px] font-semibold transition';
  return (
    <section id="pricing" aria-labelledby="pricing-title" className="scroll-mt-16 border-t border-black/5 bg-white py-24 sm:py-32 dark:border-white/10 dark:bg-[#0e1512]">
      <div className={`${container} landing-reveal`}>
        <div className="mx-auto max-w-[44rem] text-center">
          <Eyebrow>Pricing</Eyebrow>
          <h2 id="pricing-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Start free. Upgrade any time.</h2>
          <p className={`mt-4 text-[17px] leading-relaxed ${muted}`}>Pay monthly or yearly. Cancel renewal any time.</p>
          <div role="group" aria-label="Billing period" className="mt-8 inline-flex rounded-full border border-black/10 bg-[#f6f8f7] p-1 dark:border-white/10 dark:bg-white/5">
            <button type="button" aria-pressed={!yearly} onClick={() => setYearly(false)} className={`${toggle} ${!yearly ? 'bg-[#0f1a14] text-white dark:bg-white dark:text-[#0a0f0d]' : muted}`}>Monthly</button>
            <button type="button" aria-pressed={yearly} onClick={() => setYearly(true)} className={`${toggle} ${yearly ? 'bg-[#0f1a14] text-white dark:bg-white dark:text-[#0a0f0d]' : muted}`}>
              Yearly <span className={yearly ? 'text-[#6ee7b7] dark:text-[#047857]' : accent}>save 25%</span>
            </button>
          </div>
        </div>

        <div className="mt-12 grid gap-6 lg:grid-cols-3">
          {PLANS.map((p) => {
            const popular = 'popular' in p && p.popular;
            const price = yearly ? p.yearly : p.monthly;
            const per = p.id === 'free' ? 'forever' : yearly ? 'per year' : 'per month';
            return (
              <article
                key={p.id}
                aria-labelledby={`plan-${p.id}`}
                className={`relative flex flex-col rounded-[1.75rem] p-7 sm:p-8 ${
                  popular
                    ? 'bg-[#0b1f17] text-white shadow-[0_30px_70px_-30px_rgba(6,78,59,0.7)] lg:-my-3 lg:py-11'
                    : 'border border-black/5 bg-[#f6f8f7] dark:border-white/10 dark:bg-[#121a16]'
                }`}
              >
                {popular && <span className="absolute right-6 top-6 rounded-full bg-[#10b981] px-3 py-1 text-[12px] font-bold text-[#04140d]">Most popular</span>}
                <h3 id={`plan-${p.id}`} className="font-headline-md text-[22px] font-bold">{p.name}</h3>
                <p className={`mt-1 text-[15px] ${popular ? 'text-[#c9d8d0]' : muted}`}>{p.tagline}</p>
                <p className="mt-6 flex items-baseline gap-2">
                  <span className="font-headline-md text-[44px] font-bold tracking-tight tabular-nums">{price}</span>
                  <span className={`text-[15px] ${popular ? 'text-[#c9d8d0]' : muted}`}>{per}</span>
                </p>
                <p className={`mt-1 h-5 text-[13.5px] ${popular ? 'text-[#9fb5aa]' : muted}`}>
                  {'yearlyPerMonth' in p &&
                    (yearly ? `That’s ${p.yearlyPerMonth} a month, billed yearly` : `or ${p.yearly} a year, saving 25%`)}
                  {p.id === 'free' && 'No card needed'}
                </p>
                <ul className="mt-6 space-y-3 text-[15px]">
                  {p.features.map((f) => (
                    <li key={f} className="flex gap-3">
                      <Check className={`mt-0.5 size-[18px] shrink-0 ${popular ? 'text-[#6ee7b7]' : accent}`} strokeWidth={2.5} aria-hidden="true" />
                      <span className={popular ? 'text-[#e3ece7]' : ''}>{f}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-auto pt-8">
                  <Link
                    to={signedIn ? (p.id === 'free' ? '/dashboard' : '/pricing') : '/login'}
                    className={`flex w-full items-center justify-center gap-2 rounded-full px-6 py-3.5 text-[15px] font-semibold transition ${
                      popular
                        ? 'bg-[#10b981] text-[#04140d] hover:bg-[#34d399]'
                        : 'border border-black/10 bg-white hover:bg-[#ecfdf5] dark:border-white/15 dark:bg-white/5 dark:hover:bg-white/10'
                    }`}
                  >
                    {p.id === 'free' ? (signedIn ? 'Open dashboard' : 'Get started free') : `Choose ${p.name}`}
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
        <p className={`mt-10 text-center text-[14px] ${muted}`}>
          Recovery help carries a success fee, shown and agreed before you start. Paid plans renew automatically until you cancel.
        </p>
      </div>
    </section>
  );
}

// Situations that leave money forgotten. Each maps to something Codas checks: dormant accounts,
// IEPF and unclaimed searches, the asset dashboard, nominee check, land records, family vault.
const CHECKS = [
  'I left a salary account behind when I changed jobs',
  'I bought shares or mutual funds years ago',
  'I have deposits at more than one bank',
  'I’m not sure every policy has a nominee',
  'My family owns land I haven’t seen the records for',
  'My family wouldn’t know where to find everything',
];

/** "Could this be you?": a self-check on the dark problem section. */
export function SelfCheck({ signedIn }: { signedIn: boolean }) {
  const [ticked, setTicked] = useState<boolean[]>(() => CHECKS.map(() => false));
  const n = ticked.filter(Boolean).length;
  return (
    <div className="rounded-[1.75rem] border border-white/10 bg-white/[0.04] p-6 backdrop-blur sm:p-7">
      <fieldset>
        <legend className="text-[18px] font-semibold">Could this be you?</legend>
        <p className="mt-1 text-[14px] text-[#9fb5aa]">Tick anything that sounds familiar.</p>
        <ul className="mt-5 space-y-2">
          {CHECKS.map((c, i) => (
            <li key={c}>
              <label className={`flex cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 text-[15px] transition has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[#34d399] ${
                ticked[i] ? 'border-[#34d399]/50 bg-[#34d399]/10 text-white' : 'border-white/10 text-[#d6e2dc] hover:border-white/25'
              }`}>
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={ticked[i]}
                  onChange={() => setTicked((t) => t.map((v, j) => (j === i ? !v : v)))}
                />
                <span aria-hidden="true" className={`grid size-5 shrink-0 place-items-center rounded-md border transition ${
                  ticked[i] ? 'border-[#34d399] bg-[#34d399] text-[#04140d]' : 'border-white/30'
                }`}>
                  {ticked[i] && <Check className="size-3.5" strokeWidth={3} />}
                </span>
                {c}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div aria-live="polite" className="mt-5 flex min-h-[3rem] flex-col gap-3 border-t border-white/10 pt-5 sm:flex-row sm:items-center sm:justify-between">
        {n === 0 ? (
          <p className="text-[14px] text-[#9fb5aa]">Each of these is a common way money gets forgotten.</p>
        ) : (
          <>
            <p className="text-[15px] font-semibold">
              {n === CHECKS.length ? 'All of them.' : `${n} of ${CHECKS.length}.`}{' '}
              <span className="font-normal text-[#c9d8d0]">Codas helps with {n === 1 ? 'that one' : 'every one of these'}.</span>
            </p>
            <Link to={signedIn ? '/dashboard' : '/login'} className="group inline-flex shrink-0 items-center gap-1.5 text-[15px] font-semibold text-[#6ee7b7] hover:text-white">
              {signedIn ? 'Open dashboard' : 'Start a free check'}{arrow}
            </Link>
          </>
        )}
      </div>
    </div>
  );
}

/** Phones only: a "Get started" bar shown between the hero and the final call to action. */
export function MobileCta({ signedIn }: { signedIn: boolean }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const hero = document.getElementById('top');
    const end = document.getElementById('cta-title');
    if (!hero || !end) return;
    let frame = 0;
    // Position checks, not an IntersectionObserver: a jump past an element never intersects it
    const update = () => {
      frame = 0;
      setShow(hero.getBoundingClientRect().bottom < 0 && end.getBoundingClientRect().top > window.innerHeight);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);
  return (
    <div
      aria-hidden={!show}
      className={`fixed inset-x-0 bottom-0 z-40 border-t border-black/5 bg-white/90 p-3 backdrop-blur-lg transition-transform duration-300 md:hidden dark:border-white/10 dark:bg-[#0a0f0d]/90 ${show ? 'translate-y-0' : 'pointer-events-none translate-y-full'}`}
    >
      <Link to={signedIn ? '/dashboard' : '/login'} tabIndex={show ? 0 : -1} className={`${primaryBtn} w-full`}>
        {signedIn ? 'Open dashboard' : 'Get started free'}{arrow}
      </Link>
    </div>
  );
}
