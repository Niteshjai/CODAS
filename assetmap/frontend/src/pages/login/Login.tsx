import { useState, useRef, useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { initiatePhone, verifyPhone, devLogin, registerPan, registerAadhaar, verifyAadhaarOtp, confirmRegistration, initiateEmail, verifyEmail, logout as logoutRequest, type IdentityData } from '../../services/auth';
import { useAssetStore } from '../../store/assetStore';
import { postLoginPath } from '../../utils/postLoginRedirect';
import TwoFactorChallenge from '../../components/auth/TwoFactorChallenge';
import { AlertCircle, ArrowLeft, Check, ChevronDown, Fingerprint, Lock, Mail, Search, User } from 'lucide-react';
import { DashboardPreview } from '../landing/Landing';
import { Logo, accent, arrow, muted, primaryBtn } from '../landing/site';

// ═══════════════════════════════════════════════════════════════
// Country Data
// ═══════════════════════════════════════════════════════════════
const COUNTRIES = [
  { code: '+91', iso: 'in', name: 'India', localName: 'भारत', maxLen: 10 },
  { code: '+1', iso: 'us', name: 'United States', localName: 'United States', maxLen: 10 },
  { code: '+44', iso: 'gb', name: 'United Kingdom', localName: 'United Kingdom', maxLen: 11 },
  { code: '+971', iso: 'ae', name: 'UAE', localName: 'الإمارات العربية المتحدة', maxLen: 9 },
  { code: '+65', iso: 'sg', name: 'Singapore', localName: 'Singapore', maxLen: 8 },
  { code: '+61', iso: 'au', name: 'Australia', localName: 'Australia', maxLen: 9 },
  { code: '+81', iso: 'jp', name: 'Japan', localName: '日本', maxLen: 11 },
  { code: '+49', iso: 'de', name: 'Germany', localName: 'Deutschland', maxLen: 11 },
  { code: '+33', iso: 'fr', name: 'France', localName: 'France', maxLen: 9 },
  { code: '+86', iso: 'cn', name: 'China', localName: '中国', maxLen: 11 },
  { code: '+82', iso: 'kr', name: 'South Korea', localName: '대한민국', maxLen: 11 },
  { code: '+55', iso: 'br', name: 'Brazil', localName: 'Brasil', maxLen: 11 },
  { code: '+7', iso: 'ru', name: 'Russia', localName: 'Россия', maxLen: 10 },
  { code: '+234', iso: 'ng', name: 'Nigeria', localName: 'Nigeria', maxLen: 10 },
  { code: '+977', iso: 'np', name: 'Nepal', localName: 'नेपाल', maxLen: 10 },
  { code: '+31', iso: 'nl', name: 'Netherlands', localName: 'Nederland', maxLen: 9 },
  { code: '+687', iso: 'nc', name: 'New Caledonia', localName: 'Nouvelle-Calédonie', maxLen: 6 },
  { code: '+64', iso: 'nz', name: 'New Zealand', localName: 'New Zealand', maxLen: 9 },
  { code: '+505', iso: 'ni', name: 'Nicaragua', localName: 'Nicaragua', maxLen: 8 },
];

const OTP_LENGTH = 6;
const OTP_TIMER_SECONDS = 60;
const MAX_RESENDS = 3;

const REGISTRATION_STEPS = 5;

// Shared styles: the same colours and shapes as the landing page (pages/landing/site.tsx)
const field =
  'h-12 w-full rounded-xl border border-black/10 bg-white px-4 text-[15px] font-medium text-[#0f1a14] outline-none transition placeholder:font-normal placeholder:text-[#8a9790] focus:border-[#059669] focus:ring-4 focus:ring-[#059669]/15 dark:border-white/15 dark:bg-white/5 dark:text-white dark:placeholder:text-[#7f8e87]';
const fieldLabel = 'mb-1.5 block text-[13.5px] font-medium';
const submitBtn = `${primaryBtn} w-full disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none`;
const quietBtn = `w-full rounded-full py-3 text-[14px] font-semibold transition hover:bg-black/5 disabled:opacity-50 dark:hover:bg-white/10 ${muted}`;

const ErrorBanner = ({ message }: { message: string }) => (
  <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-200 bg-red-50 p-3 text-[14px] font-medium text-red-700 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-300">
    <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <span>{message}</span>
  </div>
);

/** Title of a step, with the "Step n of 5" progress line during registration. */
function StepHeader({ step, title, children }: { step?: number; title: string; children: React.ReactNode }) {
  return (
    <div>
      {step !== undefined && (
        <div className="mb-6">
          <p className={`text-[12.5px] font-semibold uppercase tracking-[0.14em] ${accent}`}>Step {step} of {REGISTRATION_STEPS}</p>
          <div className="mt-2 flex gap-1.5" aria-hidden="true">
            {Array.from({ length: REGISTRATION_STEPS }, (_, i) => (
              <span key={i} className={`h-1 flex-1 rounded-full ${i < step ? 'bg-[#059669]' : 'bg-black/10 dark:bg-white/10'}`} />
            ))}
          </div>
        </div>
      )}
      <h1 className="font-headline-md text-[26px] font-bold leading-tight tracking-tight">{title}</h1>
      <p className={`mt-2 text-[15px] leading-relaxed ${muted}`}>{children}</p>
    </div>
  );
}

/** Six one-digit boxes. Typing moves forward, Backspace moves back, a pasted or autofilled code fills them all. */
function OtpBoxes({ idPrefix, label, digits, setDigits, onComplete }: {
  idPrefix: string;
  label: string;
  digits: string[];
  setDigits: (digits: string[]) => void;
  onComplete?: (code: string) => void;
}) {
  const focus = (i: number) => document.getElementById(`${idPrefix}-${i}`)?.focus();
  const fill = (from: number, text: string) => {
    const next = [...digits];
    text.split('').slice(0, digits.length - from).forEach((d, k) => { next[from + k] = d; });
    setDigits(next);
    const empty = next.findIndex((d) => d === '');
    focus(empty >= 0 ? empty : digits.length - 1);
    if (empty < 0) onComplete?.(next.join(''));
  };
  return (
    <div
      role="group"
      aria-label={label}
      className="flex justify-between gap-2"
      onPaste={(e) => {
        e.preventDefault();
        const text = e.clipboardData.getData('text').replace(/\D/g, '');
        if (text) fill(0, text);
      }}
    >
      {digits.map((digit, i) => (
        <input
          key={i}
          id={`${idPrefix}-${i}`}
          type="text"
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          aria-label={`Digit ${i + 1} of ${digits.length}`}
          value={digit}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            const typed = e.target.value.replace(/\D/g, '');
            if (typed.length >= digits.length) return fill(0, typed);
            const text = typed.slice(-1);
            const next = [...digits];
            next[i] = text;
            setDigits(next);
            if (text && i < digits.length - 1) focus(i + 1);
            if (text && next.every((d) => d !== '')) onComplete?.(next.join(''));
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !digit && i > 0) {
              const next = [...digits];
              next[i - 1] = '';
              setDigits(next);
              focus(i - 1);
            }
            if (e.key === 'ArrowLeft' && i > 0) focus(i - 1);
            if (e.key === 'ArrowRight' && i < digits.length - 1) focus(i + 1);
          }}
          className={`h-13 w-full min-w-0 rounded-xl border text-center text-[20px] font-bold outline-none transition focus:border-[#059669] focus:ring-4 focus:ring-[#059669]/15 ${
            digit
              ? 'border-[#059669]/60 bg-[#ecfdf5] text-[#047857] dark:bg-[#064e3b]/40 dark:text-[#6ee7b7]'
              : 'border-black/10 bg-white dark:border-white/15 dark:bg-white/5'
          }`}
        />
      ))}
    </div>
  );
}

const LEGACY_SENSITIVE_LOGIN_KEYS = [
  'login_phone', 'login_regToken', 'login_aadhaar', 'login_email',
  'login_pan', 'login_pan_name', 'login_pan_dob_year', 'login_pan_dob_month', 'login_pan_dob_day',
  'login_2fa_token', 'login_2fa_method',
];

function clearLoginStorage() {
  Object.keys(sessionStorage)
    .filter((key) => key.startsWith('login_'))
    .forEach((key) => sessionStorage.removeItem(key));
}

export default function Onboarding() {
  const navigate = useNavigate();
  const setUser = useAssetStore((s) => s.setUser);
  const isAuthenticated = useAssetStore((s) => s.isAuthenticated);

  // ── State ──
  const [step, setStep] = useState<'phone' | 'otp' | 'pan' | 'aadhaar' | 'aadhaar_otp' | 'identity' | 'email' | '2fa' | 'success'>(() => {
    if (isAuthenticated) return 'success';
    // Only the phone-OTP step can resume after a reload: later steps depend on identity data
    // (Aadhaar, PAN, DOB, tokens) that is deliberately kept in memory only.
    return sessionStorage.getItem('login_step') === 'otp' && sessionStorage.getItem('login_txId') ? 'otp' : 'phone';
  });
  const [redirectPath, setRedirectPath] = useState('/dashboard');
  const [selectedCountry, setSelectedCountry] = useState(() => {
    const stored = sessionStorage.getItem('login_country');
    return stored ? JSON.parse(stored) : COUNTRIES[0];
  });
  const [phoneNumber, setPhoneNumber] = useState('');
  const [phoneError, setPhoneError] = useState('');

  const validatePhone = (number: string, code: string): string | null => {
    if (!number) return 'Phone number is required.';
    if (code === '+91') {
      if (number.length !== 10) return 'Please enter a valid 10-digit mobile number.';
      if (!/^[6-9]/.test(number)) return 'Indian mobile numbers must start with 6, 7, 8, or 9.';
    } else {
      const maxLen = COUNTRIES.find(c => c.code === code)?.maxLen || 10;
      if (number.length < Math.min(maxLen, 7)) return 'Please enter a valid mobile number.';
    }
    return null;
  };
  const [authChannel, setAuthChannel] = useState<'sms' | 'whatsapp'>('sms');
  const [otpDigits, setOtpDigits] = useState<string[]>(Array(OTP_LENGTH).fill(''));
  const [transactionId, setTransactionId] = useState(() => sessionStorage.getItem('login_txId') || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [, setMessage] = useState('');

  // Registration state
  const [registrationToken, setRegistrationToken] = useState('');
  const [aadhaarNumber, setAadhaarNumber] = useState('');
  const [aadhaarReferenceId, setAadhaarReferenceId] = useState('');
  const [aadhaarOtpDigits, setAadhaarOtpDigits] = useState<string[]>(Array(OTP_LENGTH).fill(''));
  const [identityData, setIdentityData] = useState<IdentityData | null>(null);

  // PAN state
  const [panNumber, setPanNumber] = useState('');
  const [panDobYear, setPanDobYear] = useState('');
  const [panDobMonth, setPanDobMonth] = useState('');
  const [panDobDay, setPanDobDay] = useState('');
  const [panName, setPanName] = useState('');
  const [panConsent, setPanConsent] = useState(false);

  // Email state
  const [emailAddress, setEmailAddress] = useState('');
  const [emailOtpActive, setEmailOtpActive] = useState(false);
  const [emailOtpDigits, setEmailOtpDigits] = useState<string[]>(Array(OTP_LENGTH).fill(''));

  // 2FA state
  const [twoFactorPendingToken, setTwoFactorPendingToken] = useState('');
  const [twoFactorMethod, setTwoFactorMethod] = useState('totp');

  // Country dropdown
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [countrySearch, setCountrySearch] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);

  // OTP timer
  const [timeLeft, setTimeLeft] = useState(() => {
    const ts = sessionStorage.getItem('login_otp_timestamp');
    if (ts) {
      const elapsed = Math.floor((Date.now() - parseInt(ts, 10)) / 1000);
      const rem = OTP_TIMER_SECONDS - elapsed;
      if (rem > 0) return rem;
    }
    const step = sessionStorage.getItem('login_step');
    if (step === 'otp') {
      sessionStorage.setItem('login_otp_timestamp', Date.now().toString());
      return OTP_TIMER_SECONDS;
    }
    return OTP_TIMER_SECONDS;
  });
  const [timerActive, setTimerActive] = useState(() => {
    const ts = sessionStorage.getItem('login_otp_timestamp');
    if (ts) {
      const elapsed = Math.floor((Date.now() - parseInt(ts, 10)) / 1000);
      if (elapsed < OTP_TIMER_SECONDS) return true;
    }
    const step = sessionStorage.getItem('login_step');
    if (step === 'otp') return true;
    return false;
  });
  const [resendCount, setResendCount] = useState(0);

  const focusFirstOtpBox = () => document.getElementById('login-otp-0')?.focus();

  // ── Derived ──
  
  const isOtpComplete = otpDigits.every((d) => d !== '');
  const filteredCountries = COUNTRIES.filter(
    (c) =>
      c.name.toLowerCase().includes(countrySearch.toLowerCase()) ||
      c.code.includes(countrySearch)
  );

  // ── Close dropdown on outside click ──
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // ── OTP Countdown Timer ──
  useEffect(() => {
    if (!timerActive || timeLeft <= 0) {
      if (timeLeft <= 0) setTimerActive(false);
      return;
    }
    const interval = setInterval(() => setTimeLeft((t) => t - 1), 1000);
    return () => clearInterval(interval);
  }, [timerActive, timeLeft]);

  const logout = useAssetStore((s) => s.logout);

  // ── Redirect or Logout if already authenticated ──
  useEffect(() => {
    if (isAuthenticated) {
      if (step === 'success') {
        // They just successfully logged in during this flow, let them through
        const timer = setTimeout(() => navigate(redirectPath), 1500);
        return () => clearTimeout(timer);
      } else {
        // They were authenticated (e.g. from an old cookie) but they refreshed the login page.
        // Force a logout so they have to go through the OTP flow again.
        logout();
        // Also end the server session (through the API client, so it reaches the API host)
        logoutRequest().catch(() => { });
      }
    }
  }, [isAuthenticated, step, navigate, logout, redirectPath]);

  // ── Persist State ──
  // Only non-identifying flow state (step, OTP transaction id, country, timer) is persisted.
  // Identity data and auth tokens stay in memory so an abandoned login leaves nothing behind.
  useEffect(() => {
    if (step === 'success') {
      clearLoginStorage();
    } else {
      sessionStorage.setItem('login_step', step);
    }
  }, [step]);

  useEffect(() => {
    // Purge keys written by older builds that persisted identity data
    LEGACY_SENSITIVE_LOGIN_KEYS.forEach((key) => sessionStorage.removeItem(key));
    // Leaving the page abandons the flow (a reload does not unmount, so it can still resume)
    return clearLoginStorage;
  }, []);

  useEffect(() => { sessionStorage.setItem('login_txId', transactionId); }, [transactionId]);
  useEffect(() => { sessionStorage.setItem('login_country', JSON.stringify(selectedCountry)); }, [selectedCountry]);

  // ── Handlers ──
  async function handleSendOtp(e?: React.FormEvent, channel: 'sms' | 'whatsapp' = 'sms') {
    e?.preventDefault();
    setError('');
    
    const digits = phoneNumber.replace(/\D/g, '');
    const validationError = validatePhone(digits, selectedCountry.code);
    if (validationError) {
      setPhoneError(validationError);
      return;
    }

    setLoading(true);

    try {
      const digits = phoneNumber.replace(/\D/g, '');
      const result = await initiatePhone(selectedCountry.code, digits, channel);
      setTransactionId(result.transactionId);
      setAuthChannel(channel);
      setMessage(result.message);
      setStep('otp');
      setOtpDigits(Array(OTP_LENGTH).fill(''));
      setTimeLeft(OTP_TIMER_SECONDS);
      setTimerActive(true);
      sessionStorage.setItem('login_otp_timestamp', Date.now().toString());
      // Focus first OTP box after transition
      setTimeout(focusFirstOtpBox, 100);
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Failed to send OTP. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  const [isVerifying, setIsVerifying] = useState(false);

  // `code` comes from the boxes when the last digit goes in: state has not updated yet at that point
  async function handleVerifyOtp(code?: string) {
    const otp = code ?? otpDigits.join('');
    if (otp.length !== OTP_LENGTH) return;
    setError('');
    setLoading(true);
    setIsVerifying(true);

    try {
      const result = await verifyPhone(transactionId, otp);
      setTimerActive(false);

      if (result.isRegistered) {
        if (result.twoFactorRequired) {
          setTwoFactorPendingToken(result.pendingSessionToken!);
          setTwoFactorMethod(result.method || 'totp');
          setStep('2fa');
        } else if (result.user) {
          // ── Registered user → login directly ──
          setRedirectPath(postLoginPath());
          setUser(result.user);
          setStep('success');
        }
      } else {
        // ── New user → go to PAN step first ──
        setRegistrationToken(result.registrationToken || '');
        setStep('pan');
      }
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'OTP verification failed.');
      // Clear OTP on failure
      setOtpDigits(Array(OTP_LENGTH).fill(''));
      setTimeout(focusFirstOtpBox, 50);
    } finally {
      setLoading(false);
      setIsVerifying(false);
    }
  }

  const isPanValid = /^[A-Z]{5}\d{4}[A-Z]$/.test(panNumber.toUpperCase());
  const isPanDobValid = panDobYear !== '' && panDobMonth !== '' && panDobDay !== '';
  const isPanNameValid = panName.trim().length >= 2;
  const isPanStepValid = isPanValid && isPanDobValid && isPanNameValid && panConsent;

  async function handlePanSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isPanValid) {
      setError('Please enter a valid PAN number (e.g. ABCDE1234F).');
      return;
    }
    if (!isPanDobValid) {
      setError('Please enter your date of birth as per PAN.');
      return;
    }
    if (!isPanNameValid) {
      setError('Please enter your name as it appears on your PAN card.');
      return;
    }
    if (!panConsent) {
      setError('Please provide consent to verify your PAN details.');
      return;
    }
    setError('');
    setLoading(true);

    try {
      const dob = `${panDobYear}-${panDobMonth.padStart(2, '0')}-${panDobDay.padStart(2, '0')}`;
      await registerPan(registrationToken, panNumber.toUpperCase(), panName, dob);
      
      setStep('aadhaar');
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Failed to save PAN details.');
    } finally {
      setLoading(false);
    }
  }

  async function handleAadhaarSubmit(e: React.FormEvent) {
    e.preventDefault();
    const clean = aadhaarNumber.replace(/\s/g, '');
    if (clean.length !== 12) {
      setError('Please enter a valid 12-digit Aadhaar number.');
      return;
    }
    setError('');
    setLoading(true);

    try {
      const result = await registerAadhaar(registrationToken, clean);
      setAadhaarReferenceId(result.referenceId);
      setStep('aadhaar_otp');
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Aadhaar verification failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyAadhaarOtp(e: React.FormEvent) {
    e.preventDefault();
    const otp = aadhaarOtpDigits.join('');
    if (otp.length !== OTP_LENGTH) {
      setError('Please enter all 6 digits of the OTP.');
      return;
    }
    setError('');
    setLoading(true);

    try {
      const result = await verifyAadhaarOtp(registrationToken, aadhaarReferenceId, otp);
      setIdentityData(result.identity);
      setStep('identity');
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Aadhaar OTP verification failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmRegistration() {
    setError('');
    setLoading(true);

    try {
      const result = await confirmRegistration(registrationToken);
      setRedirectPath('/consent');
      setUser(result.user);
      setStep('success');
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Registration failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    if (resendCount >= MAX_RESENDS) {
      setError('Maximum resend attempts reached. Please try again later.');
      return;
    }
    setResendCount((c) => c + 1);
    setError('');
    await handleSendOtp(undefined, authChannel);
  }

  async function handleDevMode() {
    setLoading(true);
    try {
      const result: any = await devLogin();
      if (result.twoFactorRequired) {
        setTwoFactorPendingToken(result.pendingSessionToken!);
        setTwoFactorMethod(result.method || 'totp');
        setStep('2fa');
      } else if (result.user) {
        setRedirectPath(postLoginPath());
        setUser(result.user);
        setStep('success');
      }
    } catch (err: any) {
      console.error("DEV LOGIN ERROR:", err);
      setError(`Dev login failed: ${err.message || JSON.stringify(err)}`);
    } finally {
      setLoading(false);
    }
  }

  async function handleSendEmailOtp(e: React.FormEvent) {
    e.preventDefault();
    if (!emailAddress) return;
    setError('');
    setLoading(true);
    try {
      await initiateEmail(registrationToken, emailAddress);
      setEmailOtpActive(true);
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Failed to send email OTP.');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyEmailOtp() {
    const otp = emailOtpDigits.join('');
    if (otp.length !== OTP_LENGTH) return;
    setError('');
    setLoading(true);
    try {
      await verifyEmail(registrationToken, otp);
      await handleConfirmRegistration();
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Email OTP verification failed.');
      setEmailOtpDigits(Array(OTP_LENGTH).fill(''));
    } finally {
      setLoading(false);
    }
  }

  function formatTimer(seconds: number) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  function goBack() {
    if (step === 'otp') {
      setStep('phone'); setTimerActive(false); setOtpDigits(Array(OTP_LENGTH).fill(''));
    } else if (step === 'pan') {
      setStep('phone'); setPanNumber(''); setPanDobYear(''); setPanDobMonth(''); setPanDobDay('');
    } else if (step === 'aadhaar') {
      setStep('pan'); setAadhaarNumber('');
    } else if (step === 'aadhaar_otp') {
      setStep('aadhaar'); setAadhaarOtpDigits(Array(OTP_LENGTH).fill(''));
    } else if (step === 'identity') {
      setStep('aadhaar'); setIdentityData(null);
    } else if (step === 'email') {
      setStep('identity'); setEmailOtpActive(false); setEmailOtpDigits(Array(OTP_LENGTH).fill(''));
    }
    setError('');
  }
  const canGoBack = step === 'otp' || step === 'pan' || step === 'aadhaar' || step === 'aadhaar_otp' || step === 'identity' || step === 'email';
  const selectClass = `${field} cursor-pointer appearance-none pr-9`;
  const selectArrow = <ChevronDown className={`pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 ${muted}`} aria-hidden="true" />;

  // ═══════════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════════
  return (
    <main className="grid min-h-[100dvh] bg-[#f6f8f7] font-body-md text-[#0f1a14] antialiased lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] dark:bg-[#0a0f0d] dark:text-[#eef3f0]">
      {/* Left: the form */}
      <section className="flex min-h-[100dvh] flex-col">
        <header className="flex items-center justify-between gap-4 px-5 py-5 sm:px-8">
          <Link to="/" aria-label="Codas home"><Logo /></Link>
          {step === 'phone' && (
            <Link to="/" className={`inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-[14px] font-medium transition hover:bg-black/5 dark:hover:bg-white/10 ${muted}`}>
              <ArrowLeft className="size-4" aria-hidden="true" />Back to home
            </Link>
          )}
        </header>

        <div className="flex flex-1 items-center justify-center px-5 py-6 sm:px-8">
          <div className="w-full max-w-[26rem] rounded-[1.75rem] border border-black/5 bg-white p-6 shadow-[0_30px_80px_-40px_rgba(6,78,59,0.35)] sm:p-8 dark:border-white/10 dark:bg-[#121a16]">
            {canGoBack && (
              <button
                type="button"
                onClick={goBack}
                className={`-ml-2 mb-5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[14px] font-medium transition hover:bg-black/5 dark:hover:bg-white/10 ${muted}`}
              >
                <ArrowLeft className="size-4" aria-hidden="true" />Back
              </button>
            )}

            {step === 'phone' && (
              <form className="space-y-6" onSubmit={handleSendOtp} noValidate>
                <StepHeader title="Sign in to Codas">
                  Enter your mobile number and we’ll send you a code. New here? This creates your account too.
                </StepHeader>

                <div
                  className="relative"
                  ref={dropdownRef}
                  onKeyDown={(e) => { if (e.key === 'Escape') setDropdownOpen(false); }}
                >
                  <label className={fieldLabel} htmlFor="phone">Mobile number</label>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      aria-haspopup="listbox"
                      aria-expanded={dropdownOpen}
                      aria-label={`Country code: ${selectedCountry.name} ${selectedCountry.code}`}
                      onClick={() => setDropdownOpen(!dropdownOpen)}
                      className="flex h-12 shrink-0 items-center gap-2 rounded-xl border border-black/10 bg-white px-3 text-[15px] font-medium outline-none transition hover:bg-[#f6f8f7] focus-visible:border-[#059669] focus-visible:ring-4 focus-visible:ring-[#059669]/15 dark:border-white/15 dark:bg-white/5 dark:hover:bg-white/10"
                    >
                      <img src={`https://flagcdn.com/w40/${selectedCountry.iso}.png`} alt="" className="h-4 w-6 rounded-[2px] object-cover ring-1 ring-black/5" />
                      {selectedCountry.code}
                      <ChevronDown className={`size-4 transition-transform ${dropdownOpen ? 'rotate-180' : ''} ${muted}`} aria-hidden="true" />
                    </button>
                    <input
                      className={`${field} min-w-0 flex-1 ${phoneError ? 'border-red-500 focus:border-red-500 focus:ring-red-500/15 dark:border-red-500' : ''}`}
                      id="phone"
                      placeholder="98765 43210"
                      type="tel"
                      inputMode="numeric"
                      autoComplete="tel-national"
                      aria-invalid={!!phoneError}
                      aria-describedby={phoneError ? 'phone-error' : undefined}
                      value={phoneNumber}
                      onChange={(e) => {
                        setPhoneNumber(e.target.value.replace(/\D/g, '').slice(0, selectedCountry.maxLen));
                        if (phoneError) setPhoneError('');
                      }}
                      onBlur={() => {
                        const digits = phoneNumber.replace(/\D/g, '');
                        if (digits.length > 0) {
                          const err = validatePhone(digits, selectedCountry.code);
                          if (err) setPhoneError(err);
                        }
                      }}
                    />
                  </div>

                  {dropdownOpen && (
                    <div className="absolute left-0 top-full z-50 mt-2 w-full overflow-hidden rounded-2xl border border-black/10 bg-white shadow-[0_20px_50px_-20px_rgba(6,40,30,0.45)] dark:border-white/10 dark:bg-[#18221d]">
                      <div className="relative border-b border-black/5 dark:border-white/10">
                        <Search className={`pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 ${muted}`} aria-hidden="true" />
                        <input
                          type="text"
                          value={countrySearch}
                          onChange={(e) => setCountrySearch(e.target.value)}
                          className="h-12 w-full bg-transparent pl-11 pr-4 text-[15px] outline-none placeholder:text-[#8a9790]"
                          autoFocus
                          aria-label="Search country"
                          placeholder="Search country"
                        />
                      </div>
                      <ul role="listbox" aria-label="Country code" className="max-h-[14rem] overflow-y-auto p-1.5">
                        {filteredCountries.map((c) => (
                          <li key={c.code} role="option" aria-selected={selectedCountry.code === c.code}>
                            <button
                              type="button"
                              onClick={() => { setSelectedCountry(c); setDropdownOpen(false); setCountrySearch(''); setPhoneNumber(''); setPhoneError(''); }}
                              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition hover:bg-black/5 dark:hover:bg-white/10 ${selectedCountry.code === c.code ? 'bg-[#ecfdf5] dark:bg-[#064e3b]/40' : ''}`}
                            >
                              <img src={`https://flagcdn.com/w40/${c.iso}.png`} alt="" className="h-4 w-6 shrink-0 rounded-[2px] object-cover ring-1 ring-black/5" />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-[15px] font-medium">{c.name}</span>
                                {c.localName !== c.name && <span className={`block truncate text-[12.5px] ${muted}`}>{c.localName}</span>}
                              </span>
                              <span className={`shrink-0 text-[14px] font-medium tabular-nums ${muted}`}>{c.code}</span>
                            </button>
                          </li>
                        ))}
                        {filteredCountries.length === 0 && <li className={`px-3 py-3 text-[14px] ${muted}`}>No country matches.</li>}
                      </ul>
                    </div>
                  )}

                  {phoneError && (
                    <p id="phone-error" className="mt-2 flex items-center gap-1.5 text-[13.5px] font-medium text-red-600 dark:text-red-400">
                      <AlertCircle className="size-4 shrink-0" aria-hidden="true" />{phoneError}
                    </p>
                  )}
                </div>

                {error && <ErrorBanner message={error} />}

                <button className={submitBtn} type="submit" disabled={loading || phoneNumber.replace(/\D/g, '').length === 0}>
                  {loading ? 'Sending code…' : <>Continue{arrow}</>}
                </button>

                <p className={`flex items-center justify-center gap-2 text-[13px] ${muted}`}>
                  <Lock className="size-3.5 shrink-0" aria-hidden="true" />We never ask for your bank passwords.
                </p>

                <button type="button" onClick={handleDevMode} disabled={loading} className={`mx-auto block text-[12.5px] underline-offset-4 hover:underline ${muted}`}>
                  Quick login (dev mode)
                </button>
              </form>
            )}

            {step === 'otp' && (
              <div className="space-y-6">
                <StepHeader title="Enter the code">
                  We sent a 6-digit code to{' '}
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-semibold text-[#0f1a14] dark:text-white">
                    {authChannel === 'whatsapp' && (
                      <img src="https://upload.wikimedia.org/wikipedia/commons/6/6b/WhatsApp.svg" alt="WhatsApp" className="size-4" />
                    )}
                    {selectedCountry.code} {phoneNumber}
                  </span>
                </StepHeader>

                <div className="space-y-3">
                  <OtpBoxes idPrefix="login-otp" label="6-digit code" digits={otpDigits} setDigits={setOtpDigits} onComplete={(code) => handleVerifyOtp(code)} />
                  <div className="flex min-h-5 items-center justify-center text-[13.5px]">
                    {timerActive && timeLeft > 0 ? (
                      <span className={muted}>
                        Code expires in <span className={`font-semibold tabular-nums ${accent}`}>{formatTimer(timeLeft)}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={handleResend}
                        disabled={loading || resendCount >= MAX_RESENDS}
                        className={`font-semibold underline-offset-4 hover:underline disabled:opacity-50 ${accent}`}
                      >
                        Resend code {resendCount > 0 && `(${MAX_RESENDS - resendCount} left)`}
                      </button>
                    )}
                  </div>
                </div>

                {error && <ErrorBanner message={error} />}

                <div className="space-y-2">
                  <button type="button" onClick={() => handleVerifyOtp()} disabled={loading || !isOtpComplete} className={submitBtn}>
                    {isVerifying ? 'Verifying…' : 'Verify'}
                  </button>
                  {authChannel === 'sms' && (
                    <button type="button" onClick={(e) => handleSendOtp(e, 'whatsapp')} disabled={loading} className={`${quietBtn} flex items-center justify-center gap-2`}>
                      <img src="https://upload.wikimedia.org/wikipedia/commons/6/6b/WhatsApp.svg" alt="" className="size-4" />
                      Send the code on WhatsApp instead
                    </button>
                  )}
                </div>
              </div>
            )}

            {step === '2fa' && (
              <TwoFactorChallenge
                pendingSessionToken={twoFactorPendingToken}
                defaultMethod={twoFactorMethod}
                onSuccess={(user) => {
                  setRedirectPath(postLoginPath());
                  setUser(user);
                  setStep('success');
                }}
                onCancel={() => {
                  setStep('phone');
                  setTwoFactorPendingToken('');
                  setOtpDigits(Array(OTP_LENGTH).fill(''));
                  setTimerActive(false);
                }}
              />
            )}

            {step === 'pan' && (
              <form onSubmit={handlePanSubmit} className="space-y-6">
                <StepHeader step={1} title="Verify your PAN">
                  Enter your details exactly as they appear on your PAN card.
                </StepHeader>

                <div className="space-y-4">
                  <div>
                    <label className={fieldLabel} htmlFor="pan-name">Name <span className={`font-normal ${muted}`}>(as on PAN)</span></label>
                    <input
                      id="pan-name"
                      type="text"
                      value={panName}
                      onChange={(e) => { setPanName(e.target.value); setError(''); }}
                      placeholder="Arjun Sharma"
                      className={`${field} uppercase placeholder:normal-case`}
                      autoComplete="off"
                      required
                    />
                  </div>

                  <div>
                    <label className={fieldLabel} htmlFor="pan-input">PAN</label>
                    <input
                      id="pan-input"
                      type="text"
                      value={panNumber}
                      onChange={(e) => setPanNumber(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))}
                      placeholder="ABCDE1234F"
                      maxLength={10}
                      className={`${field} uppercase tracking-[0.15em] placeholder:tracking-normal`}
                      autoComplete="off"
                      required
                    />
                  </div>

                  <fieldset>
                    <legend className={fieldLabel}>Date of birth <span className={`font-normal ${muted}`}>(as on PAN)</span></legend>
                    <div className="grid grid-cols-[1fr_1.15fr_1.25fr] gap-2">
                      <div className="relative">
                        <select aria-label="Day" value={panDobDay} onChange={(e) => setPanDobDay(e.target.value)} className={selectClass}>
                          <option value="" disabled>Day</option>
                          {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                            <option key={d} value={String(d)}>{String(d).padStart(2, '0')}</option>
                          ))}
                        </select>
                        {selectArrow}
                      </div>
                      <div className="relative">
                        <select aria-label="Month" value={panDobMonth} onChange={(e) => setPanDobMonth(e.target.value)} className={selectClass}>
                          <option value="" disabled>Month</option>
                          {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((m, i) => (
                            <option key={m} value={String(i + 1)}>{m}</option>
                          ))}
                        </select>
                        {selectArrow}
                      </div>
                      <div className="relative">
                        <select aria-label="Year" value={panDobYear} onChange={(e) => setPanDobYear(e.target.value)} className={selectClass}>
                          <option value="" disabled>Year</option>
                          {Array.from({ length: 80 }, (_, i) => new Date().getFullYear() - i).map((y) => (
                            <option key={y} value={String(y)}>{y}</option>
                          ))}
                        </select>
                        {selectArrow}
                      </div>
                    </div>
                  </fieldset>
                </div>

                <label htmlFor="pan-consent" className={`flex cursor-pointer select-none items-start gap-3 rounded-xl bg-[#f6f8f7] p-3.5 text-[12.5px] leading-relaxed dark:bg-white/5 ${muted}`}>
                  <input
                    type="checkbox"
                    id="pan-consent"
                    checked={panConsent}
                    onChange={(e) => setPanConsent(e.target.checked)}
                    className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[#059669]"
                    required
                  />
                  I hereby give my consent to verify my PAN details with the Income Tax Department database for the purpose of identity verification and fetching my financial assets.
                </label>

                {error && <ErrorBanner message={error} />}

                <button type="submit" disabled={loading || !isPanStepValid} className={submitBtn}>
                  {loading ? 'Saving…' : <>Continue{arrow}</>}
                </button>
              </form>
            )}

            {step === 'aadhaar' && (
              <form onSubmit={handleAadhaarSubmit} className="space-y-6">
                <StepHeader step={2} title="Verify with Aadhaar">
                  Enter your 12-digit Aadhaar number. We’ll send a code to the mobile number linked to it.
                </StepHeader>

                <div>
                  <label className={fieldLabel} htmlFor="aadhaar-number">Aadhaar number</label>
                  <div className="relative">
                    <input
                      id="aadhaar-number"
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      value={aadhaarNumber}
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, '').slice(0, 12);
                        const formatted = val.replace(/(\d{4})/g, '$1 ').trim();
                        setAadhaarNumber(formatted);
                      }}
                      placeholder="0000 0000 0000"
                      className={`${field} pr-11 tracking-[0.2em] tabular-nums`}
                      required
                    />
                    <Fingerprint className={`pointer-events-none absolute right-3.5 top-1/2 size-5 -translate-y-1/2 ${muted}`} aria-hidden="true" />
                  </div>
                  <p className={`mt-2 flex items-center gap-1.5 text-[12.5px] ${muted}`}>
                    <Lock className="size-3.5 shrink-0" aria-hidden="true" />Used only to confirm it’s you. The number itself is never saved.
                  </p>
                </div>

                {error && <ErrorBanner message={error} />}

                <button type="submit" disabled={loading || aadhaarNumber.replace(/\s/g, '').length !== 12} className={submitBtn}>
                  {loading ? 'Sending code…' : <>Send code{arrow}</>}
                </button>
              </form>
            )}

            {step === 'aadhaar_otp' && (
              <form onSubmit={handleVerifyAadhaarOtp} className="space-y-6">
                <StepHeader step={3} title="Enter the Aadhaar code">
                  Enter the 6-digit code sent to the mobile number linked to your Aadhaar.
                </StepHeader>

                <OtpBoxes idPrefix="aadhaar-otp" label="6-digit Aadhaar code" digits={aadhaarOtpDigits} setDigits={setAadhaarOtpDigits} />

                {error && <ErrorBanner message={error} />}

                <button type="submit" disabled={loading || aadhaarOtpDigits.join('').length !== OTP_LENGTH} className={submitBtn}>
                  {loading ? 'Verifying…' : 'Verify'}
                </button>
              </form>
            )}

            {step === 'identity' && identityData && (
              <div className="space-y-6">
                <StepHeader step={4} title="Is this you?">
                  These details came from your Aadhaar. Check that they’re right.
                </StepHeader>

                <div className="rounded-2xl border border-black/5 bg-[#f6f8f7] p-5 dark:border-white/10 dark:bg-white/5">
                  <div className="flex items-center gap-3.5 border-b border-black/5 pb-4 dark:border-white/10">
                    <span className="grid size-11 shrink-0 place-items-center rounded-full bg-[#059669] text-white">
                      <User className="size-5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-[17px] font-semibold">{identityData.name}</p>
                      <p className={`text-[13.5px] ${muted}`}>Aadhaar ending {identityData.aadhaarLast4}</p>
                    </div>
                  </div>
                  <dl className="mt-4 grid grid-cols-2 gap-4 text-[14px]">
                    <div>
                      <dt className={`text-[12.5px] ${muted}`}>Date of birth</dt>
                      <dd className="mt-0.5 font-medium">{identityData.dob}</dd>
                    </div>
                    <div>
                      <dt className={`text-[12.5px] ${muted}`}>Nationality</dt>
                      <dd className="mt-0.5 font-medium">{identityData.nationality}</dd>
                    </div>
                    <div className="col-span-2">
                      <dt className={`text-[12.5px] ${muted}`}>Father’s name</dt>
                      <dd className="mt-0.5 font-medium">{identityData.fathersName}</dd>
                    </div>
                  </dl>
                </div>

                {error && <ErrorBanner message={error} />}

                <button type="button" onClick={() => { setStep('email'); setError(''); }} disabled={loading} className={submitBtn}>
                  <Check className="size-4" aria-hidden="true" />Yes, this is me
                </button>
              </div>
            )}

            {step === 'email' && (
              <div className="space-y-6">
                <StepHeader step={5} title="Add your email">
                  Optional. We’ll use it for account alerts and security notices. You can also add it later.
                </StepHeader>

                {!emailOtpActive ? (
                  <form onSubmit={handleSendEmailOtp} className="space-y-6">
                    <div>
                      <label className={fieldLabel} htmlFor="email-address">Email address</label>
                      <div className="relative">
                        <input
                          id="email-address"
                          type="email"
                          autoComplete="email"
                          value={emailAddress}
                          onChange={(e) => setEmailAddress(e.target.value)}
                          placeholder="name@example.com"
                          className={`${field} pr-11`}
                        />
                        <Mail className={`pointer-events-none absolute right-3.5 top-1/2 size-5 -translate-y-1/2 ${muted}`} aria-hidden="true" />
                      </div>
                    </div>

                    {error && <ErrorBanner message={error} />}

                    <div className="space-y-2">
                      <button type="submit" disabled={loading || !emailAddress.includes('@')} className={submitBtn}>
                        {loading ? 'Sending code…' : <>Send code{arrow}</>}
                      </button>
                      <button type="button" onClick={handleConfirmRegistration} disabled={loading} className={quietBtn}>
                        Skip for now
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-6">
                    <p className={`text-[14.5px] ${muted}`}>
                      We sent a code to <span className="font-semibold text-[#0f1a14] dark:text-white">{emailAddress}</span>
                    </p>

                    <OtpBoxes idPrefix="email-otp" label="6-digit email code" digits={emailOtpDigits} setDigits={setEmailOtpDigits} />

                    {error && <ErrorBanner message={error} />}

                    <div className="space-y-2">
                      <button type="button" onClick={handleVerifyEmailOtp} disabled={loading || emailOtpDigits.some((d) => !d)} className={submitBtn}>
                        {loading ? 'Verifying…' : 'Verify and finish'}
                      </button>
                      <button type="button" onClick={() => setEmailOtpActive(false)} disabled={loading} className={quietBtn}>
                        Use a different email
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {step === 'success' && (
              <div className="py-10 text-center" role="status">
                <span className="mx-auto grid size-20 place-items-center rounded-full bg-[#ecfdf5] text-[#059669] dark:bg-[#064e3b]/50 dark:text-[#34d399]">
                  <Check className="size-10" strokeWidth={2.5} aria-hidden="true" />
                </span>
                <h1 className="font-headline-md mt-6 text-[26px] font-bold tracking-tight">You’re in</h1>
                <p className={`mt-2 text-[15px] ${muted}`}>Opening Codas…</p>
              </div>
            )}
          </div>
        </div>

        <footer className={`flex flex-wrap items-center justify-center gap-x-5 gap-y-1 px-5 py-6 text-[13px] ${muted}`}>
          <span>© {new Date().getFullYear()} Codas</span>
          <Link className="underline-offset-4 hover:underline" to="/privacy">Privacy policy</Link>
          <Link className="underline-offset-4 hover:underline" to="/terms">Terms of use</Link>
        </footer>
      </section>

      {/* Right: what Codas is, with the landing page's sample dashboard */}
      <aside className="relative hidden bg-[#0b1f17] text-white lg:block">
        <div className="sticky top-0 flex h-[100dvh] flex-col items-center justify-center overflow-hidden px-10 xl:px-16">
          <div aria-hidden="true" className="landing-grid landing-grid-light pointer-events-none absolute inset-0" />
          <div aria-hidden="true" className="pointer-events-none absolute -right-40 -top-40 size-[36rem] rounded-full bg-[#10b981]/20 blur-3xl" />
          {/* Scaled down on shorter screens so the whole panel stays in view */}
          <div className="relative w-full max-w-[31rem] [@media(max-height:1000px)]:scale-[0.86] [@media(max-height:820px)]:scale-[0.74] [@media(max-height:700px)]:scale-[0.62]">
            <p className="font-headline-xl text-[38px] font-bold leading-[1.08] tracking-[-0.02em] xl:text-[44px]">
              Every asset in your name.{' '}
              <span className="block bg-gradient-to-r from-[#34d399] to-[#22d3ee] bg-clip-text pb-1 text-transparent">One place.</span>
            </p>
            <p className="mt-4 text-[16px] leading-relaxed text-[#c9d8d0]">
              Bank accounts, investments, insurance, land and forgotten money, in one secure dashboard.
            </p>
            {/* The card sets its own text colour: the panel's white would hide it in light mode */}
            <div className="mt-10 text-[#0f1a14] dark:text-[#eef3f0]">
              <DashboardPreview />
            </div>
          </div>
        </div>
      </aside>
    </main>
  );
}
