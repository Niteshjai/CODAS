import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  Fingerprint,
  HeartHandshake,
  KeyRound,
  LayoutDashboard,
  LineChart,
  Lock,
  MapPinned,
  PiggyBank,
  SearchCheck,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { Eyebrow, muted } from './site';

/*
 * "How it works": three steps as tabs beside a phone showing each step's screen. Prerendered in
 * Node with step 1 selected; in the browser it advances by itself while in view, until the
 * visitor picks a step (never with reduced motion).
 */

const STEPS: { icon: LucideIcon; title: string; short: string; text: string }[] = [
  { icon: Fingerprint, title: 'Verify with Aadhaar', short: 'Verify', text: 'Confirm it’s you with a one-time password sent to your Aadhaar-linked mobile.' },
  { icon: KeyRound, title: 'Give consent', short: 'Consent', text: 'Choose which accounts to share, and for how long. You can stop any time.' },
  { icon: LayoutDashboard, title: 'See everything', short: 'See it all', text: 'Your assets appear in one dashboard, with anything that needs attention flagged.' },
];

const STEP_MS = 5500;

const screenTitle = 'text-[17px] font-bold tracking-tight';
const screenMuted = 'text-[11.5px] text-[#5b6b63] dark:text-[#9fb0a7]';
const screenBtn = 'mt-auto rounded-full bg-[#059669] py-2.5 text-center text-[13px] font-semibold text-white';

function VerifyScreen() {
  return (
    <>
      <p className={screenTitle}>Verify with Aadhaar</p>
      <p className={`mt-1 ${screenMuted}`}>OTP sent to your mobile ending ••21</p>
      <div className="mt-5 flex items-center gap-2 rounded-xl border border-black/10 bg-white px-3 py-2.5 text-[13px] font-medium tabular-nums dark:border-white/10 dark:bg-white/5">
        <Lock className="size-3.5 text-[#059669]" />XXXX XXXX 4821
      </div>
      <p className={`mt-4 ${screenMuted}`}>Enter the 6-digit code</p>
      <div className="mt-2 grid grid-cols-6 gap-1.5">
        {['3', '8', '1', '5', '', ''].map((d, i) => (
          <span
            key={i}
            className={`grid h-10 place-items-center rounded-lg border bg-white text-[16px] font-bold dark:bg-white/5 ${
              i === 4 ? 'border-[#059669] ring-2 ring-[#059669]/20' : 'border-black/10 dark:border-white/10'
            }`}
          >
            {d}
          </span>
        ))}
      </div>
      <p className={`mt-4 rounded-lg bg-[#ecfdf5] p-2.5 text-[11px] leading-snug text-[#065f46] dark:bg-[#064e3b]/40 dark:text-[#a7f3d0]`}>
        Your Aadhaar number is never saved.
      </p>
      <span className={screenBtn}>Verify</span>
    </>
  );
}

function ConsentScreen() {
  const items: [string, boolean][] = [
    ['Savings accounts', true],
    ['Fixed deposits', true],
    ['Mutual funds', true],
    ['Insurance policies', true],
    ['Pension (NPS)', false],
  ];
  return (
    <>
      <p className={screenTitle}>Approve consent</p>
      <p className={`mt-1 ${screenMuted}`}>Choose what to share</p>
      <ul className="mt-4 divide-y divide-black/5 rounded-xl border border-black/10 bg-white dark:divide-white/10 dark:border-white/10 dark:bg-white/5">
        {items.map(([label, on]) => (
          <li key={label} className="flex items-center justify-between px-3 py-2.5 text-[12.5px] font-medium">
            {label}
            <span className={`flex h-[18px] w-8 items-center rounded-full p-0.5 ${on ? 'justify-end bg-[#059669]' : 'bg-black/15 dark:bg-white/20'}`}>
              <span className="size-[14px] rounded-full bg-white shadow" />
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex items-center justify-between rounded-xl bg-black/[0.04] px-3 py-2 text-[11.5px] dark:bg-white/5">
        <span className="text-[#5b6b63] dark:text-[#9fb0a7]">Valid for</span>
        <span className="font-semibold">1 year · stop any time</span>
      </div>
      <span className={screenBtn}>Approve</span>
    </>
  );
}

function DashboardScreen() {
  const rows: { icon: LucideIcon; name: string; value: string; flag?: boolean }[] = [
    { icon: PiggyBank, name: 'Savings ••4821', value: '₹6,40,200' },
    { icon: LineChart, name: 'Mutual funds', value: '₹11,66,900' },
    { icon: MapPinned, name: 'Farm land', value: '₹18,50,000' },
    { icon: HeartHandshake, name: 'Term insurance', value: 'No nominee', flag: true },
  ];
  return (
    <>
      <p className={screenMuted}>Total net worth</p>
      <p className="mt-0.5 text-[24px] font-bold tracking-tight tabular-nums">₹48,62,300</p>
      <p className="text-[11.5px] font-semibold text-[#059669] dark:text-[#34d399]">↑ 3.1% this month</p>
      <div className="mt-3 flex items-center gap-2 rounded-xl bg-[#fef3c7] px-3 py-2 text-[11.5px] font-semibold text-[#92400e] dark:bg-[#78350f]/50 dark:text-[#fde68a]">
        <TriangleAlert className="size-3.5 shrink-0" />2 things need your attention
      </div>
      <ul className="mt-3 space-y-1.5">
        {rows.map((r) => (
          <li key={r.name} className="flex items-center gap-2.5 rounded-xl border border-black/5 bg-white px-2.5 py-2 dark:border-white/10 dark:bg-white/5">
            <span className={`grid size-7 shrink-0 place-items-center rounded-lg ${r.flag ? 'bg-[#fffbeb] text-[#b45309] dark:bg-[#78350f]/40 dark:text-[#fcd34d]' : 'bg-[#ecfdf5] text-[#047857] dark:bg-[#064e3b]/50 dark:text-[#6ee7b7]'}`}>
              <r.icon className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1 text-[12px] font-medium">{r.name}</span>
            <span className={`shrink-0 text-[12px] font-semibold tabular-nums ${r.flag ? 'text-[#b45309] dark:text-[#fcd34d]' : ''}`}>{r.value}</span>
          </li>
        ))}
      </ul>
      <div className="mt-auto flex items-center gap-2.5 rounded-xl bg-[#0b1f17] px-3 py-2.5 text-white">
        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#10b981] text-[#04140d]"><SearchCheck className="size-3.5" /></span>
        <span className="min-w-0 flex-1">
          <span className="block text-[10.5px] text-[#9fb5aa]">Unclaimed money found</span>
          <span className="block text-[13px] font-bold tabular-nums">₹1,84,500</span>
        </span>
        <span className="text-[11px] font-semibold text-[#6ee7b7]">Claim</span>
      </div>
    </>
  );
}

const SCREENS = [VerifyScreen, ConsentScreen, DashboardScreen];

function Phone({ step }: { step: number }) {
  return (
    <div className="relative mx-auto w-[17.5rem] shrink-0" aria-hidden="true">
      <div className="absolute -inset-10 rounded-full bg-[#34d399]/25 blur-3xl dark:bg-[#059669]/20" />
      <div className="relative rounded-[2.75rem] bg-[#0f1a14] p-2.5 shadow-[0_40px_80px_-30px_rgba(6,40,30,0.6)] ring-1 ring-black/10 dark:bg-[#1f2b25] dark:ring-white/10">
        <div className="relative h-[31rem] overflow-hidden rounded-[2.2rem] bg-[#f6f8f7] text-[#0f1a14] dark:bg-[#0e1512] dark:text-[#eef3f0]">
          <div className="absolute left-1/2 top-2.5 z-10 h-6 w-24 -translate-x-1/2 rounded-full bg-[#0f1a14]" />
          <div className="flex items-center justify-between px-6 pt-3 text-[11px] font-semibold">
            <span>9:41</span>
            <span className="flex gap-1">
              <span className="h-2 w-3.5 rounded-sm bg-current opacity-70" />
            </span>
          </div>
          {SCREENS.map((Screen, i) => (
            <div
              key={i}
              className={`absolute inset-x-0 bottom-0 top-10 flex flex-col px-4 pb-5 pt-4 transition duration-500 ease-out ${
                i === step ? 'translate-x-0 opacity-100' : i < step ? '-translate-x-8 opacity-0' : 'translate-x-8 opacity-0'
              }`}
            >
              <Screen />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function HowItWorks() {
  const [step, setStep] = useState(0);
  const [auto, setAuto] = useState(true);
  const [visible, setVisible] = useState(false);
  const [motionOk, setMotionOk] = useState(false);
  const section = useRef<HTMLElement>(null);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    setMotionOk(!window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const el = section.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const playing = auto && visible && motionOk;
  useEffect(() => {
    if (!playing) return;
    const t = window.setTimeout(() => setStep((s) => (s + 1) % STEPS.length), STEP_MS);
    return () => window.clearTimeout(t);
  }, [playing, step]);

  const pick = (i: number) => {
    setAuto(false);
    setStep(i);
  };
  const onKey = (e: KeyboardEvent) => {
    const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    let next: number | undefined;
    if (delta) next = (step + delta + STEPS.length) % STEPS.length;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = STEPS.length - 1;
    if (next === undefined) return;
    e.preventDefault();
    pick(next);
    tabs.current[next]?.focus();
  };

  return (
    <section ref={section} id="how-it-works" aria-labelledby="how-title" className="scroll-mt-16 py-24 sm:py-32">
      <div className="mx-auto grid w-full max-w-[74rem] items-center gap-10 px-5 sm:px-8 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-20">
        <div className="landing-reveal">
          <Eyebrow>How it works</Eyebrow>
          <h2 id="how-title" className="font-headline-md mt-3 text-[30px] font-bold leading-tight tracking-tight sm:text-[40px]">Three steps, about five minutes</h2>
          <p className={`mt-4 max-w-[34rem] text-[17px] leading-relaxed ${muted}`}>No forms to fill and no bank passwords. Tap a step to see it.</p>

          {/* Below lg the phone sits under the steps, so they are a compact row right above it:
              tapping one changes a screen that is in view. From lg they are cards beside the phone. */}
          <div role="tablist" aria-label="Steps" className="mt-8 grid grid-cols-3 gap-2 lg:mt-10 lg:block lg:space-y-3" onKeyDown={onKey}>
            {STEPS.map((s, i) => {
              const on = i === step;
              return (
                <button
                  key={s.title}
                  ref={(b) => { tabs.current[i] = b; }}
                  type="button"
                  role="tab"
                  id={`how-tab-${i}`}
                  aria-selected={on}
                  aria-controls="how-panel"
                  tabIndex={on ? 0 : -1}
                  onClick={() => pick(i)}
                  className={`relative flex w-full flex-col items-center gap-2 overflow-hidden rounded-2xl border p-3 text-center transition lg:flex-row lg:items-start lg:gap-4 lg:p-5 lg:text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#059669] ${
                    on
                      ? 'border-[#059669]/30 bg-white shadow-[0_16px_40px_-24px_rgba(6,78,59,0.5)] dark:border-[#34d399]/30 dark:bg-[#121a16]'
                      : 'border-black/5 hover:bg-white/70 lg:border-transparent dark:border-white/10 dark:hover:bg-white/5 dark:lg:border-transparent'
                  }`}
                >
                  <span className={`grid size-10 shrink-0 place-items-center rounded-xl transition lg:size-11 ${
                    on ? 'bg-[#059669] text-white' : 'bg-black/5 text-[#3d4b44] dark:bg-white/10 dark:text-[#c3cec8]'
                  }`}>
                    <s.icon className="size-5" aria-hidden="true" />
                  </span>
                  <span className="min-w-0">
                    <span className={`block text-[11px] font-semibold uppercase tracking-[0.14em] lg:text-[12px] ${on ? 'text-[#059669] dark:text-[#34d399]' : muted}`}>Step {i + 1}</span>
                    <span className="mt-0.5 block text-[14px] font-semibold lg:hidden">{s.short}</span>
                    <span className="mt-0.5 hidden text-[18px] font-semibold lg:block">{s.title}</span>
                    <span className={`hidden transition-all duration-300 lg:grid ${on ? 'mt-1.5 grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                      <span className={`overflow-hidden text-[15px] leading-relaxed ${muted}`}>{s.text}</span>
                    </span>
                  </span>
                  {on && playing && (
                    <span key={step} aria-hidden="true" className="landing-step-progress absolute inset-x-0 bottom-0 h-0.5 bg-[#059669]" style={{ animationDuration: `${STEP_MS}ms` }} />
                  )}
                </button>
              );
            })}
          </div>
          <p className={`mt-5 text-[15.5px] leading-relaxed lg:hidden ${muted}`}>
            <span className="font-semibold text-[#0f1a14] dark:text-white">{STEPS[step].title}.</span> {STEPS[step].text}
          </p>
        </div>

        <div id="how-panel" role="tabpanel" aria-labelledby={`how-tab-${step}`} className="landing-reveal">
          <p className="sr-only">{STEPS[step].text}</p>
          <Phone step={step} />
          <div className="mt-6 flex items-center justify-center gap-2" aria-hidden="true">
            {STEPS.map((_, i) => (
              <span key={i} className={`h-1.5 rounded-full transition-all ${i === step ? 'w-6 bg-[#059669]' : 'w-1.5 bg-black/15 dark:bg-white/20'}`} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
