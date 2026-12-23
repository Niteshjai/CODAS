import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { Fragment, Suspense, lazy, useEffect, useState } from 'react';
import { RefreshCw, WifiOff } from 'lucide-react';
import { useAssetStore } from './store/assetStore';
import { useNetworkStore } from './store/networkStore';
import { AppError } from './errors/AppError';
import { getSession } from './services/auth';
import { ErrorBoundary } from './errors/ErrorBoundary';
import { ToastContainer } from './components/feedback/Toast';
import { OfflineBanner } from './components/feedback/OfflineBanner';
import { useNetworkStatus } from './hooks/useNetworkStatus';
import Login from './pages/login/Login';
import Landing from './pages/landing/Landing';
import PrivacyPolicy from './pages/legal/PrivacyPolicy';
import Terms from './pages/legal/Terms';
import Waitlist from './pages/landing/Waitlist';
import Access from './pages/landing/Access';
import { getPrelaunchStatus } from './services/prelaunch';
import './pages/landing/landing.css';
import ConsentFlow from './pages/ConsentFlow';
import Dashboard from './pages/Dashboard';
import AssetDetail from './pages/AssetDetail';
import BrokerPortfolio from './pages/BrokerPortfolio';
import EstateFiling from './pages/EstateFiling';
import Report from './pages/Report';
import Profile from './pages/Profile';
import Settings from './pages/Settings';
import Help from './pages/Help';
import DigilockerCallback from './pages/DigilockerCallback';
import UnclaimedAssets from './pages/UnclaimedAssets';
import { PricingPage } from './components/plans/PricingPage';
import { BillingDashboard } from './components/plans/BillingDashboard';
import NomineeUpdatePage from './components/nominee/NomineeUpdatePage';
import FamilyJoinPage from './components/family/FamilyJoinPage';
import InsuranceGapFinder from './components/insurance/InsuranceGapFinder';
import LoanEligibility from './components/loan/LoanEligibility';
import AncestralSearchPage from './components/ancestral/AncestralSearchPage';
import TwoFactorSettings from './pages/Settings/TwoFactorSettings';
import TOTPSetup from './pages/Settings/TOTPSetup';
import EmailSetup from './pages/Settings/EmailSetup';
import { rememberPostLoginPath } from './utils/postLoginRedirect';
import { PageLoader } from './components/loading/PageLoader';
import { RouteSkeleton } from './components/loading/AppShellSkeleton';
import './index.css';

// The institution admin console (B2B gateway, ADR 0011): its own sign-in and session, so it sits
// outside the consumer session bootstrap, in a separate bundle.
const ConsoleApp = lazy(() => import('./console/ConsoleApp'));

// Every page opens at the top, the public pages (landing, waitlist, legal) included. Section links
// on the landing page only change the #hash, so they still scroll to their section. The institution
// console is left alone: its filters and pages live in ?search, and a filter change must not jump.
function ScrollToTop() {
  const { pathname, search } = useLocation();

  useEffect(() => {
    if (pathname.startsWith('/console')) return;
    // instant: the landing page turns on smooth scrolling (landing.css), which would otherwise animate
    // this jump and stop part-way once the next page replaces it
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [pathname, search]);

  return null;
}

function NetworkManager() {
  useNetworkStatus();
  return <OfflineBanner />;
}

/**
 * Remounts the current page after the connection comes back, but only if a data load
 * failed during the outage — so pages refetch without wiping forms that loaded fine.
 */
function ReloadOnReconnect({ children }: { children: React.ReactNode }) {
  const reconnectCount = useNetworkStore((s) => s.reconnectCount);
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    if (reconnectCount > 0 && useNetworkStore.getState().consumeStaleData()) {
      setEpoch((e) => e + 1);
    }
  }, [reconnectCount]);

  return <Fragment key={epoch}>{children}</Fragment>;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const isAuthenticated = useAssetStore((s) => s.isAuthenticated);
  const authChecked = useAssetStore((s) => s.authChecked);

  if (!authChecked) {
    // The page's shape right away (not a spinner), which matters most on slow connections
    return <RouteSkeleton pathname={location.pathname} />;
  }

  if (!isAuthenticated) {
    rememberPostLoginPath(location.pathname + location.search);
    return <Navigate to="/login" replace />;
  }
  // We no longer blindly redirect based on hasConsent to avoid the refresh bug.
  // The Dashboard will fetch the actual consents and redirect if needed.

  return <>{children}</>;
}

/** Public pages (prerendered at build time): no session check, signed-in state from the store. */
function PublicRoute({ page: Page }: { page: React.ComponentType<{ signedIn?: boolean }> }) {
  const isAuthenticated = useAssetStore((s) => s.isAuthenticated);
  return <Page signedIn={isAuthenticated} />;
}

function SessionBootstrap({ children }: { children: React.ReactNode }) {
  const authChecked = useAssetStore((s) => s.authChecked);
  const setUser = useAssetStore((s) => s.setUser);
  const setAuthChecked = useAssetStore((s) => s.setAuthChecked);
  const reconnectCount = useNetworkStore((s) => s.reconnectCount);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (authChecked) return;
    let cancelled = false;

    getSession()
      .then(({ user }) => {
        if (cancelled) return;
        setConnectionFailed(false);
        setUser(user);
        setAuthChecked(true);
      })
      .catch((err) => {
        if (cancelled) return;
        // Can't reach the server ≠ logged out: keep the session and wait for the connection
        if (err instanceof AppError && err.category === 'network') {
          setConnectionFailed(true);
          return;
        }
        setUser(null);
        setAuthChecked(true);
      });

    return () => { cancelled = true; };
    // reconnectCount/attempt re-run the check when the connection returns or the user retries
  }, [authChecked, setUser, setAuthChecked, reconnectCount, attempt]);

  if (!authChecked && connectionFailed) {
    return <ConnectionErrorScreen onRetry={() => setAttempt((a) => a + 1)} />;
  }

  return <>{children}</>;
}

function ConnectionErrorScreen({ onRetry }: { onRetry: () => void }) {
  const isOnline = useNetworkStore((s) => s.isOnline);
  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <div role="alert" className="max-w-[24rem] text-center">
        <WifiOff className="mx-auto mb-4 h-10 w-10 text-muted-foreground" aria-hidden="true" />
        <h1 className="text-lg font-semibold text-foreground">
          {isOnline ? 'Can’t connect to AssetMap' : 'You’re offline'}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {isOnline
            ? 'Your connection seems unstable. We’ll keep trying, or you can retry now.'
            : 'Check your Wi-Fi or mobile data. We’ll reconnect automatically.'}
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-6 inline-flex items-center gap-2 rounded-full bg-foreground px-5 py-2.5 text-sm font-semibold text-background transition-opacity hover:opacity-90"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Try again
        </button>
      </div>
    </div>
  );
}

/**
 * Pre-launch lock (services/prelaunch.ts): while the API is locked, a browser that hasn't entered the
 * access code on /access never sees the app (login included) and goes to the waitlist. The API
 * refuses such a browser anyway; this only spares it an error screen. If the check itself fails
 * (offline, API down) the app renders as before and SessionBootstrap reports the problem.
 */
function PrelaunchGate({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const [state, setState] = useState<'checking' | 'open' | 'locked'>('checking');
  useEffect(() => {
    let cancelled = false;
    getPrelaunchStatus()
      .then((s) => { if (!cancelled) setState(s.locked && !s.unlocked ? 'locked' : 'open'); })
      .catch(() => { if (!cancelled) setState('open'); });
    return () => { cancelled = true; };
  }, []);
  if (state === 'checking') return <RouteSkeleton pathname={location.pathname} />;
  if (state === 'locked') return <Navigate to="/waitlist" replace />;
  return <>{children}</>;
}

function ConsumerApp() {
  return (
    <PrelaunchGate>
        <NetworkManager />
        <ToastContainer />
        <SessionBootstrap>
          <div className="min-h-screen">
            <ReloadOnReconnect>
            <Routes>
              <Route path="/login" element={<Login />} />
              <Route path="/consent" element={<ProtectedRoute><ConsentFlow /></ProtectedRoute>} />
              <Route path="/consent/callback" element={<ProtectedRoute><ConsentFlow /></ProtectedRoute>} />
              <Route path="/digilocker/callback" element={<ProtectedRoute><DigilockerCallback /></ProtectedRoute>} />
              <Route path="/dashboard" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
              <Route path="/asset/:id" element={<ProtectedRoute><AssetDetail /></ProtectedRoute>} />
              <Route path="/broker/:id" element={<ProtectedRoute><BrokerPortfolio /></ProtectedRoute>} />
              <Route path="/estate" element={<ProtectedRoute><EstateFiling /></ProtectedRoute>} />
              <Route path="/report" element={<ProtectedRoute><Report /></ProtectedRoute>} />
              <Route path="/profile" element={<ProtectedRoute><Profile /></ProtectedRoute>} />
              <Route path="/settings" element={<ProtectedRoute><Settings /></ProtectedRoute>} />
              <Route path="/settings/2fa" element={<ProtectedRoute><TwoFactorSettings /></ProtectedRoute>} />
              <Route path="/settings/2fa/totp" element={<ProtectedRoute><TOTPSetup /></ProtectedRoute>} />
              <Route path="/settings/2fa/email" element={<ProtectedRoute><EmailSetup /></ProtectedRoute>} />
              <Route path="/help" element={<ProtectedRoute><Help /></ProtectedRoute>} />
              <Route path="/unclaimed" element={<ProtectedRoute><UnclaimedAssets /></ProtectedRoute>} />
              <Route path="/nominee" element={<ProtectedRoute><NomineeUpdatePage /></ProtectedRoute>} />
              <Route path="/nominee/update" element={<ProtectedRoute><NomineeUpdatePage /></ProtectedRoute>} />
              <Route path="/family/join" element={<ProtectedRoute><FamilyJoinPage /></ProtectedRoute>} />
              <Route path="/pricing" element={<ProtectedRoute><PricingPage /></ProtectedRoute>} />
              <Route path="/billing" element={<ProtectedRoute><BillingDashboard /></ProtectedRoute>} />
              <Route path="/insurance/gap" element={<ProtectedRoute><InsuranceGapFinder /></ProtectedRoute>} />
              <Route path="/loan/eligibility" element={<ProtectedRoute><LoanEligibility /></ProtectedRoute>} />
              <Route path="/ancestral" element={<ProtectedRoute><AncestralSearchPage /></ProtectedRoute>} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
            </ReloadOnReconnect>
          </div>
        </SessionBootstrap>
    </PrelaunchGate>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <ScrollToTop />
        <Routes>
          {/* Public pages: no session check, so they show even when the API is unreachable */}
          <Route path="/" element={<PublicRoute page={Landing} />} />
          <Route path="/privacy" element={<PublicRoute page={PrivacyPolicy} />} />
          <Route path="/terms" element={<PublicRoute page={Terms} />} />
          <Route path="/waitlist" element={<PublicRoute page={Waitlist} />} />
          <Route path="/access" element={<Access />} />
          <Route path="/console/*" element={<Suspense fallback={<PageLoader message="Loading console…" fullPage />}><ConsoleApp /></Suspense>} />
          <Route path="*" element={<ConsumerApp />} />
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  );
}

