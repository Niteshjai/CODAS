import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { BellRing, CheckCircle2, Landmark, Loader2, SearchCheck, ShieldCheck } from 'lucide-react';
import { SiteFooter, SiteHeader, SkipLink, Eyebrow, arrow, container, muted, pageShell, primaryBtn } from './site';
import { LEGAL } from '../legal/legal';

/*
 * Pre-launch page: "Sign in" and "Get started" on the public site lead here until sign-ups open.
 * Visitors leave an email address or an Indian mobile number (POST /api/waitlist). Plain fetch, no
 * store or api.ts: like the other public pages it must not need a session.
 */

export const WAITLIST_TITLE = 'Codas is launching soon | Join the waitlist';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const INVALID = 'Enter a valid email address or a 10-digit Indian mobile number.';

/** Same rules as the backend (commerce/waitlist.ts), so most typos are caught before a request. */
export function looksLikeContact(raw: string): boolean {
  const v = raw.trim();
  if (v.includes('@')) return EMAIL_RE.test(v);
  if (!/^[+\d\s()-]+$/.test(v)) return false;
  let d = v.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d);
}

type Source = 'site' | 'sign-in' | 'get-started';
type State = { status: 'idle' | 'sending' } | { status: 'error'; message: string } | { status: 'done'; type: 'email' | 'phone' };

const PERKS = [
  { icon: Landmark, text: 'Bank accounts, deposits, policies and investments in your name, in one view' },
  { icon: SearchCheck, text: 'A search for unclaimed money and forgotten accounts' },
  { icon: ShieldCheck, text: 'Nominee checks, so your family can claim what is theirs' },
];

export default function Waitlist({ signedIn = false }: { signedIn?: boolean }) {
  const [contact, setContact] = useState('');
  const [state, setState] = useState<State>({ status: 'idle' });
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  useEffect(() => {
    const previous = document.title;
    document.title = WAITLIST_TITLE;
    return () => { document.title = previous; };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (state.status === 'sending') return;
    if (!looksLikeContact(contact)) { setState({ status: 'error', message: INVALID }); return; }
    const from = new URLSearchParams(window.location.search).get('from');
    const source: Source = from === 'sign-in' || from === 'get-started' ? from : 'site';
    setState({ status: 'sending' });
    try {
      const res = await fetch(`${API_BASE_URL}/api/waitlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({ contact: contact.trim(), source }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success) { setState({ status: 'done', type: body.data.type }); return; }
      setState({
        status: 'error',
        message: res.status === 429
          ? 'Too many tries from this network. Please wait a little and try again.'
          : res.status === 400 ? INVALID : 'Something went wrong on our side. Please try again in a moment.',
      });
    } catch {
      setState({ status: 'error', message: 'We couldn’t reach Codas. Check your connection and try again.' });
    }
  };

  const error = state.status === 'error' ? state.message : null;

  return (
    <div className={pageShell}>
      <SkipLink />
      <SiteHeader signedIn={signedIn} />

      <main id="main" className="relative overflow-hidden">
        <div aria-hidden="true" className="landing-grid pointer-events-none absolute inset-0" />
        <div aria-hidden="true" className="pointer-events-none absolute -top-48 left-1/2 h-[28rem] w-[28rem] -translate-x-1/2 rounded-full bg-[#34d399]/20 blur-[100px] dark:bg-[#059669]/15" />

        <div className={`${container} relative flex justify-center pb-24 pt-14 sm:pt-20`}>
          <div className="w-full max-w-[34rem]">
            <div className="text-center">
              <span className="mx-auto grid size-14 place-items-center rounded-2xl bg-[#059669]/10 text-[#047857] dark:bg-[#34d399]/15 dark:text-[#6ee7b7]">
                <BellRing className="size-7" aria-hidden="true" />
              </span>
              <div className="mt-6"><Eyebrow>Launching soon</Eyebrow></div>
              <h1 className="font-headline-xl mt-3 text-[34px] font-semibold leading-[1.15] tracking-[-0.02em] text-balance sm:text-[42px]">
                Codas is almost ready
              </h1>
              <p className={`mx-auto mt-4 max-w-[28rem] text-[17px] leading-relaxed text-pretty ${muted}`}>
                We’re getting the last pieces in place. Leave your email address or mobile number and we’ll
                let you know as soon as you can create your account.
              </p>
            </div>

            <div className="mt-9 rounded-3xl border border-black/5 bg-white p-6 shadow-[0_24px_60px_-28px_rgba(6,78,59,0.35)] sm:p-8 dark:border-white/10 dark:bg-[#121a16]">
              {state.status === 'done' ? (
                <div role="status" className="text-center">
                  <CheckCircle2 className="mx-auto size-12 text-[#059669] dark:text-[#34d399]" aria-hidden="true" />
                  <h2 className="mt-4 text-[22px] font-semibold">You’re on the list</h2>
                  <p className={`mt-2 text-[15px] leading-relaxed ${muted}`}>
                    We’ll {state.type === 'email' ? 'email you' : 'message you'} when Codas opens. Nothing else, no spam.
                  </p>
                  <Link to="/" className="mt-6 inline-flex text-[15px] font-semibold text-[#047857] hover:underline dark:text-[#6ee7b7]">
                    Back to the home page
                  </Link>
                </div>
              ) : (
                <form onSubmit={submit} noValidate>
                  <label htmlFor={inputId} className="block text-[15px] font-semibold">Email address or mobile number</label>
                  <input
                    id={inputId}
                    name="contact"
                    type="text"
                    inputMode="email"
                    autoComplete="email"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={254}
                    value={contact}
                    onChange={(e) => { setContact(e.target.value); if (error) setState({ status: 'idle' }); }}
                    placeholder="name@example.com or mobile"
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? `${errorId} ${hintId}` : hintId}
                    className="mt-2 block w-full rounded-2xl border border-black/10 bg-[#f6f8f7] px-4 py-3.5 text-[16px] caret-[#059669] outline-none transition placeholder:text-[#8a9890] focus:border-[#059669] focus:bg-white focus:ring-4 focus:ring-[#059669]/15 aria-[invalid=true]:border-[#dc2626] dark:border-white/15 dark:bg-[#0a0f0d] dark:placeholder:text-[#6b7a72] dark:focus:border-[#34d399] dark:focus:bg-[#0a0f0d]"
                  />
                  {error && (
                    <p id={errorId} role="alert" className="mt-2 text-[14px] font-medium text-[#b91c1c] dark:text-[#f87171]">{error}</p>
                  )}
                  <button type="submit" disabled={state.status === 'sending'} className={`${primaryBtn} mt-5 w-full disabled:cursor-wait disabled:opacity-80`}>
                    {state.status === 'sending'
                      ? <><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Adding you…</>
                      : <>Notify me{arrow}</>}
                  </button>
                  <p id={hintId} className={`mt-4 text-[13px] leading-relaxed ${muted}`}>
                    We’ll use it only to tell you when Codas opens. To be removed, email{' '}
                    <a href={`mailto:${LEGAL.email}`} className="font-medium text-[#047857] underline underline-offset-2 dark:text-[#6ee7b7]">{LEGAL.email}</a>.
                    See our <Link to="/privacy" className="font-medium text-[#047857] underline underline-offset-2 dark:text-[#6ee7b7]">privacy policy</Link>.
                  </p>
                </form>
              )}
            </div>

            <ul className="mt-10 space-y-4" aria-label="What Codas will do for you">
              {PERKS.map(({ icon: Icon, text }) => (
                <li key={text} className="flex items-start gap-3.5">
                  <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white text-[#047857] shadow-sm ring-1 ring-black/5 dark:bg-white/5 dark:text-[#6ee7b7] dark:ring-white/10">
                    <Icon className="size-[18px]" aria-hidden="true" />
                  </span>
                  <span className={`pt-1.5 text-[15px] leading-snug ${muted}`}>{text}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </main>

      <SiteFooter signedIn={signedIn} />
    </div>
  );
}
