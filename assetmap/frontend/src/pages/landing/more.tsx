import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  BadgeCheck,
  BellRing,
  FileCheck2,
  FileText,
  Fingerprint,
  HandHeart,
  HeartHandshake,
  Landmark,
  LayoutDashboard,
  MapPinned,
  PiggyBank,
  Search,
  ShieldCheck,
  TrendingUp,
  TriangleAlert,
  User,
  UserCheck,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { Eyebrow, accent, container, muted } from './site';

/* Further landing page sections. Prerendered in Node like Landing.tsx: browser APIs only in effects. */

// ─── Who it's for ─────────────────────────────────────────────

const AUDIENCES: { id: string; icon: LucideIcon; label: string; title: string; text: string; points: { icon: LucideIcon; text: string }[] }[] = [
  {
    id: 'you',
    icon: User,
    label: 'For yourself',
    title: 'Know exactly what you own',
    text: 'Every account, policy and plot in one view, kept up to date, with a nudge when something needs you.',
    points: [
      { icon: LayoutDashboard, text: 'Bank accounts, deposits, funds, shares and insurance together' },
      { icon: BellRing, text: 'Alerts when a nominee is missing or an account goes quiet' },
      { icon: TrendingUp, text: 'Your net worth, month by month' },
    ],
  },
  {
    id: 'parents',
    icon: Users,
    label: 'For your parents',
    title: 'Help them get their affairs in order',
    text: 'Your parents verify with their own Aadhaar and choose what to share. You help them fix what’s missing.',
    points: [
      { icon: UserCheck, text: 'Find accounts and policies with no nominee, and update them step by step' },
      { icon: HeartHandshake, text: 'See what they choose to share in the family vault' },
      { icon: FileCheck2, text: 'Write a will that lists what they own, and sign it online' },
    ],
  },
  {
    id: 'loss',
    icon: HandHeart,
    label: 'After a loss',
    title: 'Find what a loved one left behind',
    text: 'When a family member has died, the hardest part is often knowing where to look. Codas gives you a place to start.',
    points: [
      { icon: MapPinned, text: 'Search land records under their name, including spelling variants' },
      { icon: FileText, text: 'Get the office-by-office steps to trace and claim land' },
      { icon: BadgeCheck, text: 'If they used Codas, file with the death and legal heir certificates to see their assets' },
    ],
  },
];

export function Audiences() {
  const [active, setActive] = useState(0);
  const a = AUDIENCES[active];
  const onKey = (e: KeyboardEvent) => {
    const delta = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!delta) return;
    e.preventDefault();
    const next = (active + delta + AUDIENCES.length) % AUDIENCES.length;
    setActive(next);
    document.getElementById(`aud-tab-${next}`)?.focus();
  };
  return (
    <section aria-labelledby="aud-title" className="py-24 sm:py-32">
      <div className={`${container} landing-reveal`}>
        <div className="mx-auto max-w-[44rem] text-center">
          <Eyebrow>Who it’s for</Eyebrow>
          <h2 id="aud-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">For every stage of family life</h2>
        </div>
        <div role="tablist" aria-label="Who it’s for" onKeyDown={onKey} className="mx-auto mt-10 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full border border-black/10 bg-white p-1 dark:border-white/10 dark:bg-white/5">
          {AUDIENCES.map((x, i) => (
            <button
              key={x.id}
              id={`aud-tab-${i}`}
              type="button"
              role="tab"
              aria-selected={i === active}
              aria-controls="aud-panel"
              tabIndex={i === active ? 0 : -1}
              onClick={() => setActive(i)}
              className={`flex shrink-0 items-center gap-2 rounded-full px-4 py-2.5 text-[14px] font-semibold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#059669] sm:px-5 ${
                i === active ? 'bg-[#059669] text-white shadow' : `${muted} hover:bg-black/5 dark:hover:bg-white/10`
              }`}
            >
              <x.icon className="size-4" aria-hidden="true" />{x.label}
            </button>
          ))}
        </div>
        <div
          id="aud-panel"
          role="tabpanel"
          aria-labelledby={`aud-tab-${active}`}
          key={a.id}
          className="landing-fade mt-10 grid items-center gap-8 overflow-hidden rounded-[2rem] border border-black/5 bg-white p-7 sm:p-10 md:grid-cols-[1fr_1.1fr] dark:border-white/10 dark:bg-[#121a16]"
        >
          <div>
            <span className="grid size-14 place-items-center rounded-2xl bg-[#ecfdf5] text-[#047857] dark:bg-[#064e3b]/50 dark:text-[#6ee7b7]">
              <a.icon className="size-7" aria-hidden="true" />
            </span>
            <h3 className="font-headline-md mt-5 text-[26px] font-bold tracking-tight">{a.title}</h3>
            <p className={`mt-3 text-[16px] leading-relaxed ${muted}`}>{a.text}</p>
          </div>
          <ul className="space-y-3">
            {a.points.map((p) => (
              <li key={p.text} className="flex items-center gap-4 rounded-2xl bg-[#f6f8f7] px-4 py-4 dark:bg-white/5">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white text-[#047857] ring-1 ring-black/5 dark:bg-white/5 dark:text-[#6ee7b7] dark:ring-white/10">
                  <p.icon className="size-5" aria-hidden="true" />
                </span>
                <span className="text-[15.5px] font-medium leading-snug">{p.text}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

// ─── Built on India's public systems ─────────────────────────

const RAILS: { icon: LucideIcon; name: string; by: string; text: string }[] = [
  { icon: Fingerprint, name: 'Aadhaar OKYC', by: 'UIDAI', text: 'Confirms it’s you with a one-time password. Codas keeps only a one-way hash of the number.' },
  { icon: Wallet, name: 'Account Aggregator', by: 'RBI-regulated', text: 'Brings in bank, deposit, fund, share, NPS and insurance data, only with your consent.' },
  { icon: FileText, name: 'DigiLocker', by: 'Government of India', text: 'Pulls official documents into your vault, so they sit next to what they describe.' },
  { icon: MapPinned, name: 'State land records', by: 'Revenue departments', text: 'Checks land and property records held in your name, state by state.' },
  { icon: Landmark, name: 'IEPF', by: 'Ministry of Corporate Affairs', text: 'Looks for unpaid dividends and shares moved to the Investor Education and Protection Fund.' },
];

export function BuiltOn() {
  return (
    <section aria-labelledby="rails-title" className="relative overflow-hidden bg-[#0b1f17] py-24 text-white sm:py-28">
      <div aria-hidden="true" className="landing-grid landing-grid-light pointer-events-none absolute inset-0 opacity-60" />
      <div aria-hidden="true" className="pointer-events-none absolute -left-40 top-1/3 size-[30rem] rounded-full bg-[#10b981]/15 blur-3xl" />
      <div className={`${container} landing-reveal relative`}>
        <div className="max-w-[40rem]">
          <Eyebrow light>Built on trusted rails</Eyebrow>
          <h2 id="rails-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Connected to the systems India already runs on</h2>
          <p className="mt-4 text-[17px] leading-relaxed text-[#c9d8d0]">No screen scraping and no bank passwords. Codas reads from official sources, with your consent.</p>
        </div>
        <ul className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-6">
          {RAILS.map((r, i) => (
            <li
              key={r.name}
              className={`group rounded-2xl border border-white/10 bg-white/[0.04] p-6 backdrop-blur transition hover:border-[#34d399]/40 hover:bg-white/[0.07] ${
                i < 2 ? 'lg:col-span-3' : 'lg:col-span-2'
              }`}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="grid size-11 place-items-center rounded-xl bg-[#34d399]/15 text-[#6ee7b7] transition group-hover:bg-[#34d399] group-hover:text-[#04140d]">
                  <r.icon className="size-5" aria-hidden="true" />
                </span>
                <span className="rounded-full border border-white/10 px-2.5 py-1 text-[11.5px] font-medium text-[#9fb5aa]">{r.by}</span>
              </div>
              <h3 className="mt-5 text-[18px] font-semibold">{r.name}</h3>
              <p className="mt-1.5 text-[14.5px] leading-relaxed text-[#b4c7bd]">{r.text}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ─── Nominee check visual (families section) ─────────────────

const NOMINEES: { icon: LucideIcon; name: string; status: 'ok' | 'missing' | 'progress' }[] = [
  { icon: PiggyBank, name: 'Savings account', status: 'ok' },
  { icon: Wallet, name: 'Fixed deposit', status: 'ok' },
  { icon: TrendingUp, name: 'Mutual funds', status: 'progress' },
  { icon: ShieldCheck, name: 'Term insurance', status: 'missing' },
  { icon: Landmark, name: 'NPS', status: 'ok' },
];

export function NomineeCard() {
  const ok = NOMINEES.filter((n) => n.status === 'ok').length;
  const pct = Math.round((ok / NOMINEES.length) * 100);
  const badge = {
    ok: 'bg-[#d1fae5] text-[#065f46] dark:bg-[#064e3b]/60 dark:text-[#a7f3d0]',
    progress: 'bg-[#e0f2fe] text-[#075985] dark:bg-[#0c4a6e]/60 dark:text-[#bae6fd]',
    missing: 'bg-[#fef3c7] text-[#92400e] dark:bg-[#78350f]/50 dark:text-[#fde68a]',
  };
  const label = { ok: 'Nominee set', progress: 'Update sent', missing: 'No nominee' };
  return (
    <figure aria-label="Example nominee check with sample accounts" className="relative rounded-[1.5rem] bg-white/90 p-5 shadow-[0_24px_60px_-30px_rgba(6,78,59,0.5)] backdrop-blur sm:p-6 dark:bg-[#121a16]/90">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[15px] font-semibold">Nominee check</p>
        <span className={`text-[13px] font-semibold ${accent}`}>{ok} of {NOMINEES.length} covered</span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-black/5 dark:bg-white/10" aria-hidden="true">
        <div className="h-full rounded-full bg-gradient-to-r from-[#059669] to-[#34d399]" style={{ width: `${pct}%` }} />
      </div>
      <ul className="mt-4 space-y-2">
        {NOMINEES.map((n) => (
          <li key={n.name} className="flex items-center gap-3 rounded-xl border border-black/5 px-3 py-2.5 dark:border-white/10">
            <n.icon className="size-[18px] shrink-0 text-[#5b6b63] dark:text-[#9fb0a7]" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-[14px] font-medium">{n.name}</span>
            <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-semibold ${badge[n.status]}`}>
              {n.status === 'missing' && <TriangleAlert className="size-3" aria-hidden="true" />}
              {label[n.status]}
            </span>
          </li>
        ))}
      </ul>
      <figcaption className={`mt-3 text-[12px] ${muted}`}>Sample data</figcaption>
    </figure>
  );
}

// ─── Jargon buster ───────────────────────────────────────────

// Plain definitions of the terms the page and the app use (RBI, Companies Act, IRDAI rules).
const TERMS: { term: string; text: string }[] = [
  { term: 'Account Aggregator', text: 'An RBI-licensed company that passes your financial data from banks and other institutions to an app, only with your consent. It can’t read the data it carries.' },
  { term: 'Nominee', text: 'The person an account, policy or investment pays out to if the holder dies. Without one, the family usually needs more paperwork to claim.' },
  { term: 'Inoperative account', text: 'A savings or current account with no transactions you started for over two years. The money is still yours, but the bank restricts the account until you reactivate it.' },
  { term: 'Unclaimed deposit', text: 'A deposit nobody has operated for ten years or more. Banks move it to the RBI’s Depositor Education and Awareness Fund, and you can still claim it back through the bank.' },
  { term: 'IEPF', text: 'The Investor Education and Protection Fund. Dividends unpaid for seven years in a row, and the shares behind them, move here. You can claim them back with form IEPF-5.' },
  { term: 'Unclaimed insurance', text: 'Policy money nobody has claimed. After ten years insurers move it to the Senior Citizens’ Welfare Fund, so it is worth checking sooner.' },
  { term: 'Khasra or survey number', text: 'The number that identifies a plot of land in revenue records. It is the key to finding the ownership history of land.' },
  { term: 'Mutation', text: 'Updating land revenue records to show a new owner, for example after a sale or an inheritance. Without it, records still show the old owner.' },
  { term: 'Legal heir certificate', text: 'A document from the local revenue office that names the legal heirs of someone who has died. Banks and insurers often ask for it.' },
];

export function Glossary() {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? TERMS.filter((t) => `${t.term} ${t.text}`.toLowerCase().includes(s)) : TERMS;
  }, [q]);
  return (
    <section id="glossary" aria-labelledby="glossary-title" className="scroll-mt-16 border-y border-black/5 bg-white py-24 sm:py-32 dark:border-white/10 dark:bg-[#0e1512]">
      <div className={`${container} landing-reveal`}>
        <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
          <div className="max-w-[36rem]">
            <Eyebrow>Jargon buster</Eyebrow>
            <h2 id="glossary-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">The words, in plain English</h2>
            <p className={`mt-4 text-[17px] leading-relaxed ${muted}`}>The terms banks, insurers and land offices use, and what they mean for your money.</p>
          </div>
          <label className="relative block w-full md:w-[20rem]">
            <span className="sr-only">Search the terms</span>
            <Search className="pointer-events-none absolute left-4 top-1/2 size-[18px] -translate-y-1/2 text-[#5b6b63] dark:text-[#9fb0a7]" aria-hidden="true" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search, e.g. nominee"
              className="w-full rounded-full border border-black/10 bg-[#f6f8f7] py-3 pl-11 pr-4 text-[15px] outline-none transition placeholder:text-[#7b8a83] focus:border-[#059669] focus:ring-4 focus:ring-[#059669]/15 dark:border-white/15 dark:bg-white/5 dark:placeholder:text-[#7f8e87]"
            />
          </label>
        </div>
        <dl className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((t, i) => (
            <div
              key={t.term}
              // Collapsed: 4 terms on phones, 6 elsewhere. Hidden with CSS, so every term stays in the page's HTML.
              className={`${all || q.trim() ? '' : i >= 6 ? 'hidden' : i >= 4 ? 'hidden sm:block' : ''} rounded-2xl border border-black/5 bg-[#f6f8f7] p-6 transition hover:border-[#059669]/30 dark:border-white/10 dark:bg-[#121a16] dark:hover:border-[#34d399]/30`}
            >
              <dt className="flex items-center gap-2.5 text-[17px] font-semibold">
                <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-lg bg-[#ecfdf5] text-[14px] font-bold text-[#047857] dark:bg-[#064e3b]/50 dark:text-[#6ee7b7]">{t.term[0]}</span>
                {t.term}
              </dt>
              <dd className={`mt-3 text-[14.5px] leading-relaxed ${muted}`}>{t.text}</dd>
            </div>
          ))}
        </dl>
        {!all && !q.trim() && (
          <div className="mt-8 text-center">
            <button
              type="button"
              onClick={() => setAll(true)}
              className="rounded-full border border-black/10 bg-[#f6f8f7] px-6 py-3 text-[15px] font-semibold transition hover:bg-[#ecfdf5] dark:border-white/15 dark:bg-white/5 dark:hover:bg-white/10"
            >
              Show all {TERMS.length} terms
            </button>
          </div>
        )}
        <p aria-live="polite" className={`mt-6 text-center text-[14px] ${muted}`}>
          {shown.length === 0 ? `No terms match “${q.trim()}”.` : q.trim() ? `${shown.length} of ${TERMS.length} terms` : ''}
        </p>
      </div>
    </section>
  );
}

// ─── Back to top ─────────────────────────────────────────────

/** Tablets and up (phones have the sticky call to action): appears after two screens of scrolling. */
export function BackToTop() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let frame = 0;
    const update = () => { frame = 0; setShow(window.scrollY > window.innerHeight * 2); };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => { cancelAnimationFrame(frame); window.removeEventListener('scroll', onScroll); };
  }, []);
  return (
    <a
      href="#top"
      aria-label="Back to top"
      aria-hidden={!show}
      tabIndex={show ? 0 : -1}
      className={`fixed bottom-6 right-6 z-40 hidden size-12 place-items-center rounded-full bg-[#0f1a14] text-white shadow-[0_12px_30px_-10px_rgba(6,40,30,0.6)] ring-1 ring-white/25 transition duration-300 dark:ring-black/10 hover:bg-[#059669] md:grid dark:bg-white dark:text-[#0a0f0d] dark:hover:bg-[#34d399] ${
        show ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-4 opacity-0'
      }`}
    >
      <ArrowUp className="size-5" aria-hidden="true" />
    </a>
  );
}
