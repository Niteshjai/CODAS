import { useEffect, useState } from 'react';
import {
  ArrowUp,
  Landmark,
  PiggyBank,
  ShieldCheck,
  TrendingUp,
  TriangleAlert,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { accent, muted } from './site';

/* Further landing page sections. Prerendered in Node like Landing.tsx: browser APIs only in effects. */

// ─── Nominee check visual (families section) ─────────────────

const NOMINEES: { icon: LucideIcon; name: string; status: 'ok' | 'missing' | 'progress' }[] = [
  { icon: PiggyBank, name: 'Savings account', status: 'ok' },
  { icon: Wallet, name: 'Fixed deposit', status: 'ok' },
  { icon: TrendingUp, name: 'Mutual funds', status: 'progress' },
  { icon: ShieldCheck, name: 'Term insurance', status: 'missing' },
  { icon: Landmark, name: 'Pension (NPS)', status: 'ok' },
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
