import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Check, Copy, Mail, Menu, X } from 'lucide-react';
import { LEGAL } from '../legal/legal';

/*
 * Header, footer and shared styles of the public pages (landing, privacy, terms). Like those
 * pages they are prerendered in Node, so no browser globals outside handlers and no CSS imports.
 */

export const container = 'mx-auto w-full max-w-[74rem] px-5 sm:px-8';
export const muted = 'text-[#4a5a52] dark:text-[#a8b5ae]';
export const accent = 'text-[#059669] dark:text-[#34d399]';
export const primaryBtn =
  'group inline-flex items-center justify-center gap-2 rounded-full bg-[#059669] px-6 py-3.5 text-[15px] font-semibold text-white shadow-[0_8px_24px_-8px_rgba(5,150,105,0.6)] transition hover:bg-[#047857] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#059669]';
export const ghostBtn =
  'inline-flex items-center justify-center gap-2 rounded-full border border-black/10 bg-white/60 px-6 py-3.5 text-[15px] font-semibold text-[#0f1a14] backdrop-blur transition hover:bg-white dark:border-white/15 dark:bg-white/5 dark:text-white dark:hover:bg-white/10';
/**
 * Until sign-ups open, "Sign in" and "Get started" lead signed-out visitors to the launch waitlist
 * (/waitlist); `from` records which button. /login still works for anyone who has the address.
 */
export const waitlistHref = (from: 'sign-in' | 'get-started') => `/waitlist?from=${from}`;

export const arrow = <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />;

/** Gmail's compose window, for visitors whose computer has no mail app for mailto: links. */
const gmailCompose = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(LEGAL.email)}`;

/**
 * The support address as a mailto: link, plus "Gmail" and "Copy" for when clicking it does nothing
 * (common on Windows PCs with no mail app set up). `onDark` styles it for the green footer.
 */
export function ContactEmail({ onDark = false, className = '' }: { onDark?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = () => {
    navigator.clipboard?.writeText(LEGAL.email).then(() => setCopied(true), () => setCopied(false));
  };
  const link = onDark
    ? 'font-medium text-[#6ee7b7] hover:text-white'
    : `font-semibold underline decoration-[#059669]/40 underline-offset-4 hover:decoration-[#059669] ${accent}`;
  const chip = `inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] font-medium transition ${
    onDark
      ? 'border-white/15 text-white/80 hover:bg-white/10 hover:text-white'
      : 'border-black/10 bg-white/60 text-[#0f1a14] hover:bg-white dark:border-white/15 dark:bg-white/5 dark:text-white dark:hover:bg-white/10'
  }`;
  return (
    <span className={`inline-flex flex-wrap items-center gap-x-3 gap-y-2 ${className}`}>
      <a href={`mailto:${LEGAL.email}`} className={link}>{LEGAL.email}</a>
      <span className="inline-flex gap-2">
        <a href={gmailCompose} target="_blank" rel="noopener noreferrer" className={chip} aria-label={`Write to ${LEGAL.email} in Gmail (opens in a new tab)`}>
          <Mail className="size-3.5" aria-hidden="true" />Gmail
        </a>
        <button type="button" onClick={copy} className={chip} aria-label={copied ? 'Email address copied' : `Copy ${LEGAL.email}`}>
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
        <span className="sr-only" aria-live="polite">{copied ? 'Email address copied' : ''}</span>
      </span>
    </span>
  );
}

/** Page background and text colours shared by every public page. */
export const pageShell = 'min-h-screen bg-[#f6f8f7] font-body-md text-[#0f1a14] antialiased dark:bg-[#0a0f0d] dark:text-[#eef3f0]';

// In page order, so the highlighted link moves down the list as the page scrolls
const SECTIONS = [
  { id: 'how-it-works', label: 'How it works' },
  { id: 'features', label: 'Features' },
  { id: 'security', label: 'Security' },
  { id: 'pricing', label: 'Pricing' },
  { id: 'faq', label: 'FAQ' },
];

/** Section links: in-page anchors on the landing page, links back to it elsewhere. */
const sectionHref = (id: string, onHome: boolean) => (onHome ? `#${id}` : `/#${id}`);

export function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <img src="/logo-96.png" alt="" width={36} height={36} className="size-9 rounded-full bg-[#0f1a0c] object-cover ring-1 ring-black/5 dark:ring-white/10" />
      <span className="font-headline-md text-[19px] font-bold tracking-tight">Codas</span>
    </span>
  );
}

export function Eyebrow({ children, light }: { children: React.ReactNode; light?: boolean }) {
  return (
    <p className={`text-[13px] font-semibold uppercase tracking-[0.16em] ${light ? 'text-[#6ee7b7]' : accent}`}>{children}</p>
  );
}

export function SkipLink() {
  return (
    <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-white focus:px-4 focus:py-2 focus:text-black">
      Skip to content
    </a>
  );
}

export function SiteHeader({ signedIn, onHome = false }: { signedIn: boolean; onHome?: boolean }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const close = () => menu.current?.removeAttribute('open');
  const [scrolled, setScrolled] = useState(false);
  const [active, setActive] = useState('');

  // One rAF-throttled scroll handler: header shadow, reading progress and (on the landing page)
  // the section under the upper part of the screen, which the nav highlights.
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const y = window.scrollY;
      setScrolled(y > 8);
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (bar.current) bar.current.style.transform = `scaleX(${max > 0 ? Math.min(1, y / max) : 0})`;
      if (onHome) {
        const line = window.innerHeight * 0.35;
        const hit = SECTIONS.find((s) => {
          const r = document.getElementById(s.id)?.getBoundingClientRect();
          return r && r.top <= line && r.bottom > line;
        });
        setActive(hit?.id ?? '');
      }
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
  }, [onHome]);

  // The mobile menu closes on a tap outside it or on Escape
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const m = menu.current;
      if (m?.open && !m.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      const m = menu.current;
      if (e.key !== 'Escape' || !m?.open) return;
      close();
      m.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const current = (id: string) => (active === id ? 'true' : undefined);
  return (
    <header className={`sticky top-0 z-40 border-b bg-[#f6f8f7]/80 backdrop-blur-lg transition-shadow dark:bg-[#0a0f0d]/80 ${
      scrolled ? 'border-black/10 shadow-[0_8px_24px_-16px_rgba(6,40,30,0.35)] dark:border-white/10' : 'border-transparent'
    }`}>
      <nav aria-label="Main" className={`${container} flex h-16 items-center justify-between gap-4`}>
        <a href={onHome ? '#top' : '/'} aria-label="Codas home"><Logo /></a>
        <ul className="hidden items-center gap-1 text-[15px] font-medium text-[#3d4b44] md:flex dark:text-[#c3cec8]">
          {SECTIONS.map((s) => (
            <li key={s.id}>
              <a
                href={sectionHref(s.id, onHome)}
                aria-current={current(s.id)}
                className="rounded-full px-3.5 py-2 transition hover:bg-black/5 hover:text-[#0f1a14] aria-[current=true]:bg-[#059669]/10 aria-[current=true]:text-[#047857] dark:hover:bg-white/10 dark:hover:text-white dark:aria-[current=true]:bg-[#34d399]/15 dark:aria-[current=true]:text-[#6ee7b7]"
              >
                {s.label}
              </a>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2">
          <Link to={signedIn ? '/dashboard' : waitlistHref('sign-in')} className="rounded-full bg-[#0f1a14] px-5 py-2.5 text-[14px] font-semibold text-white transition hover:bg-[#1f2d26] dark:bg-white dark:text-[#0a0f0d] dark:hover:bg-[#dfe7e3]">
            {signedIn ? 'Open dashboard' : 'Sign in'}
          </Link>
          <details ref={menu} className="landing-menu group relative md:hidden">
            <summary aria-label="Menu" className="grid size-10 cursor-pointer place-items-center rounded-full border border-black/10 dark:border-white/15">
              <Menu className="size-5 group-open:hidden" aria-hidden="true" />
              <X className="hidden size-5 group-open:block" aria-hidden="true" />
            </summary>
            <ul className="absolute right-0 top-12 w-[13rem] rounded-2xl border border-black/5 bg-white p-2 shadow-xl dark:border-white/10 dark:bg-[#121a16]">
              {SECTIONS.map((s) => (
                <li key={s.id}>
                  <a
                    href={sectionHref(s.id, onHome)}
                    onClick={close}
                    aria-current={current(s.id)}
                    className="block rounded-xl px-4 py-3 text-[15px] font-medium hover:bg-black/5 aria-[current=true]:text-[#047857] dark:hover:bg-white/10 dark:aria-[current=true]:text-[#6ee7b7]"
                  >
                    {s.label}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        </div>
      </nav>
      <div ref={bar} aria-hidden="true" className="absolute inset-x-0 -bottom-px h-0.5 origin-left scale-x-0 bg-gradient-to-r from-[#059669] to-[#0e7490] dark:from-[#34d399] dark:to-[#22d3ee]" />
    </header>
  );
}

export function SiteFooter({ signedIn, onHome = false }: { signedIn: boolean; onHome?: boolean }) {
  const heading = 'text-[13px] font-semibold uppercase tracking-[0.14em] text-white';
  return (
    <footer className="bg-[#07140f] text-[#9fb5aa]">
      <div className={`${container} grid gap-10 py-14 sm:grid-cols-2 lg:grid-cols-[1.6fr_1fr_1fr_1fr]`}>
        <div>
          <span className="text-white"><Logo /></span>
          <p className="mt-4 max-w-[22rem] text-[14px] leading-relaxed">
            Every asset in your name, in one place. Aadhaar-verified, and shared only with your consent.
          </p>
          <ContactEmail onDark className="mt-4 text-[14px]" />
        </div>
        <nav aria-label="Product">
          <p className={heading}>Product</p>
          <ul className="mt-4 space-y-2.5 text-[14px]">
            {SECTIONS.map((s) => <li key={s.id}><a href={sectionHref(s.id, onHome)} className="hover:text-white">{s.label}</a></li>)}
          </ul>
        </nav>
        <nav aria-label="Account">
          <p className={heading}>Account</p>
          <ul className="mt-4 space-y-2.5 text-[14px]">
            <li><Link to={signedIn ? '/dashboard' : waitlistHref('sign-in')} className="hover:text-white">{signedIn ? 'Open dashboard' : 'Sign in'}</Link></li>
            {!signedIn && <li><Link to={waitlistHref('get-started')} className="hover:text-white">Create an account</Link></li>}
          </ul>
        </nav>
        <nav aria-label="Legal">
          <p className={heading}>Legal</p>
          <ul className="mt-4 space-y-2.5 text-[14px]">
            <li><Link to="/privacy" className="hover:text-white">Privacy policy</Link></li>
            <li><Link to="/terms" className="hover:text-white">Terms of use</Link></li>
          </ul>
        </nav>
      </div>
      <div className="border-t border-white/10">
        <p className={`${container} py-6 text-[13px]`}>© {new Date().getFullYear()} Codas · Made in India</p>
      </div>
    </footer>
  );
}
