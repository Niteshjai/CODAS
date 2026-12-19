import { Link } from 'react-router-dom';
import {
  BellRing,
  HandHeart,
  CheckCircle2,
  FileLock2,
  Fingerprint,
  HeartHandshake,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LifeBuoy,
  Lock,
  MapPinned,
  PiggyBank,
  ScrollText,
  SearchCheck,
  ShieldCheck,
  ShieldPlus,
  Smartphone,
  TrendingUp,
  TriangleAlert,
  UserCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { FAQS } from './faqs';
import { HowItWorks } from './demo';
import { BackToTop, NomineeCard } from './more';
import { AssetStrip, MobileCta, Pricing, SelfCheck } from './sections';
import { LEGAL } from '../legal/legal';
import { Eyebrow, SiteFooter, SiteHeader, SkipLink, accent, arrow, container, ghostBtn, muted, pageShell, primaryBtn, waitlistHref } from './site';

/*
 * Public landing page at `/`. It is prerendered to static HTML at build time (see
 * `prerender.tsx` and the `prerender-landing` plugin in vite.config.ts), so it must render in
 * Node: no browser globals outside effects and handlers, no store or API imports (App passes
 * `signedIn`), and no CSS imports (the prerender can't load them: App imports landing.css).
 */

type Item = { icon: LucideIcon; title: string; text: string };

const PILLARS: { tag: string; title: string; text: string; items: Item[] }[] = [
  {
    tag: 'Find it',
    title: 'Everything you own, found',
    text: 'Accounts, policies and property spread across dozens of institutions, brought together.',
    items: [
      { icon: LayoutDashboard, title: 'One dashboard', text: 'Bank accounts, deposits, mutual funds, shares and insurance in a single view.' },
      { icon: MapPinned, title: 'Land records', text: 'Land and property records held in your name.' },
      { icon: SearchCheck, title: 'Unclaimed money', text: 'Find old dividends, forgotten accounts and other money waiting to be claimed.' },
      { icon: LifeBuoy, title: 'Recovery help', text: 'Step-by-step help to claim money back from banks, insurers and government funds.' },
    ],
  },
  {
    tag: 'Manage it',
    title: 'Always up to date',
    text: 'Know where you stand, and hear about it when something needs you.',
    items: [
      { icon: TrendingUp, title: 'Net worth tracking', text: 'Your net worth month by month as your accounts change.' },
      { icon: BellRing, title: 'Alerts', text: 'A heads-up when something needs your attention.' },
      { icon: ShieldPlus, title: 'Insurance gap finder', text: 'Find out where your cover falls short.' },
      { icon: Landmark, title: 'Loan eligibility', text: 'What you could borrow against what you already own.' },
    ],
  },
  {
    tag: 'Pass it on',
    title: 'Ready for your family',
    text: 'Make sure the people you trust can find and claim what’s theirs.',
    items: [
      { icon: UserCheck, title: 'Nominee check', text: 'Spot accounts with no nominee and update them step by step.' },
      { icon: ScrollText, title: 'Will builder', text: 'Write a will that lists what you own, and sign it online.' },
      { icon: Users, title: 'Family vault', text: 'Share what matters with the family members you choose.' },
      { icon: HandHeart, title: 'Help after a loss', text: 'Search land records under a relative’s name, and file as a legal heir to see what they held.' },
    ],
  },
];

// Where the data comes from: Aadhaar, the Account Aggregator network, DigiLocker, state land
// record systems and the government fund that holds unclaimed dividends.
const SOURCES = ['Aadhaar', 'Account Aggregator', 'DigiLocker', 'State land records', 'Unclaimed dividend fund'];

const SECURITY: Item[] = [
  { icon: Fingerprint, title: 'Aadhaar never stored', text: 'It’s used only to confirm it’s you. The number itself is never saved.' },
  { icon: FileLock2, title: 'Your details, encrypted', text: 'Your personal details are encrypted before they are saved, so they stay private.' },
  { icon: KeyRound, title: 'Your consent, your control', text: 'Your financial data comes in only when you allow it, and you can stop sharing any time.' },
  { icon: ShieldCheck, title: 'Follows India’s privacy law', text: 'Built to meet India’s data protection rules.' },
  { icon: Smartphone, title: 'Extra sign-in protection', text: 'Add a second check when you sign in, such as a code sent to your email.' },
  { icon: Lock, title: 'Important actions recorded', text: 'Important changes to your account are recorded, and the record can’t be altered.' },
];

function DashboardPreview() {
  const parts = [
    { label: 'Bank & deposits', pct: 34, color: '#059669' },
    { label: 'Mutual funds', pct: 24, color: '#34d399' },
    { label: 'Land', pct: 20, color: '#0e7490' },
    { label: 'Shares', pct: 13, color: '#65a30d' },
    { label: 'Insurance', pct: 9, color: '#a7f3d0' },
  ];
  const rows = [
    { icon: PiggyBank, name: 'Savings ••4821', value: '₹6,40,200', flag: false },
    { icon: HeartHandshake, name: 'Term insurance', value: 'No nominee', flag: true },
    { icon: MapPinned, name: 'Farm land', value: '₹18,50,000', flag: false },
  ];
  return (
    <div className="relative w-full max-w-[31rem]">
      <div aria-hidden="true" className="absolute -inset-6 rounded-[2.5rem] bg-gradient-to-br from-[#34d399]/30 via-transparent to-[#0e7490]/20 blur-2xl" />
      <figure
        aria-label="Example of the Codas dashboard with sample figures"
        className="relative rounded-[1.75rem] border border-black/5 bg-white/95 p-6 shadow-[0_30px_80px_-24px_rgba(6,78,59,0.45)] backdrop-blur dark:border-white/10 dark:bg-[#121a16]/95"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-[13px] font-medium text-[#5b6b63] dark:text-[#9fb0a7]">Total net worth</p>
            <p className="font-headline-md mt-1 text-[32px] font-bold tracking-tight">₹48,62,300</p>
            <p className={`mt-0.5 text-[13px] font-semibold ${accent}`}>↑ 3.1% this month</p>
          </div>
          <span className="rounded-full bg-black/5 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-[#5b6b63] dark:bg-white/10 dark:text-[#9fb0a7]">Sample data</span>
        </div>

        <svg viewBox="0 0 300 64" className="mt-4 h-16 w-full" aria-hidden="true" preserveAspectRatio="none">
          <defs>
            <linearGradient id="landing-nw-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="#059669" stopOpacity="0.25" />
              <stop offset="1" stopColor="#059669" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d="M0 52 L30 48 L60 50 L90 40 L120 42 L150 33 L180 35 L210 24 L240 26 L270 14 L300 8 L300 64 L0 64 Z" fill="url(#landing-nw-fill)" />
          <path d="M0 52 L30 48 L60 50 L90 40 L120 42 L150 33 L180 35 L210 24 L240 26 L270 14 L300 8" fill="none" stroke="#059669" strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>

        <div className="mt-4 flex h-2.5 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
          {parts.map((p) => <span key={p.label} style={{ width: `${p.pct}%`, background: p.color }} />)}
        </div>
        <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px]">
          {parts.map((p) => (
            <li key={p.label} className="flex items-center gap-1.5 text-[#3d4b44] dark:text-[#c3cec8]">
              <span className="size-2 rounded-full" style={{ background: p.color }} aria-hidden="true" />
              {p.label} <span className="font-semibold tabular-nums text-[#0f1a14] dark:text-white">{p.pct}%</span>
            </li>
          ))}
        </ul>

        <ul className="mt-5 divide-y divide-black/5 rounded-2xl border border-black/5 dark:divide-white/10 dark:border-white/10">
          {rows.map((r) => (
            <li key={r.name} className="flex items-center gap-3 px-3.5 py-3">
              <span className={`grid size-9 shrink-0 place-items-center rounded-xl ${r.flag ? 'bg-[#fffbeb] text-[#b45309] dark:bg-[#78350f]/40 dark:text-[#fcd34d]' : 'bg-[#ecfdf5] text-[#047857] dark:bg-[#064e3b]/50 dark:text-[#6ee7b7]'}`}>
                <r.icon className="size-[18px]" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 text-[14px] font-medium leading-snug">{r.name}</span>
              {r.flag ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#fef3c7] px-2.5 py-1 text-[12px] font-semibold text-[#92400e] dark:bg-[#78350f]/50 dark:text-[#fde68a]">
                  <TriangleAlert className="size-3.5" aria-hidden="true" />{r.value}
                </span>
              ) : (
                <span className="shrink-0 text-[14px] font-semibold tabular-nums">{r.value}</span>
              )}
            </li>
          ))}
        </ul>
      </figure>

      <div className="landing-float absolute -bottom-9 -left-2 flex items-center gap-3 rounded-2xl border border-black/5 bg-white px-4 py-3 shadow-[0_16px_40px_-12px_rgba(6,78,59,0.4)] sm:-left-10 dark:border-white/10 dark:bg-[#18221d]" aria-hidden="true">
        <span className="grid size-9 place-items-center rounded-full bg-[#059669] text-white"><SearchCheck className="size-[18px]" /></span>
        <span>
          <span className="block text-[12px] text-[#5b6b63] dark:text-[#9fb0a7]">Unclaimed money found</span>
          <span className="block text-[15px] font-bold tabular-nums">₹1,84,500</span>
        </span>
      </div>
    </div>
  );
}

/** `signedIn` swaps "Sign in" for "Open dashboard"; the prerendered page is always signed out. */
export default function Landing({ signedIn = false }: { signedIn?: boolean }) {
  const startHref = signedIn ? '/dashboard' : waitlistHref('get-started');
  const startLabel = signedIn ? 'Open dashboard' : 'Get started free';

  return (
    <div className={pageShell}>
      <SkipLink />
      <SiteHeader signedIn={signedIn} onHome />

      <main id="main">
        {/* Hero */}
        <section id="top" aria-labelledby="hero-title" className="relative scroll-mt-16 overflow-hidden">
          <div aria-hidden="true" className="landing-grid pointer-events-none absolute inset-0" />
          {/* Soft glow: behind the preview card on wide screens, a faint wash above the text otherwise */}
          <div aria-hidden="true" className="pointer-events-none absolute -top-56 left-1/2 h-[28rem] w-[28rem] -translate-x-1/2 rounded-full bg-[#34d399]/15 blur-[100px] lg:hidden dark:bg-[#059669]/15" />
          <div aria-hidden="true" className="pointer-events-none absolute right-[4%] top-10 hidden h-[34rem] w-[34rem] rounded-full bg-[#34d399]/25 blur-[110px] lg:block dark:bg-[#059669]/20" />
          <div className={`${container} relative grid grid-cols-[minmax(0,1fr)] items-center gap-16 pb-24 pt-14 sm:pt-20 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:pb-28`}>
            <div>
              <p className="inline-flex items-center gap-2 rounded-full border border-[#059669]/20 bg-white/80 px-3.5 py-1.5 text-[13px] font-medium text-[#065f46] shadow-sm dark:border-[#34d399]/25 dark:bg-white/5 dark:text-[#a7f3d0]">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex size-full rounded-full bg-[#10b981] opacity-60 motion-safe:animate-ping" />
                  <span className="relative inline-flex size-2 rounded-full bg-[#10b981]" />
                </span>
                Asset discovery for India
              </p>
              <h1 id="hero-title" className="font-headline-xl mt-7 text-[40px] font-semibold leading-[1.1] tracking-[-0.02em] text-balance sm:text-[54px] lg:text-[52px] xl:text-[60px]">
                Every asset <br />in your name.{' '}
                <span className="mt-1 block bg-gradient-to-r from-[#059669] to-[#0e7490] bg-clip-text pb-1 text-transparent dark:from-[#34d399] dark:to-[#22d3ee]">One place.</span>
              </h1>
              <p className={`mt-6 max-w-[34rem] text-[18px] leading-relaxed ${muted}`}>
                Codas finds your bank accounts, mutual funds, shares, insurance, land records and forgotten money,
                then helps you secure them for your family.
              </p>
              <div className="mt-9 flex flex-col gap-3 sm:flex-row">
                <Link to={startHref} className={primaryBtn}>{startLabel}{arrow}</Link>
                <a href="#how-it-works" className={ghostBtn}>See how it works</a>
              </div>
              {/* One row everywhere: three columns with the icon above the label on phones */}
              <ul className={`mt-9 grid gap-2 text-[13px] font-medium text-[#3d4b44] sm:flex sm:gap-x-6 sm:text-[14px] dark:text-[#c3cec8] ${signedIn ? 'grid-cols-2' : 'grid-cols-3'}`}>
                {[...(signedIn ? [] : ['No card needed']), 'Aadhaar verified', 'Encrypted'].map((t) => (
                  <li key={t} className="flex flex-col items-center gap-1.5 text-center sm:flex-row sm:gap-2 sm:whitespace-nowrap sm:text-left">
                    <CheckCircle2 className={`size-[18px] shrink-0 ${accent}`} aria-hidden="true" />{t}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex justify-center lg:justify-end">
              <DashboardPreview />
            </div>
          </div>
        </section>

        <AssetStrip />

        {/* Problem */}
        <section aria-labelledby="problem-title" className="relative overflow-hidden bg-[#0b1f17] text-white">
          <div aria-hidden="true" className="landing-grid landing-grid-light pointer-events-none absolute inset-0 opacity-60" />
          <div className={`${container} landing-reveal relative grid gap-12 py-20 sm:py-24 lg:grid-cols-[1fr_1.15fr] lg:items-center lg:gap-16`}>
            <div>
              <Eyebrow light>The problem</Eyebrow>
              <h2 id="problem-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">
                Money gets forgotten. Families pay for it.
              </h2>
              <p className="mt-5 max-w-[32rem] text-[17px] leading-relaxed text-[#c9d8d0]">
                When nobody knows an account exists, or the nominee is missing, the money ends up unclaimed with banks,
                insurers and government funds. Codas makes sure that doesn’t happen to yours.
              </p>
            </div>
            <SelfCheck signedIn={signedIn} />
          </div>
        </section>

        <HowItWorks />

        {/* Features */}
        <section id="features" aria-labelledby="features-title" className="scroll-mt-16 border-y border-black/5 bg-white py-24 sm:py-32 dark:border-white/10 dark:bg-[#0e1512]">
          <div className={container}>
            <div className="landing-reveal mx-auto max-w-[44rem] text-center">
              <Eyebrow>Features</Eyebrow>
              <h2 id="features-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Find it, manage it, pass it on</h2>
              <p className={`mt-4 text-[17px] leading-relaxed ${muted}`}>Everything you need to know what you own, and to make sure your family can find it.</p>
            </div>
            <div className="mt-16 grid gap-6 lg:grid-cols-3">
              {PILLARS.map((p, i) => (
                <article
                  key={p.tag}
                  aria-labelledby={`pillar-${i}`}
                  className={`landing-reveal flex flex-col rounded-[1.75rem] border p-7 sm:p-8 ${
                    i === 2
                      ? 'border-transparent bg-[#0b1f17] text-white'
                      : 'border-black/5 bg-[#f6f8f7] dark:border-white/10 dark:bg-[#121a16]'
                  }`}
                >
                  <span className={`text-[13px] font-semibold uppercase tracking-[0.16em] ${i === 2 ? 'text-[#6ee7b7]' : accent}`}>{p.tag}</span>
                  <h3 id={`pillar-${i}`} className="font-headline-md mt-2 text-[22px] font-bold tracking-tight">{p.title}</h3>
                  <p className={`mt-2 text-[15px] leading-relaxed ${i === 2 ? 'text-[#c9d8d0]' : muted}`}>{p.text}</p>
                  <ul className="mt-7 space-y-5">
                    {p.items.map((f) => (
                      <li key={f.title} className="flex gap-3.5">
                        <span className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                          i === 2 ? 'bg-white/10 text-[#6ee7b7]' : 'bg-white text-[#047857] ring-1 ring-black/5 dark:bg-white/5 dark:text-[#6ee7b7] dark:ring-white/10'
                        }`}>
                          <f.icon className="size-5" aria-hidden="true" />
                        </span>
                        <span>
                          <span className="block text-[16px] font-semibold">{f.title}</span>
                          <span className={`mt-0.5 block text-[14.5px] leading-relaxed ${i === 2 ? 'text-[#9fb5aa]' : muted}`}>{f.text}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  {i === 2 && (
                    <Link to={startHref} className="group mt-auto inline-flex items-center gap-1.5 pt-8 text-[15px] font-semibold text-[#6ee7b7] hover:text-white">
                      {signedIn ? 'Open dashboard' : 'Start with the free plan'}{arrow}
                    </Link>
                  )}
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Security */}
        <section id="security" aria-labelledby="security-title" className="scroll-mt-16 py-24 sm:py-32">
          <div className={`${container} landing-reveal grid gap-14 lg:grid-cols-[1fr_1.6fr] lg:gap-16`}>
            <div className="lg:sticky lg:top-28 lg:self-start">
              <span className="grid size-14 place-items-center rounded-2xl bg-[#0b1f17] text-[#34d399] shadow-lg">
                <ShieldCheck className="size-7" aria-hidden="true" />
              </span>
              <h2 id="security-title" className="font-headline-md mt-6 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Your data stays yours</h2>
              <p className={`mt-4 text-[17px] leading-relaxed ${muted}`}>
                Codas never asks for your bank passwords. Your financial data reaches us only with your consent,
                through a system approved by the Reserve Bank of India.
              </p>
              <p className={`mt-8 text-[13px] font-semibold uppercase tracking-[0.14em] ${muted}`}>Reads only from official sources</p>
              <ul className="mt-3 flex flex-wrap gap-2 text-[13.5px] font-medium">
                {SOURCES.map((t) => (
                  <li key={t} className="rounded-full border border-black/10 bg-white px-3.5 py-1.5 dark:border-white/10 dark:bg-white/5">{t}</li>
                ))}
              </ul>
            </div>
            <ul className="grid gap-4 sm:grid-cols-2">
              {SECURITY.map((s) => (
                <li key={s.title} className="flex gap-4 rounded-2xl border border-black/5 bg-white p-5 transition hover:-translate-y-0.5 hover:shadow-[0_16px_40px_-20px_rgba(6,78,59,0.35)] sm:block sm:p-6 dark:border-white/10 dark:bg-[#121a16]">
                  <s.icon className={`mt-0.5 size-6 shrink-0 ${accent}`} aria-hidden="true" />
                  <div>
                    <h3 className="text-[16px] font-semibold sm:mt-4">{s.title}</h3>
                    <p className={`mt-1 text-[14.5px] leading-relaxed sm:mt-1.5 ${muted}`}>{s.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Families */}
        <section aria-labelledby="family-title" className="pb-24 sm:pb-32">
          <div className={container}>
            <div className="landing-reveal relative grid items-center gap-10 overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#ecfdf5] via-[#d1fae5] to-[#a7f3d0] p-8 sm:p-12 md:grid-cols-[1.3fr_1fr] dark:from-[#064e3b]/60 dark:via-[#0b1f17] dark:to-[#0b1f17]">
              <div aria-hidden="true" className="absolute -bottom-24 -right-24 size-72 rounded-full bg-white/40 blur-2xl dark:bg-[#34d399]/10" />
              <div className="relative">
                <Eyebrow>For families</Eyebrow>
                <h2 id="family-title" className="font-headline-md mt-3 text-[28px] font-bold leading-tight tracking-tight sm:text-[36px]">
                  So your family is never left searching
                </h2>
                <p className="mt-4 text-[17px] leading-relaxed text-[#30443a] dark:text-[#c3d6cc]">
                  Add family members, check that every account has the right nominee, and keep a clear record of what
                  you own. If something happens to you, the people you trust will know where to look.
                </p>
              </div>
              <div className="relative">
                <NomineeCard />
              </div>
            </div>
          </div>
        </section>

        <Pricing signedIn={signedIn} />

        {/* FAQ */}
        <section id="faq" aria-labelledby="faq-title" className="scroll-mt-16 py-24 sm:py-32">
          <div className={`${container} grid gap-12 lg:grid-cols-[1fr_1.7fr] lg:gap-16`}>
            <div className="lg:sticky lg:top-28 lg:self-start">
              <Eyebrow>FAQ</Eyebrow>
              <h2 id="faq-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Questions people ask</h2>
              <p className={`mt-4 text-[17px] leading-relaxed ${muted}`}>The short answers about safety, consent and cost.</p>
              <p className={`mt-6 text-[15px] ${muted}`}>
                Still have a question?{' '}
                <a href={`mailto:${LEGAL.email}`} className={`font-semibold underline decoration-[#059669]/40 underline-offset-4 hover:decoration-[#059669] ${accent}`}>{LEGAL.email}</a>
              </p>
            </div>
            <div className="space-y-3">
              {FAQS.map((f) => (
                <details key={f.q} name="landing-faq" className="group rounded-2xl border border-black/5 bg-white px-6 transition open:bg-white open:shadow-[0_12px_32px_-18px_rgba(6,78,59,0.35)] dark:border-white/10 dark:bg-[#121a16] dark:open:bg-[#16201b]">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-[16.5px] font-semibold [&::-webkit-details-marker]:hidden">
                    {f.q}
                    <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-black/5 text-[18px] leading-none transition group-open:rotate-45 group-open:bg-[#059669] group-open:text-white dark:bg-white/10">+</span>
                  </summary>
                  <p className={`pb-6 pr-10 text-[15px] leading-relaxed ${muted}`}>{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section aria-labelledby="cta-title" className="relative overflow-hidden bg-[#0b1f17] text-white">
          <div aria-hidden="true" className="landing-grid landing-grid-light pointer-events-none absolute inset-0" />
          <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-full h-[36rem] w-[60rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#10b981]/25 blur-3xl" />
          <div className={`${container} landing-reveal relative flex flex-col items-center py-24 text-center sm:py-28`}>
            <img src="/logo-96.png" alt="" width={56} height={56} className="size-14 rounded-full ring-1 ring-white/15" />
            <h2 id="cta-title" className="font-headline-xl mt-6 text-[36px] font-bold tracking-[-0.02em] sm:text-[52px]">Find what’s yours.</h2>
            <p className="mt-4 max-w-[32rem] text-[17px] leading-relaxed text-[#c9d8d0]">
              Verify with Aadhaar, give consent, and see everything you own in one place.
            </p>
            <Link to={startHref} className={`${primaryBtn} mt-9 bg-[#10b981] text-[#04140d] hover:bg-[#34d399]`}>{startLabel}{arrow}</Link>
          </div>
        </section>
      </main>

      <SiteFooter signedIn={signedIn} onHome />
      <MobileCta signedIn={signedIn} />
      <BackToTop />
    </div>
  );
}
