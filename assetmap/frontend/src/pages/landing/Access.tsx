import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Loader2 } from 'lucide-react';
import { Logo, container, muted, pageShell, primaryBtn } from './site';
import { getPrelaunchStatus, unlockPrelaunch } from '../../services/prelaunch';

/*
 * Hidden team page (/access, linked from nowhere): before launch the API only answers browsers that
 * entered the access code here. Once unlocked, the browser goes on to /login and stays unlocked for
 * 30 days. Visitors who land here without the code see nothing but this form.
 */

export default function Access() {
  const navigate = useNavigate();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const errorId = useId();

  useEffect(() => {
    const previous = document.title;
    document.title = 'Codas';
    let cancelled = false;
    // Already unlocked, or no lock at all: nothing to do here
    getPrelaunchStatus()
      .then((s) => { if (!cancelled && s.unlocked) navigate('/login', { replace: true }); })
      .catch(() => {});
    return () => { cancelled = true; document.title = previous; };
  }, [navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !key.trim()) return;
    setBusy(true);
    setError(null);
    const result = await unlockPrelaunch(key.trim());
    setBusy(false);
    if (result === 'unlocked') { navigate('/login', { replace: true }); return; }
    setKey('');
    setError(
      result === 'wrong' ? 'That access code is not right.'
        : result === 'too-many' ? 'Too many tries. Please wait 15 minutes and try again.'
          : 'We couldn’t reach Codas. Check your connection and try again.',
    );
  };

  return (
    <div className={pageShell}>
      <main id="main" className={`${container} flex min-h-screen items-center justify-center py-16`}>
        <div className="w-full max-w-[24rem]">
          <div className="flex justify-center"><Logo /></div>
          <form onSubmit={submit} noValidate className="mt-8 rounded-3xl border border-black/5 bg-white p-6 shadow-[0_24px_60px_-28px_rgba(6,78,59,0.35)] sm:p-8 dark:border-white/10 dark:bg-[#121a16]">
            <span className="grid size-11 place-items-center rounded-2xl bg-[#059669]/10 text-[#047857] dark:bg-[#34d399]/15 dark:text-[#6ee7b7]">
              <KeyRound className="size-5" aria-hidden="true" />
            </span>
            <h1 className="mt-4 text-[22px] font-semibold">Team access</h1>
            <p className={`mt-1 text-[14px] ${muted}`}>Enter the access code to continue to sign in.</p>
            <label htmlFor={inputId} className="mt-6 block text-[14px] font-semibold">Access code</label>
            <input
              id={inputId}
              type="password"
              autoComplete="current-password"
              value={key}
              onChange={(e) => { setKey(e.target.value); if (error) setError(null); }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              className="mt-2 block w-full rounded-2xl border border-black/10 bg-[#f6f8f7] px-4 py-3 text-[16px] caret-[#059669] outline-none transition focus:border-[#059669] focus:bg-white focus:ring-4 focus:ring-[#059669]/15 aria-[invalid=true]:border-[#dc2626] dark:border-white/15 dark:bg-[#0a0f0d] dark:focus:border-[#34d399]"
            />
            {error && <p id={errorId} role="alert" className="mt-2 text-[14px] font-medium text-[#b91c1c] dark:text-[#f87171]">{error}</p>}
            <button type="submit" disabled={busy || !key.trim()} className={`${primaryBtn} mt-5 w-full disabled:cursor-not-allowed disabled:opacity-60`}>
              {busy ? <><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Checking…</> : 'Continue'}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
