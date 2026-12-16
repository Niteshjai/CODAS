import { Link } from 'react-router-dom';
import {
  ArrowRight,
  BadgeCheck,
  BellRing,
  Fingerprint,
  KeyRound,
  Landmark,
  LayoutDashboard,
  LifeBuoy,
  Lock,
  MapPinned,
  ScrollText,
  SearchCheck,
  ShieldCheck,
  ShieldPlus,
  TrendingUp,
  TriangleAlert,
  UserCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { FAQS } from './faqs';

/*
 * Public landing page at `/`. It is prerendered to static HTML at build time (see
 * `prerender.tsx` and the `prerender-landing` plugin in vite.config.ts), so it must render in
 * Node: no browser globals outside effects, and no store or API imports (App passes `signedIn`).
 */

const FEATURES: { icon: LucideIcon; title: string; text: string }[] = [
  { icon: LayoutDashboard, title: 'One dashboard', text: 'Bank accounts, deposits, mutual funds, shares and insurance policies in a single view.' },
  { icon: MapPinned, title: 'Land records', text: 'Find land and property records held in your name.' },
  { icon: SearchCheck, title: 'Unclaimed money', text: 'Search IEPF and dormant accounts for money that is waiting to be claimed.' },
  { icon: UserCheck, title: 'Nominee check', text: 'See which accounts have no nominee, then update them step by step.' },
  { icon: TrendingUp, title: 'Net worth tracking', text: 'Watch your net worth month by month as your accounts change.' },
  { icon: BellRing, title: 'Alerts', text: 'Get told when something needs your attention.' },
  { icon: ScrollText, title: 'Will builder', text: 'Write a will that lists what you own, and sign it online.' },
  { icon: Users, title: 'Family vault', text: 'Share what matters with the family members you choose.' },
  { icon: Landmark, title: 'Loan eligibility', text: 'See what you could borrow against what you already own.' },
  { icon: ShieldPlus, title: 'Insurance gap finder', text: 'Find out where your cover falls short.' },
  { icon: LifeBuoy, title: 'Recovery help', text: 'Guided help to claim money back from banks, insurers and IEPF.' },
];

const STEPS: { icon: LucideIcon; title: string; text: string }[] = [
  { icon: Fingerprint, title: 'Verify with Aadhaar', text: 'Confirm it’s you with a one-time password sent to your Aadhaar-linked mobile.' },
  { icon: KeyRound, title: 'Give consent', text: 'Choose which accounts to share through the RBI Account Aggregator framework, and for how long.' },
  { icon: LayoutDashboard, title: 'See everything', text: 'Your assets appear in one dashboard, with anything that needs attention flagged.' },
];

const SECURITY: { title: string; text: string }[] = [
  { title: 'Aadhaar never stored', text: 'We keep only a one-way hash to recognise you. The number itself can’t be read back.' },
  { title: 'Encrypted personal data', text: 'Your personal details are encrypted with AES-256 before they are saved.' },
  { title: 'Your consent, your control', text: 'Data comes only through Account Aggregator consent, which you can revoke at any time.' },
  { title: 'Built for India’s privacy law', text: 'Designed around the Digital Personal Data Protection Act, 2023.' },
  { title: 'Two-factor sign-in', text: 'Protect your account with an authenticator app, email codes or backup codes.' },
  { title: 'Every action logged', text: 'Sensitive actions are written to an audit log that cannot be edited.' },
];

const NAV = [
  { href: '#features', label: 'Features' },
  { href: '#how-it-works', label: 'How it works' },
  { href: '#security', label: 'Security' },
  { href: '#faq', label: 'FAQ' },
];

const container = 'mx-auto w-full max-w-[72rem] px-5 sm:px-8';
const primaryBtn =
  'inline-flex items-center justify-center gap-2 rounded-full bg-[#059669] px-6 py-3 text-[15px] font-semibold text-white shadow-sm transition hover:bg-[#047857] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#059669]';
const ghostBtn =
  'inline-flex items-center justify-center gap-2 rounded-full border border-black/10 px-6 py-3 text-[15px] font-semibold text-[#0f1a14] transition hover:bg-black/5 dark:border-white/15 dark:text-white dark:hover:bg-white/10';

function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <img src="/logo-96.png" alt="" width={36} height={36} className="size-9 rounded-full bg-[#0f1a0c] object-cover" />
      <span className="font-headline-md text-[19px] font-bold tracking-tight">Codas</span>
    </span>
  );
}

function SectionHeading({ eyebrow, title, text, id }: { eyebrow: string; title: string; text?: string; id: string }) {
  return (
    <div className="mx-auto max-w-[44rem] text-center">
      <p className="text-[13px] font-semibold uppercase tracking-[0.14em] text-[#059669] dark:text-[#34d399]">{eyebrow}</p>
      <h2 id={id} className="font-headline-md mt-3 text-[28px] font-bold leading-tight tracking-tight sm:text-[36px]">{title}</h2>
      {text && <p className="mt-4 text-[17px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">{text}</p>}
    </div>
  );
}

function DashboardPreview() {
  const parts = [
    { label: 'Bank & deposits', pct: 34, color: '#059669' },
    { label: 'Mutual funds', pct: 24, color: '#34d399' },
    { label: 'Land', pct: 20, color: '#0e7490' },
    { label: 'Shares', pct: 13, color: '#65a30d' },
    { label: 'Insurance', pct: 9, color: '#a7f3d0' },
  ];
  return (
    <figure
      aria-label="Example of the Codas dashboard with sample figures"
      className="relative w-full max-w-[30rem] rounded-3xl border border-black/5 bg-white p-6 shadow-[0_24px_60px_-20px_rgba(6,78,59,0.35)] dark:border-white/10 dark:bg-[#121a16]"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[13px] font-medium text-[#5b6b63] dark:text-[#9fb0a7]">Total net worth</p>
          <p className="font-headline-md mt-1 text-[30px] font-bold tracking-tight">₹48,62,300</p>
          <p className="mt-1 text-[13px] font-medium text-[#059669] dark:text-[#34d399]">↑ 3.1% this month</p>
        </div>
        <span className="rounded-full bg-black/5 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-[#5b6b63] dark:bg-white/10 dark:text-[#9fb0a7]">Sample data</span>
      </div>

      <div className="mt-6 flex h-3 overflow-hidden rounded-full" aria-hidden="true">
        {parts.map((p) => <span key={p.label} style={{ width: `${p.pct}%`, background: p.color }} />)}
      </div>
      <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-[13px]">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-full" style={{ background: p.color }} aria-hidden="true" />
            <span className="text-[#3d4b44] dark:text-[#c3cec8]">{p.label}</span>
            <span className="ml-auto font-semibold tabular-nums">{p.pct}%</span>
          </li>
        ))}
      </ul>

      <div className="mt-6 space-y-2.5">
        <div className="flex items-center gap-3 rounded-2xl bg-[#ecfdf5] p-3.5 dark:bg-[#064e3b]/40">
          <SearchCheck className="size-5 shrink-0 text-[#047857] dark:text-[#6ee7b7]" aria-hidden="true" />
          <p className="text-[14px] font-medium text-[#064e3b] dark:text-[#d1fae5]">₹1,84,500 in unclaimed money found</p>
        </div>
        <div className="flex items-center gap-3 rounded-2xl bg-[#fffbeb] p-3.5 dark:bg-[#78350f]/30">
          <TriangleAlert className="size-5 shrink-0 text-[#b45309] dark:text-[#fcd34d]" aria-hidden="true" />
          <p className="text-[14px] font-medium text-[#78350f] dark:text-[#fde68a]">2 accounts have no nominee</p>
        </div>
      </div>
    </figure>
  );
}

/** `signedIn` swaps "Sign in" for "Open dashboard"; the prerendered page is always signed out. */
export default function Landing({ signedIn = false }: { signedIn?: boolean }) {
  const startHref = signedIn ? '/dashboard' : '/login';

  return (
    <div className="min-h-screen bg-[#f6f8f7] font-body-md text-[#0f1a14] antialiased dark:bg-[#0a0f0d] dark:text-[#eef3f0]">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-white focus:px-4 focus:py-2 focus:text-black">
        Skip to content
      </a>

      <header className="sticky top-0 z-40 border-b border-black/5 bg-[#f6f8f7]/85 backdrop-blur-md dark:border-white/10 dark:bg-[#0a0f0d]/85">
        <nav aria-label="Main" className={`${container} flex h-16 items-center justify-between gap-4`}>
          <a href="#top" aria-label="Codas home"><Logo /></a>
          <ul className="hidden items-center gap-7 text-[15px] font-medium text-[#3d4b44] md:flex dark:text-[#c3cec8]">
            {NAV.map((n) => (
              <li key={n.href}><a href={n.href} className="transition hover:text-[#059669] dark:hover:text-[#34d399]">{n.label}</a></li>
            ))}
          </ul>
          <Link to={startHref} className="rounded-full bg-[#0f1a14] px-5 py-2.5 text-[14px] font-semibold text-white transition hover:bg-[#1f2d26] dark:bg-white dark:text-[#0a0f0d] dark:hover:bg-[#dfe7e3]">
            {signedIn ? 'Open dashboard' : 'Sign in'}
          </Link>
        </nav>
      </header>

      <main id="main">
        {/* Hero */}
        <section id="top" aria-labelledby="hero-title" className="relative overflow-hidden">
          <div aria-hidden="true" className="pointer-events-none absolute -top-40 right-[-10%] h-[34rem] w-[34rem] rounded-full bg-[#34d399]/20 blur-3xl dark:bg-[#059669]/20" />
          <div className={`${container} relative grid items-center gap-14 py-16 sm:py-24 lg:grid-cols-[1.1fr_1fr]`}>
            <div>
              <p className="inline-flex items-center gap-2 rounded-full border border-[#059669]/25 bg-white/70 px-3.5 py-1.5 text-[13px] font-medium text-[#065f46] dark:border-[#34d399]/30 dark:bg-white/5 dark:text-[#a7f3d0]">
                <BadgeCheck className="size-4" aria-hidden="true" />
                Aadhaar-verified · RBI Account Aggregator consent
              </p>
              <h1 id="hero-title" className="font-headline-xl mt-6 text-[40px] font-bold leading-[1.08] tracking-tight sm:text-[56px]">
                Every asset in your name.{' '}
                <span className="text-[#059669] dark:text-[#34d399]">One place.</span>
              </h1>
              <p className="mt-6 max-w-[34rem] text-[18px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">
                Codas finds your bank accounts, mutual funds, shares, insurance, land records and forgotten money,
                then helps you secure them for your family.
              </p>
              <div className="mt-8 flex flex-col gap-3 sm:flex-row">
                <Link to={startHref} className={primaryBtn}>
                  {signedIn ? 'Open dashboard' : 'Get started free'}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
                <a href="#how-it-works" className={ghostBtn}>See how it works</a>
              </div>
            </div>
            <div className="flex justify-center lg:justify-end">
              <DashboardPreview />
            </div>
          </div>
        </section>

        {/* Problem */}
        <section aria-labelledby="problem-title" className="bg-[#0b1f17] text-white">
          <div className={`${container} grid gap-6 py-16 sm:py-20 md:grid-cols-[1fr_1.4fr] md:gap-14`}>
            <h2 id="problem-title" className="font-headline-md text-[28px] font-bold leading-tight tracking-tight sm:text-[34px]">
              Money gets forgotten. Families pay for it.
            </h2>
            <div className="space-y-4 text-[17px] leading-relaxed text-[#c9d8d0]">
              <p>
                A savings account from a first job. A policy a parent bought years ago. Shares nobody remembers.
                A plot registered in the family name.
              </p>
              <p>
                When nobody knows these exist, or the nominee is missing, the money ends up unclaimed with banks,
                insurers and the Investor Education and Protection Fund. Codas makes sure that doesn’t happen to yours.
              </p>
            </div>
          </div>
        </section>

        {/* How it works */}
        <section id="how-it-works" aria-labelledby="how-title" className="scroll-mt-16 py-20 sm:py-28">
          <div className={container}>
            <SectionHeading id="how-title" eyebrow="How it works" title="Three steps, about five minutes" />
            <ol className="mt-14 grid gap-6 md:grid-cols-3">
              {STEPS.map((s, i) => (
                <li key={s.title} className="rounded-3xl border border-black/5 bg-white p-7 dark:border-white/10 dark:bg-[#121a16]">
                  <div className="flex items-center justify-between">
                    <span className="grid size-12 place-items-center rounded-2xl bg-[#ecfdf5] text-[#047857] dark:bg-[#064e3b]/50 dark:text-[#6ee7b7]">
                      <s.icon className="size-6" aria-hidden="true" />
                    </span>
                    <span className="font-headline-md text-[40px] font-bold text-black/[0.07] dark:text-white/10" aria-hidden="true">{i + 1}</span>
                  </div>
                  <h3 className="mt-6 text-[19px] font-semibold">{s.title}</h3>
                  <p className="mt-2 text-[15px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">{s.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* Features */}
        <section id="features" aria-labelledby="features-title" className="scroll-mt-16 border-y border-black/5 bg-white py-20 sm:py-28 dark:border-white/10 dark:bg-[#0e1512]">
          <div className={container}>
            <SectionHeading
              id="features-title"
              eyebrow="Features"
              title="Find it, protect it, pass it on"
              text="Everything you need to know what you own and to make sure your family can find it."
            />
            <ul className="mt-14 grid gap-px overflow-hidden rounded-3xl border border-black/5 bg-black/5 sm:grid-cols-2 lg:grid-cols-3 dark:border-white/10 dark:bg-white/10">
              {FEATURES.map((f) => (
                <li key={f.title} className="bg-white p-7 dark:bg-[#0e1512]">
                  <f.icon className="size-6 text-[#059669] dark:text-[#34d399]" aria-hidden="true" />
                  <h3 className="mt-4 text-[17px] font-semibold">{f.title}</h3>
                  <p className="mt-1.5 text-[15px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">{f.text}</p>
                </li>
              ))}
              <li className="flex flex-col justify-center bg-[#ecfdf5] p-7 dark:bg-[#064e3b]/40">
                <p className="text-[17px] font-semibold text-[#064e3b] dark:text-[#d1fae5]">Start with the free plan</p>
                <Link to={startHref} className="mt-3 inline-flex items-center gap-1.5 text-[15px] font-semibold text-[#047857] hover:underline dark:text-[#6ee7b7]">
                  {signedIn ? 'Open dashboard' : 'Create your account'} <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </li>
            </ul>
          </div>
        </section>

        {/* Security */}
        <section id="security" aria-labelledby="security-title" className="scroll-mt-16 py-20 sm:py-28">
          <div className={`${container} grid gap-12 lg:grid-cols-[1fr_1.5fr] lg:gap-16`}>
            <div>
              <span className="grid size-14 place-items-center rounded-2xl bg-[#0b1f17] text-[#34d399]">
                <ShieldCheck className="size-7" aria-hidden="true" />
              </span>
              <h2 id="security-title" className="font-headline-md mt-6 text-[28px] font-bold leading-tight tracking-tight sm:text-[36px]">
                Your data stays yours
              </h2>
              <p className="mt-4 text-[17px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">
                Codas never asks for your bank passwords. Your financial data reaches us only with your consent,
                through the RBI-regulated Account Aggregator network.
              </p>
            </div>
            <ul className="grid gap-x-8 gap-y-7 sm:grid-cols-2">
              {SECURITY.map((s) => (
                <li key={s.title} className="flex gap-3.5">
                  <Lock className="mt-0.5 size-5 shrink-0 text-[#059669] dark:text-[#34d399]" aria-hidden="true" />
                  <div>
                    <h3 className="text-[16px] font-semibold">{s.title}</h3>
                    <p className="mt-1 text-[15px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">{s.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Families */}
        <section aria-labelledby="family-title" className="pb-20 sm:pb-28">
          <div className={container}>
            <div className="grid items-center gap-8 rounded-[2rem] bg-gradient-to-br from-[#ecfdf5] to-[#d1fae5] p-8 sm:p-12 md:grid-cols-[1.4fr_1fr] dark:from-[#064e3b]/50 dark:to-[#0b1f17]">
              <div>
                <h2 id="family-title" className="font-headline-md text-[26px] font-bold leading-tight tracking-tight sm:text-[32px]">
                  So your family is never left searching
                </h2>
                <p className="mt-4 text-[17px] leading-relaxed text-[#30443a] dark:text-[#c3d6cc]">
                  Add family members, check that every account has the right nominee, and keep a clear record of
                  what you own. If something happens to you, the people you trust will know where to look.
                </p>
              </div>
              <ul className="space-y-3 text-[15px] font-medium">
                {['Invite family members', 'Fix missing nominees', 'Write and sign a will'].map((t) => (
                  <li key={t} className="flex items-center gap-3 rounded-2xl bg-white/80 px-4 py-3.5 dark:bg-white/5">
                    <BadgeCheck className="size-5 shrink-0 text-[#059669] dark:text-[#34d399]" aria-hidden="true" />
                    {t}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* FAQ */}
        <section id="faq" aria-labelledby="faq-title" className="scroll-mt-16 border-t border-black/5 bg-white py-20 sm:py-28 dark:border-white/10 dark:bg-[#0e1512]">
          <div className="mx-auto w-full max-w-[48rem] px-5 sm:px-8">
            <SectionHeading id="faq-title" eyebrow="FAQ" title="Questions people ask" />
            <div className="mt-12 divide-y divide-black/10 border-y border-black/10 dark:divide-white/10 dark:border-white/10">
              {FAQS.map((f) => (
                <details key={f.q} className="group py-5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[17px] font-semibold [&::-webkit-details-marker]:hidden">
                    {f.q}
                    <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-black/5 text-[18px] leading-none transition group-open:rotate-45 dark:bg-white/10">+</span>
                  </summary>
                  <p className="mt-3 pr-10 text-[15px] leading-relaxed text-[#4a5a52] dark:text-[#a8b5ae]">{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section aria-labelledby="cta-title" className="bg-[#0b1f17] text-white">
          <div className={`${container} flex flex-col items-center py-20 text-center sm:py-24`}>
            <h2 id="cta-title" className="font-headline-xl text-[32px] font-bold tracking-tight sm:text-[44px]">Find what’s yours.</h2>
            <p className="mt-4 max-w-[32rem] text-[17px] leading-relaxed text-[#c9d8d0]">
              Verify with Aadhaar, give consent, and see everything you own in one place.
            </p>
            <Link to={startHref} className={`${primaryBtn} mt-8 bg-[#10b981] text-[#04140d] hover:bg-[#34d399]`}>
              {signedIn ? 'Open dashboard' : 'Get started free'}
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-white/10 bg-[#07140f] text-[#9fb5aa]">
        <div className={`${container} flex flex-col items-center justify-between gap-4 py-8 text-[14px] sm:flex-row`}>
          <span className="text-white"><Logo /></span>
          <p>© {new Date().getFullYear()} Codas · Made in India</p>
          <Link to={startHref} className="font-medium text-white hover:underline">{signedIn ? 'Open dashboard' : 'Sign in'}</Link>
        </div>
      </footer>
    </div>
  );
}
