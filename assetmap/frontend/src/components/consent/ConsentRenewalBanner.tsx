import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import {
  dismissConsents, getConsentHealth, getDismissedConsents, renewConsentPath, type ConsentHealthItem,
} from '../../services/consentHealth';

/**
 * Dashboard Overview prompt: shown while an ACTIVE consent's data window has run out, so refreshes
 * can no longer bring new transactions. Dismissal is remembered per consent in localStorage.
 */
export default function ConsentRenewalBanner() {
  const navigate = useNavigate();
  const [stale, setStale] = useState<ConsentHealthItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    getConsentHealth()
      .then((res) => {
        if (cancelled) return;
        const dismissed = getDismissedConsents();
        setStale(res.consents.filter((c) => c.health === 'needs_renewal' && !dismissed.includes(c.consentId)));
      })
      .catch(() => { /* health is advisory: no banner if it can't be loaded */ });
    return () => { cancelled = true; };
  }, []);

  if (stale.length === 0) return null;
  const first = stale[0];

  return (
    <div
      role="status"
      className="mb-6 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
    >
      <div className="flex items-start gap-3 min-w-0 flex-1">
        <AlertTriangle className="size-5 shrink-0 mt-0.5" strokeWidth={1.75} aria-hidden />
        <div className="min-w-0">
          <p className="text-sm font-semibold">Your bank data has stopped updating — renew consent to keep it current</p>
          <p className="text-xs mt-0.5 leading-relaxed text-amber-800/90 dark:text-amber-200/80">{first.reason}</p>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
        <button
          type="button"
          onClick={() => navigate(renewConsentPath(first.consentId))}
          className="inline-flex items-center gap-1.5 rounded-full bg-amber-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-amber-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-amber-200 dark:text-amber-950 dark:hover:bg-amber-100"
        >
          <RefreshCw className="size-4" /> Renew
        </button>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={() => { dismissConsents(stale.map((c) => c.consentId)); setStale([]); }}
          className="rounded-full p-2 transition hover:bg-amber-900/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-amber-200/10"
        >
          <X className="size-4" />
        </button>
      </div>
    </div>
  );
}
