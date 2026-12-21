import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAssetStore } from '../store/assetStore';
import { ErrorBoundary } from '../errors/ErrorBoundary';
import { getAssetSummary, getFinancialAssets, getLandRecords, getConsents, generateReport, saveBlob, reportErrorMessage, type LandRecord } from '../services/assets';
import { api } from '../services/api';
import { logout } from '../services/auth';
import { getUnclaimedAssets } from '../services/unclaimed';
import { getRecoveryCases } from '../services/recovery';
import SpendDashboard from '../components/spend/SpendDashboard';
import LandPropertyMap, { type LandParcel } from '../components/land/LandPropertyMap';
import NomineeChecker from '../components/nominee/NomineeChecker';
import DormantAccounts from '../components/dormant/DormantAccounts';
import NetWorthContainer from '../components/networth/NetWorthContainer';
import UnclaimedAssets from './UnclaimedAssets';
import WillBuilder from '../components/will/WillBuilder';
import DocumentVault from '../components/documents/DocumentVault';
import FinancialShield from '../components/FinancialShield';
import InsuranceGapFinder from '../components/insurance/InsuranceGapFinder';
import LoanEligibility from '../components/loan/LoanEligibility';
import AncestralSearchPage from '../components/ancestral/AncestralSearchPage';
import GovtBenefits from '../components/benefits/GovtBenefits';
import {
  Search, SlidersHorizontal, Plus, Archive,
  LayoutGrid, Wallet, Shield, PieChart, LineChart, Layers,
  ChevronDown, Settings, LogOut, UserRound, HelpCircle,
  TrendingUp, Building2, Calendar, Menu, Eye, EyeOff, TrendingDown, Crown, FileText, FolderLock, Lock, Users, Landmark,
  MapPinned, HandCoins, PanelLeftClose, PanelLeftOpen, BadgeIndianRupee
} from 'lucide-react';

import { usePlanStore } from '../store/planStore';
import FamilyVaultPage from '../components/family/FamilyVaultPage';
import { toast } from 'sonner';
import advisor1 from '../assets/advisor-1.jpg';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import { ManualAssetCard } from '../components/manual/ManualAssetCard';
import { AddAssetFlow } from '../components/manual/AddAssetFlow';
import { InstitutionLogo } from '../components/InstitutionLogo';
import { KpiSkeleton, OverviewCardsSkeleton, PropertyTabSkeleton } from '../components/loading/AppShellSkeleton';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu';
import { ErrorCard } from '../components/errors/ErrorCard';
import NotificationCenter from '../components/notifications/NotificationCenter';
import AssetScanCard from '../components/agent/AssetScanCard';
import ConsentRenewalBanner from '../components/consent/ConsentRenewalBanner';

/* ═══════════════════════════════════════════════════
   AssetMap Dashboard — Lovable-inspired Design
   Backed by real API data from the AssetMap backend
   ═══════════════════════════════════════════════════ */

type FilterKey = 'all' | 'MANUAL' | 'DEPOSIT' | 'INSURANCE_POLICIES' | 'MUTUAL_FUND' | 'EQUITY' | 'NPS' | 'GSTN' | 'ALTERNATIVE';

const FILTER_META: Record<FilterKey, { label: string; icon: React.ReactNode }> = {
  all: { label: 'All', icon: null },
  MANUAL: { label: 'Manual Assets', icon: <Archive className="size-3" strokeWidth={2} /> },
  DEPOSIT: { label: 'Bank Accounts', icon: <Wallet className="size-3" strokeWidth={2} /> },
  INSURANCE_POLICIES: { label: 'Insurance', icon: <Shield className="size-3" strokeWidth={2} /> },
  MUTUAL_FUND: { label: 'Mutual Funds', icon: <PieChart className="size-3" strokeWidth={2} /> },
  EQUITY: { label: 'Stocks', icon: <LineChart className="size-3" strokeWidth={2} /> },
  NPS: { label: 'NPS', icon: <Layers className="size-3" strokeWidth={2} /> },
  GSTN: { label: 'GSTN', icon: <Layers className="size-3" strokeWidth={2} /> },
  ALTERNATIVE: { label: 'Alternative Funds', icon: <Layers className="size-3" strokeWidth={2} /> },
};


const FI_ICONS: Record<string, React.ReactNode> = {
  DEPOSIT: <Wallet className="size-4" strokeWidth={1.75} />,
  EQUITY: <LineChart className="size-4" strokeWidth={1.75} />,
  MUTUAL_FUND: <PieChart className="size-4" strokeWidth={1.75} />,
  INSURANCE_POLICIES: <Shield className="size-4" strokeWidth={1.75} />,
  NPS: <Layers className="size-4" strokeWidth={1.75} />,
  GSTN: <Layers className="size-4" strokeWidth={1.75} />,
  ALTERNATIVE: <Layers className="size-4" strokeWidth={1.75} />,
};

const FI_COLORS: Record<string, { iconBg: string; tag: string }> = {
  DEPOSIT: { iconBg: 'bg-zinc-900 text-lime-300', tag: 'Primary' },
  EQUITY: { iconBg: 'bg-lime-100 dark:bg-lime-950/40 text-lime-800 dark:text-lime-300', tag: 'Equity' },
  MUTUAL_FUND: { iconBg: 'bg-lime-100 dark:bg-lime-950/40 text-lime-800', tag: 'MF' },
  INSURANCE_POLICIES: { iconBg: 'bg-muted text-zinc-700 dark:text-zinc-300', tag: 'Insurance' },
  NPS: { iconBg: 'bg-teal-100 dark:bg-teal-950/40 text-teal-800', tag: 'NPS' },
  GSTN: { iconBg: 'bg-red-100 dark:bg-red-950/40 text-red-800 dark:text-red-300', tag: 'GSTN' },
  ALTERNATIVE: { iconBg: 'bg-lime-400 text-lime-900 dark:text-lime-300', tag: 'Alts' },
};

function fmt(n: number) {
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function formatAbbreviated(n: number) {
  if (n >= 10000000) return `₹${(n / 10000000).toFixed(2)} Cr`;
  if (n >= 100000) return `₹${(n / 100000).toFixed(2)} L`;
  return `₹${n.toLocaleString('en-IN')}`;
}

export default function Dashboard() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    user, summary, assets, manualAssets, landRecords, consents,
    isLoadingAssets, setLoadingAssets, dataConsents,
    netWorthData, dormantData, nomineeData,
    dashboardFilter: filter, setDashboardFilter: setFilter,
    dashboardQuery: query, setDashboardQuery: setQuery
  } = useAssetStore();

  // A user can hold several active consents (each can add data types): any of them can carry land
  const hasLandConsent = consents?.some(c => c.status === 'ACTIVE' && c.fiTypes?.includes('LAND_RECORDS')) || false;

  const tabParam = searchParams.get('tab') as 'overview' | 'discovery' | 'land' | 'unclaimed' | 'benefits' | 'audit' | 'services' | 'analytics' | 'will' | 'family' | 'loan' | 'insurance' | 'ancestral' | 'documents';
  const isValidTab = ['overview', 'discovery', 'land', 'unclaimed', 'benefits', 'audit', 'services', 'analytics', 'will', 'family', 'loan', 'insurance', 'ancestral', 'documents'].includes(tabParam || '');
  const activeTab = isValidTab ? tabParam : 'overview';

  const setActiveTab = (tab: typeof activeTab) => {
    setSearchParams({ tab: tab as string });
  };
  const [showAddManualAsset, setShowAddManualAsset] = useState(false);
  // Govt. Benefits opens the add-asset form on farm land; remounting it afterwards re-runs its check
  const [addAssetCategory, setAddAssetCategory] = useState<string | undefined>(undefined);
  const [benefitsKey, setBenefitsKey] = useState(0);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  // One floating label for the collapsed rail, positioned against the aside so the rail itself can scroll
  const asideRef = useRef<HTMLElement>(null);
  const [railTip, setRailTip] = useState<{ content: React.ReactNode; top: number } | null>(null);
  const [isPrivacyMode, setIsPrivacyMode] = useState(false);
  const hasFetched = useRef(false);
  const { hasFeature, fetchPlanStatus } = usePlanStore();
  // Core-data load failure: shown inline with a retry (not thrown to the app-wide ErrorBoundary)
  const [loadError, setLoadError] = useState<Error | null>(null);

  useEffect(() => {
    fetchPlanStatus();
  }, [fetchPlanStatus]);

  const loadData = useCallback(async () => {
    const store = useAssetStore.getState();
    const needsCoreData = store.assets.length === 0;
    const needsEngagementData = !store.netWorthData;
    const needsUnclaimedData = !store.unclaimedAssets;

    if (needsCoreData) setLoadingAssets(true);
    setLoadError(null);
    try {
      // Start fetching Engagement Data early in parallel if needed
      const backgroundPromise = needsEngagementData ? Promise.all([
        api.get('/engagement/networth/history?period=12m').then(res => (res.data as any).data).catch(() => null),
        api.get('/engagement/dormant').then(res => (res.data as any).data).catch(() => null),
        api.get('/engagement/nominee/status').then(res => (res.data as any).data).catch(() => null)
      ]) : Promise.resolve(null);

      // 1. Fetch Core Data (Blocking) if needed
      if (needsCoreData) {
        const [s, a, l, c] = await Promise.all([
          getAssetSummary(), getFinancialAssets(), getLandRecords(), getConsents()
        ]);
        useAssetStore.setState({ summary: s, assets: a, landRecords: l, consents: c });
      }
      setLoadingAssets(false); // Stop global loading immediately so the core dashboard renders!

      // 2. Resolve Engagement Data in Background (Non-blocking)
      backgroundPromise.then((data) => {
        if (data) {
          const [nw, d, n] = data;
          useAssetStore.setState({ netWorthData: nw, dormantData: d, nomineeData: n });
        }
      });

      // 3. Pre-fetch Other Modules (Non-blocking) if needed
      if (needsUnclaimedData) {
        Promise.all([
          getUnclaimedAssets().catch(() => []),
          getRecoveryCases().catch(() => [])
        ]).then(([uAssets, rCases]) => {
          useAssetStore.setState({ unclaimedAssets: uAssets, recoveryCases: rCases });
        });
      }

      // If no active consent is found and the user hasn't seen the consent flow yet, redirect to the consent flow
      const consentKey = `hasSeenConsent_${useAssetStore.getState().user?.id}`;
      const consents = needsCoreData ? useAssetStore.getState().consents : store.consents;
      if (!consents.some((consent) => consent.status === 'ACTIVE') && !localStorage.getItem(consentKey) && window.location.pathname !== '/consent') {
        localStorage.setItem(consentKey, 'true');
        navigate('/consent');
        return;
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err : new Error('Failed to load dashboard data'));
    }
    finally { setLoadingAssets(false); }
  }, [setLoadingAssets, navigate]);


  useEffect(() => {
    if (hasFetched.current) return;
    hasFetched.current = true;
    loadData();
  }, [loadData]);

  async function handleLogout() {
    try { await logout(); } catch { }
    useAssetStore.getState().logout();
    navigate('/login');
  }

  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  const handleGenerateReport = async () => {
    if (isGeneratingPdf) return;
    setIsGeneratingPdf(true);
    const toastId = toast.loading('Preparing your asset report…');
    try {
      const { blob, fileName } = await generateReport();
      saveBlob(blob, fileName);
      toast.success('Report downloaded', { id: toastId, description: fileName });
    } catch (error: any) {
      const status = error?.response?.status ?? error?.statusCode;
      if (status === 402) {
        // api.ts already opens the upgrade prompt for plan-gated features
        toast.dismiss(toastId);
      } else {
        toast.error("Couldn't create your report", {
          id: toastId,
          description: reportErrorMessage(error),
          ...(status === 429 ? {} : { action: { label: 'Try again', onClick: () => { void handleGenerateReport(); } } }),
        });
      }
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const navIcon = 'size-[18px]';
  const tabs: { key: string; label: string; isHeader?: boolean; icon?: React.ReactNode; featureKey?: string; count?: number }[] = [
    { key: 'overview', label: 'Overview', icon: <LayoutGrid className={navIcon} strokeWidth={1.75} />, featureKey: 'asset_dashboard' },
    { key: 'header-wealth', label: 'Wealth', isHeader: true },
    { key: 'discovery', label: 'Asset Discovery', icon: <Search className={navIcon} strokeWidth={1.75} /> },
    { key: 'land', label: 'Property', count: landRecords.length, icon: <MapPinned className={navIcon} strokeWidth={1.75} />, featureKey: 'land_records' },
    { key: 'unclaimed', label: 'Unclaimed', icon: <Archive className={navIcon} strokeWidth={1.75} />, featureKey: 'unclaimed_search' },
    { key: 'benefits', label: 'Govt. Benefits', icon: <BadgeIndianRupee className={navIcon} strokeWidth={1.75} /> },
    { key: 'header-insights', label: 'Insights & Planning', isHeader: true },
    { key: 'analytics', label: 'Analytics', icon: <TrendingUp className={navIcon} strokeWidth={1.75} />, featureKey: 'spend_analyser' },
    { key: 'loan', label: 'Loan Eligibility', icon: <HandCoins className={navIcon} strokeWidth={1.75} /> },
    { key: 'insurance', label: 'Insurance Gap', icon: <Shield className={navIcon} strokeWidth={1.75} /> },
    { key: 'header-legacy', label: 'Family & Legacy', isHeader: true },
    // Not plan-gated: invited members join without Pro; creating a vault is gated inside the page
    { key: 'family', label: 'Family Vault', icon: <Users className={navIcon} strokeWidth={1.75} /> },
    { key: 'ancestral', label: 'Ancestral Property', icon: <Landmark className={navIcon} strokeWidth={1.75} />, featureKey: 'ancestral_search' },
    { key: 'will', label: 'Digital Will', icon: <FileText className={navIcon} strokeWidth={1.75} />, featureKey: 'will_builder' },
    { key: 'documents', label: 'Documents', icon: <FolderLock className={navIcon} strokeWidth={1.75} /> },
  ];
  const isPremium = user?.subscriptionTier === 'premium';
  const showRailTip = (el: HTMLElement, content: React.ReactNode) => {
    const aside = asideRef.current;
    if (!aside) return;
    const r = el.getBoundingClientRect();
    setRailTip({ content, top: r.top - aside.getBoundingClientRect().top + r.height / 2 });
  };
  const railTipProps = (content: React.ReactNode) => isSidebarOpen ? {} : {
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => showRailTip(e.currentTarget, content),
    onMouseLeave: () => setRailTip(null),
    onFocus: (e: React.FocusEvent<HTMLElement>) => showRailTip(e.currentTarget, content),
    onBlur: () => setRailTip(null),
  };
  const closeSidebarOnMobile = () => {
    if (window.matchMedia('(max-width: 767px)').matches) setIsSidebarOpen(false);
  };

  const firstName = (user?.name || 'User').split(' ')[0];
  const netWorthDelta = typeof netWorthData?.change1m === 'number'
    ? `${netWorthData.change1m >= 0 ? '+' : ''}${netWorthData.change1m.toFixed(1)}%`
    : '+8.8%';

  const mappedLandParcels = useMemo<LandParcel[]>(() => {
    const toStateCode = (value: string) => value.trim().slice(0, 2).toUpperCase() || 'NA';
    return landRecords.map((record: LandRecord) => ({
      id: record.id,
      surveyNumber: record.surveyNumber || undefined,
      khasraNumber: record.khasraNumber || undefined,
      village: record.village || 'Unknown',
      taluka: record.taluka || 'Unknown',
      district: record.district || 'Unknown',
      state: record.state,
      stateCode: record.state_code || toStateCode(record.state),
      areaAcres: (record.area_unit === 'sqft' && record.area_value > 0) ? record.area_value / 43560 : (record.area_value || 0),
      areaUnit: 'acres',
      landType: record.land_type || 'Unknown',
      ownershipType: record.ownership_type || 'unknown',
      titleStatus: record.title_status || 'unknown',
      // Missing registry fields stay empty (shown as "—"/"Unknown"), never invented
      registrationDate: record.registration_date || '',
      estimatedValue: record.estimated_value_paise ? record.estimated_value_paise / 100 : 0,
      latitude: record.latitude || null,
      longitude: record.longitude || null,
      digilockerDocAvailable: record.digilocker_doc_available || false,
      mutationStatus: record.mutation_status || 'unknown',
      source: record.source,
    }));
  }, [landRecords]);

  const parcelsToDisplay = mappedLandParcels;

  // Search & filter
  const q = query.trim().toLowerCase();
  const combinedAssets = useMemo(() => {
    const arr: any[] = [];
    if (assets) arr.push(...assets.map(a => ({ ...a, _isManual: false })));
    if (manualAssets) arr.push(...manualAssets.map(a => ({ ...a, _isManual: true })));
    return arr;
  }, [assets, manualAssets]);

  const filteredAssets = useMemo(() => combinedAssets.filter(a => {
    if (a._isManual) {
      const matchesType = filter === 'all' || filter === 'MANUAL';
      const matchesQuery = !q || `${a.name} ${a.category}`.toLowerCase().includes(q);
      return matchesType && matchesQuery;
    } else {
      const matchesType = filter === 'all' || a.fiType === filter;
      const matchesQuery = !q || `${a.institutionName} ${a.accountRef} ${a.fiType}`.toLowerCase().includes(q);
      return matchesType && matchesQuery;
    }
  }), [combinedAssets, filter, q]);

  // Group by fi_type or MANUAL
  const grouped = useMemo(() => {
    const g: Record<string, any[]> = {};
    for (const a of filteredAssets) {
      const key = a._isManual ? 'MANUAL' : a.fiType;
      (g[key] ||= []).push(a);
    }
    return g;
  }, [filteredAssets]);

  return (
    <div className="min-h-screen text-foreground font-sans bg-[linear-gradient(145deg,#e4e4e7_0%,#d4d4d8_30%,#a1a1aa_60%,#d4d4d8_80%,#71717a_100%)] dark:bg-[linear-gradient(to_bottom_right,#0F1117,#151825,#0F1117)]">
      <div className="flex">

        {/* Mobile Backdrop */}
        {isSidebarOpen && (
          <div 
            className="fixed inset-0 bg-zinc-900/40 dark:bg-black/60 backdrop-blur-sm z-[60] md:hidden transition-opacity"
            onClick={() => setIsSidebarOpen(false)}
          />
        )}
        <aside ref={asideRef} className={`fixed top-0 left-0 h-full flex flex-col pt-3 pb-2 transition-all duration-300 shrink-0 md:rounded-[28px] z-[70] ${isSidebarOpen ? 'md:top-4 md:h-[calc(100vh-32px)] translate-x-0 ml-0 md:ml-4 w-[260px] md:w-[216px] overflow-hidden bg-white/95 dark:bg-[#1A1D27]/95 md:bg-gradient-to-b md:from-white/90 md:to-zinc-100/90 md:dark:from-[#1E2130]/95 md:dark:to-[#191C26]/95 backdrop-blur-xl shadow-2xl md:shadow-[8px_0_30px_rgba(0,0,0,0.08),inset_0_1px_0_rgba(255,255,255,0.9)] md:dark:shadow-[8px_0_30px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.04)] border-r md:border border-zinc-200 md:border-white/70 dark:md:border-white/[0.06] dark:border-[#2E3148]' : 'md:top-2 md:h-[calc(100vh-16px)] -translate-x-full md:translate-x-0 ml-0 md:ml-2 w-[260px] md:w-16 overflow-hidden md:overflow-visible bg-white/95 dark:bg-[#1A1D27]/95 md:bg-transparent border-r md:border-transparent border-zinc-200 dark:border-[#2E3148] md:shadow-none'}`}>
          {/* Thin divider beside the collapsed rail (the open state is its own card) */}
          {!isSidebarOpen && <div className="absolute right-0 top-1/2 -translate-y-1/2 w-[1px] h-[75%] bg-gradient-to-b from-transparent via-zinc-400/60 dark:via-zinc-600/40 to-transparent pointer-events-none"></div>}

          {!isSidebarOpen && railTip && (
            <div
              aria-hidden="true"
              style={{ top: railTip.top }}
              className="hidden md:flex absolute left-[calc(100%+10px)] -translate-y-1/2 items-center gap-1.5 px-2.5 py-1.5 bg-zinc-900 dark:bg-zinc-800 text-white text-xs font-medium rounded-lg whitespace-nowrap pointer-events-none z-50 shadow-lg ring-1 ring-white/10"
            >
              {railTip.content}
            </div>
          )}

          {/* Header: logo, wordmark, collapse control */}
          <div className={`flex shrink-0 w-full ${isSidebarOpen ? 'items-center gap-2.5 pl-4 pr-3' : 'flex-col items-center gap-2'}`}>
            <button
              type="button"
              aria-label="Go to Overview"
              title="Overview"
              onClick={() => {
                setActiveTab('overview');
                closeSidebarOnMobile();
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="size-9 rounded-xl overflow-hidden bg-zinc-900 ring-1 ring-black/5 dark:ring-white/10 shadow-sm shrink-0 cursor-pointer transition-transform hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400"
            >
              <img src="/logo.png" alt="" className="size-full object-cover" />
            </button>
            {isSidebarOpen && (
              <span className="font-display font-bold tracking-[0.2em] text-[15px] text-zinc-900 dark:text-white whitespace-nowrap">CODAS</span>
            )}
            <button
              type="button"
              onClick={() => { setRailTip(null); setIsSidebarOpen(!isSidebarOpen); }}
              aria-label="Toggle Sidebar"
              aria-expanded={isSidebarOpen}
              title={isSidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
              className={`grid place-items-center size-8 rounded-lg transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 ${isSidebarOpen ? 'ml-auto text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-900/[0.06] dark:hover:bg-white/[0.08]' : 'text-zinc-700 dark:text-zinc-300 bg-white/70 dark:bg-white/[0.06] shadow-sm hover:bg-white dark:hover:bg-white/[0.12]'}`}
            >
              {isSidebarOpen
                ? <PanelLeftClose className="size-[18px]" strokeWidth={1.75} />
                : <PanelLeftOpen className="size-[18px]" strokeWidth={1.75} />}
            </button>
          </div>

          <div className={`h-px shrink-0 mt-4 [@media(min-height:860px)]:mt-5 bg-zinc-900/[0.07] dark:bg-white/[0.07] ${isSidebarOpen ? 'mx-4' : 'mx-auto w-8'}`} />

          <nav
            aria-label="Dashboard sections"
            onScroll={() => setRailTip(null)}
            className={`flex-1 min-h-0 flex flex-col mt-3 [@media(min-height:860px)]:mt-4 py-0.5 w-full justify-between overflow-y-auto overflow-x-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${isSidebarOpen ? 'px-2.5' : 'items-center'}`}
          >
            {tabs.map(t => {
              if (t.isHeader) {
                return isSidebarOpen ? (
                  <div key={t.key} className="flex flex-1 min-h-[22px] max-h-11 items-end px-3 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-zinc-400 dark:text-zinc-500 whitespace-nowrap">
                    {t.label}
                  </div>
                ) : (
                  <div key={t.key} aria-hidden="true" className="flex flex-1 min-h-2 max-h-7 items-center"><div className="h-px w-6 bg-zinc-900/10 dark:bg-white/10" /></div>
                );
              }

              const isLocked = t.featureKey ? !hasFeature(t.featureKey) : false;
              const isActive = activeTab === t.key;
              const count = !isLocked && t.count ? t.count : 0;

              return (
                <div
                  key={t.key}
                  className={`relative flex flex-1 min-h-[29px] max-h-[50px] items-center ${isSidebarOpen ? 'w-full' : 'justify-center'}`}
                  {...railTipProps(<>
                    <span>{t.label}</span>
                    {isLocked && <span className="text-[10px] text-amber-400 font-bold tracking-wider">PRO</span>}
                    {count > 0 && <span className="text-zinc-400 tabular-nums">{count}</span>}
                  </>)}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (isLocked) {
                        toast.error('Premium Feature', {
                          description: 'This feature is only available for premium subscribers.',
                          action: {
                            label: 'Upgrade',
                            onClick: () => navigate('/pricing')
                          }
                        });
                      } else {
                        setActiveTab(t.key as any);
                        closeSidebarOnMobile();
                      }
                    }}
                    aria-label={isLocked ? `${t.label} (Pro feature)` : t.label}
                    aria-current={isActive ? 'page' : undefined}
                    data-locked={isLocked ? 'true' : undefined}
                    className={
                      `relative flex items-center rounded-xl transition-colors duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 ${isSidebarOpen ? 'w-full h-full max-h-[38px] px-3 gap-3' : 'h-full max-h-10 aspect-square justify-center'} ` +
                      (isActive
                        ? 'bg-zinc-900 text-white shadow-sm dark:bg-white/[0.12]'
                        : 'text-zinc-600 hover:text-zinc-900 hover:bg-zinc-900/[0.05] dark:text-zinc-400 dark:hover:text-white dark:hover:bg-white/[0.06]')
                    }
                  >
                    <span className={`shrink-0 ${isActive ? 'text-lime-300' : ''}`}>{t.icon}</span>
                    {isSidebarOpen && (
                      <span className={`text-[13px] truncate text-left ${isActive ? 'font-semibold' : 'font-medium'}`}>{t.label}</span>
                    )}
                    {isSidebarOpen && isLocked && (
                      <span aria-hidden="true" className="ml-auto inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[9.5px] font-bold tracking-wide bg-amber-100 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300 shrink-0">
                        <Lock className="size-2.5" strokeWidth={2.5} />PRO
                      </span>
                    )}
                    {isSidebarOpen && count > 0 && (
                      <span className={`ml-auto min-w-5 h-5 px-1.5 grid place-items-center rounded-full text-[11px] font-semibold tabular-nums shrink-0 ${isActive ? 'bg-white/15 text-white' : 'bg-zinc-900/[0.06] text-zinc-600 dark:bg-white/10 dark:text-zinc-300'}`}>
                        {count}
                      </span>
                    )}
                    {!isSidebarOpen && isLocked && (
                      <span aria-hidden="true" className="absolute top-0.5 right-0.5 grid place-items-center size-3.5 rounded-full bg-amber-400 text-white ring-2 ring-zinc-200 dark:ring-[#151825]">
                        <Lock className="size-2" strokeWidth={3} />
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </nav>

          {/* Same thin line as under the header, between the sections and the plan */}
          <div aria-hidden="true" className={`h-px shrink-0 mt-1.5 [@media(min-height:860px)]:mt-3 bg-zinc-900/[0.07] dark:bg-white/[0.07] ${isSidebarOpen ? 'mx-4' : 'mx-auto w-8'}`} />

          {/* Bottom: plan, log out, theme */}
          <div className={`shrink-0 mt-2 [@media(min-height:860px)]:mt-3 ${isSidebarOpen ? 'px-2.5' : 'flex flex-col items-center gap-1'}`}>
            {isSidebarOpen ? (
              <button
                type="button"
                onClick={() => navigate('/pricing')}
                aria-label={isPremium ? 'Manage plan' : 'Upgrade'}
                className="group w-full flex items-center gap-2.5 h-9 [@media(min-height:860px)]:h-10 pl-1.5 pr-1.5 rounded-xl text-left bg-zinc-900/[0.04] dark:bg-white/[0.04] ring-1 ring-zinc-900/[0.06] dark:ring-white/[0.06] hover:bg-zinc-900/[0.07] dark:hover:bg-white/[0.07] transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400"
              >
                <span aria-hidden="true" className={`grid place-items-center size-7 rounded-lg shrink-0 ${isPremium ? 'bg-zinc-900 text-lime-300 dark:bg-white/10' : 'bg-lime-300 text-zinc-900'}`}>
                  <Crown className="size-3.5" strokeWidth={2.25} />
                </span>
                <span aria-hidden="true" className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-zinc-900 dark:text-white">{isPremium ? 'Premium plan' : 'Free plan'}</span>
                {isPremium ? (
                  <span aria-hidden="true" className="shrink-0 text-[11.5px] font-semibold text-zinc-500 group-hover:text-zinc-900 dark:text-zinc-400 dark:group-hover:text-white">Manage</span>
                ) : (
                  <span aria-hidden="true" className="shrink-0 rounded-md bg-lime-300 px-2 py-1 text-[11px] font-bold text-zinc-900 group-hover:bg-lime-400">Upgrade</span>
                )}
              </button>
            ) : (
              <div {...railTipProps(isPremium ? 'Manage plan' : 'Upgrade to Premium')}>
                <button
                  type="button"
                  onClick={() => navigate('/pricing')}
                  aria-label={isPremium ? 'Manage plan' : 'Upgrade'}
                  className={`grid place-items-center size-9 [@media(min-height:860px)]:size-10 rounded-xl transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 ${isPremium ? 'bg-white/70 text-zinc-800 shadow-sm hover:bg-white dark:bg-white/[0.06] dark:text-lime-300 dark:hover:bg-white/[0.12]' : 'bg-lime-300 text-zinc-900 hover:bg-lime-400 shadow-[0_0_12px_rgba(190,242,100,0.35)]'}`}
                >
                  <Crown className="size-[18px]" strokeWidth={2} />
                </button>
              </div>
            )}

            <div className={`flex items-center gap-1 ${isSidebarOpen ? 'mt-1.5' : 'flex-col'}`}>
              <div className={isSidebarOpen ? 'flex-1 min-w-0' : ''} {...railTipProps('Log out')}>
                <button
                  type="button"
                  onClick={handleLogout}
                  aria-label="Log out"
                  className={`flex items-center rounded-xl text-zinc-600 dark:text-zinc-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/[0.08] transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-lime-400 ${isSidebarOpen ? 'w-full h-9 px-3 gap-3 text-[13px] font-medium' : 'size-9 [@media(min-height:860px)]:size-10 justify-center'}`}
                >
                  <LogOut className="size-[18px] shrink-0" strokeWidth={1.75} />
                  {isSidebarOpen && <span>Log out</span>}
                </button>
              </div>
              <div {...railTipProps('Toggle theme')}>
                <ThemeToggle size="md" />
              </div>
            </div>
          </div>
        </aside>

        {/* ════════ MAIN ════════ */}
        <main className={`flex-1 min-w-0 overflow-x-clip px-4 sm:px-6 md:px-10 pt-2 pb-8 md:pt-4 md:pb-10 transition-all duration-300 ${isSidebarOpen ? 'md:ml-[232px]' : 'md:ml-[76px]'}`}>
          <ErrorBoundary>
            {/* Top bar */}
            <div className="relative z-50 flex flex-nowrap items-center justify-between gap-2 sm:gap-4 mb-6 sm:mb-8 pb-2 -mb-2" style={{ minHeight: '48px' }}>
              <div className="flex flex-1 md:flex-none min-w-0 items-center gap-2.5 sm:gap-3">
                
                <button 
                  onClick={() => setIsSidebarOpen(true)} 
                  className="md:hidden flex items-center justify-center size-9 sm:size-10 rounded-xl bg-white dark:bg-[#1A1D27] border border-zinc-200 dark:border-[#2E3148] shadow-sm text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-white/5 transition-colors shrink-0 active:scale-95" 
                  aria-label="Open sidebar"
                >
                  <Menu className="size-[18px]" strokeWidth={2} />
                </button>

                <div className={`min-w-0 flex w-full md:w-auto items-center bg-[#0a0a0b] text-white rounded-full transition-all duration-500 ease-out shadow-xl border border-white/5 ring-1 ring-white/10 justify-between px-3 sm:px-4 md:px-4 py-1.5 sm:py-2 md:py-2 gap-2 sm:gap-4 md:gap-4`}>

                  {/* LEFT - CODAS */}
                  <div className="flex shrink-0 items-center justify-start">
                    <div className="flex items-center gap-2 sm:gap-2.5">
                      <span className="size-2 md:size-3 rounded-full bg-lime-300 shadow-[0_0_12px_rgba(190,242,100,0.9)] animate-pulse shrink-0"></span>
                      <span className="text-[13px] sm:text-sm md:text-[16px] font-bold font-display tracking-widest whitespace-nowrap text-white">CODAS</span>
                    </div>
                  </div>

                  {/* CENTER - Calendar */}
                  <div className="hidden xl:flex flex-1 items-center justify-center px-4">
                    <span className={`flex items-center gap-2 bg-white/5 rounded-full transition-all duration-500 ease-out ${isSidebarOpen ? 'px-4 py-1.5' : 'px-5 py-1.5'} text-white/90 border border-white/5`}>
                      <Calendar className="size-4 text-white" strokeWidth={2} />
                      <span className="text-sm font-medium whitespace-nowrap">{new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'long' })}</span>
                    </span>
                  </div>

                  {/* RIGHT - Synced */}
                  <div className={`${isSidebarOpen ? 'flex md:hidden lg:flex' : 'flex'} flex-1 items-center justify-end pl-2 sm:pl-4`}>
                    {summary?.lastFetchedAt && (
                      <span className={`flex items-center gap-1.5 sm:gap-2 bg-lime-300 text-foreground rounded-full transition-all duration-500 ease-out px-2.5 sm:px-4 py-0.5 sm:py-1.5 shadow-[0_0_12px_rgba(190,242,100,0.3)]`}>
                        <span className="text-[10px] sm:text-sm font-bold whitespace-nowrap tracking-tight">
                          <span className="hidden sm:inline">Synced </span>{new Date(summary.lastFetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </span>
                    )}
                  </div>

                </div>
              </div>

              <div className="flex w-auto items-center gap-1.5 sm:gap-3 shrink-0 justify-end">
                <div className={`${isSidebarOpen ? 'hidden min-[1440px]:flex' : 'hidden xl:flex'} items-center gap-2 sm:gap-4 mr-1 sm:mr-2`}>
                  {isLoadingAssets ? <KpiSkeleton /> : (
                    <>
                      <AnimatedNetWorthKpi summary={summary} isPrivacyMode={isPrivacyMode} delta={netWorthDelta} />
                      <div className="hidden md:block h-10 w-px bg-zinc-300/70 dark:bg-zinc-600/70" />
                      <div className="hidden md:block">
                        <Kpi label="Accounts" value={String(assets.length)} delta={`${landRecords.length} prop.`} />
                      </div>
                    </>
                  )}
                </div>
                <div className="flex items-center gap-1.5 sm:gap-2">
                  <NotificationCenter />
                  <ProfileMenu name={firstName} onLogout={handleLogout} />
                </div>
              </div>
            </div>

            {activeTab === 'overview' && <ConsentRenewalBanner />}

            {/* Heading + CTA */}
            {activeTab === 'overview' && (
              <div className="flex flex-wrap items-center justify-between gap-y-4 gap-x-6 mb-8">
                {/* Never truncated: long names wrap (a single long word breaks), and the line height leaves room for descenders */}
                <h1 className="font-display text-4xl sm:text-5xl lg:text-[4rem] leading-[1.2] tracking-tighter text-zinc-900 dark:text-zinc-100 [overflow-wrap:anywhere] font-light min-w-0 sm:min-w-[200px] flex-1">Welcome, {firstName}</h1>
                <div className="flex w-full sm:w-auto items-center gap-3 shrink-0">
                  <button
                    onClick={handleGenerateReport}
                    disabled={isGeneratingPdf}
                    className="flex w-full sm:w-auto items-center justify-center gap-2 bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 hover:bg-zinc-800 dark:hover:bg-zinc-200 px-5 py-2.5 rounded-full text-sm font-medium transition-all active:scale-95 disabled:opacity-50 disabled:active:scale-100 shadow-lg shadow-zinc-900/20 dark:shadow-none"
                  >
                    {isGeneratingPdf ? (
                      <div className="size-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
                    ) : (
                      <FileText className="size-4" />
                    )}
                    {isGeneratingPdf ? 'Generating...' : 'Generate PDF Report'}
                  </button>
                </div>
              </div>
            )}

            {/* Mobile tab bar removed in favor of off-canvas sidebar */}

            {/* ════════ OVERVIEW TAB ════════ */}
            {activeTab === 'family' && (
              <FamilyVaultPage />
            )}

            {activeTab === 'loan' && (
              <LoanEligibility />
            )}

            {activeTab === 'insurance' && (
              <InsuranceGapFinder />
            )}

            {activeTab === 'ancestral' && (
              <AncestralSearchPage />
            )}

            {activeTab === 'overview' && (
              <>

                {/* Stats Cards Row */}
                {loadError && assets.length === 0 ? (
                  <div className="mb-10">
                    <ErrorCard error={loadError} title="We couldn't load your dashboard" onRetry={() => { void loadData(); }} />
                  </div>
                ) : !isLoadingAssets ? (
                  <>
                    {(() => {
                      const bankInstCount = new Set(assets.filter(a => a.fiType === 'DEPOSIT').map(a => a.institutionName)).size;
                      const mfInstCount = new Set(assets.filter(a => a.fiType === 'MUTUAL_FUND').map(a => a.institutionName)).size;
                      const equityInstCount = new Set(assets.filter(a => a.fiType === 'EQUITY').map(a => a.institutionName)).size;
                      const insuranceInstCount = new Set(assets.filter(a => a.fiType === 'INSURANCE_POLICIES').map(a => a.institutionName)).size;
                      const npsInstCount = new Set(assets.filter(a => a.fiType === 'NPS').map(a => a.institutionName)).size;
                      const gstnInstCount = new Set(assets.filter((a: any) => a.fiType === 'GSTN').map((a: any) => a.institutionName)).size;
                      const altInstCount = new Set(assets.filter((a: any) => a.fiType === 'ALTERNATIVE').map((a: any) => a.institutionName)).size;
                      const landInstCount = landRecords.length;

                      const totalInstitutions = bankInstCount + mfInstCount + equityInstCount + insuranceInstCount + npsInstCount + gstnInstCount + altInstCount + landInstCount;

                      const totalDiscovered = summary?.totalWithLand || summary?.totalNetWorth || 0;

                      return (
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mb-6 items-start">
                          {/* Card 1: TOTAL ASSETS DISCOVERED */}
                          <div className="bg-gradient-to-br from-zinc-200/90 via-zinc-100/90 to-zinc-300/90 dark:from-[#1A1D27] dark:via-[#21253A] dark:to-[#1A1D27] shadow-[inset_0_1px_0_rgba(255,255,255,1)] dark:shadow-none backdrop-blur-xl rounded-[24px] p-6 border border-zinc-300 dark:border-[#2E3148] flex flex-col justify-between min-h-[220px]">
                            <div className="flex justify-between items-start">
                              <span className="text-[13px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                                Total Assets Discovered
                              </span>
                              <button
                                onClick={() => setIsPrivacyMode(!isPrivacyMode)}
                                className="size-8 rounded-full bg-zinc-100 dark:bg-white/10 flex items-center justify-center text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-white/15 transition-colors"
                              >
                                {isPrivacyMode ? <EyeOff className="size-4" strokeWidth={1.5} /> : <Eye className="size-4" strokeWidth={1.5} />}
                              </button>
                            </div>
                            <div className="mt-6 flex flex-col gap-1.5">
                              <div className="text-3xl sm:text-4xl md:text-3xl lg:text-4xl font-sans font-normal text-zinc-900 dark:text-zinc-100 tracking-tight">
                                {isPrivacyMode ? '****' : fmt(totalDiscovered)}
                              </div>
                              <div className="flex items-center gap-1.5 text-[#00A86B] text-[13px] font-medium">
                                <TrendingUp className="size-4" strokeWidth={2} />
                                <span>{summary?.lastFetchedAt ? `Updated ${new Date(summary.lastFetchedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : 'Up to date'}</span>
                              </div>
                            </div>
                          </div>

                          {/* Card 2: ASSETS DISCOVERED */}
                          <div className="bg-gradient-to-br from-zinc-200/90 via-zinc-100/90 to-zinc-300/90 dark:from-[#1A1D27] dark:via-[#21253A] dark:to-[#1A1D27] shadow-[inset_0_1px_0_rgba(255,255,255,1)] dark:shadow-none backdrop-blur-xl rounded-[24px] p-6 border border-zinc-300 dark:border-[#2E3148] flex flex-col justify-between min-h-[220px]">
                            <div className="flex justify-between items-start">
                              <span className="text-[13px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                                Institutions Found
                              </span>
                              <div className="size-8 rounded-full bg-lime-100/60 dark:bg-lime-400/10 flex items-center justify-center text-emerald-600 dark:text-emerald-400">
                                <Building2 className="size-4" strokeWidth={1.5} />
                              </div>
                            </div>
                            <div className="mt-4 flex flex-col gap-3">
                              <div className="text-4xl sm:text-5xl font-sans font-normal text-zinc-900 dark:text-zinc-100 tracking-tight">
                                {totalInstitutions}
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {bankInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {bankInstCount} Bank{bankInstCount !== 1 ? 's' : ''}
                                  </span>
                                )}
                                {mfInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {mfInstCount} Mutual Fund{mfInstCount !== 1 ? 's' : ''}
                                  </span>
                                )}
                                {equityInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {equityInstCount} Stock{equityInstCount !== 1 ? 's' : ''}
                                  </span>
                                )}
                                {insuranceInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {insuranceInstCount} Insurance
                                  </span>
                                )}
                                {npsInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {npsInstCount} NPS
                                  </span>
                                )}
                                {gstnInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {gstnInstCount} GSTN
                                  </span>
                                )}
                                {altInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {altInstCount} Alts
                                  </span>
                                )}
                                {landInstCount > 0 && (
                                  <span className="bg-white dark:bg-white/10 shadow-sm text-zinc-700 dark:text-zinc-300 text-[11px] font-medium px-3 py-1 rounded-full">
                                    {landInstCount} Land Registr{landInstCount !== 1 ? 'ies' : 'y'}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Net Worth Container */}
                          <div className="md:col-span-2 lg:col-span-1 lg:row-span-2 h-full">
                            <NetWorthContainer data={netWorthData} />
                          </div>

                          {/* Consumer Engagement Suite */}
                          {dataConsents.engagement && (
                            <>
                              <div className="flex flex-col gap-4 h-full">
                                <div className="bg-[#18181b] dark:bg-[#1A1D27] text-white rounded-[24px] p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_1px_2px_rgba(0,0,0,0.4)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] border border-zinc-800/80 dark:border-[#2E3148] flex flex-col justify-between flex-1 min-h-[140px]">
                                  <div className="flex justify-between items-start">
                                    <span className="text-[13px] font-medium text-zinc-400 uppercase tracking-wide">
                                      Liabilities / Debts
                                    </span>
                                    <div className="size-8 rounded-full bg-rose-950/40 flex items-center justify-center text-rose-500">
                                      <TrendingDown className="size-4" strokeWidth={1.5} />
                                    </div>
                                  </div>
                                  <div className="mt-2 flex flex-col gap-1.5">
                                    <div className="text-3xl sm:text-4xl md:text-3xl lg:text-4xl font-sans font-normal text-rose-100 dark:text-rose-200 tracking-tight">
                                      {isPrivacyMode ? '****' : fmt(assets.reduce((sum, a) => sum + (a.balance < 0 ? Math.abs(a.balance) : 0), 0))}
                                    </div>
                                    <div className="text-zinc-400 text-[13px]">
                                      Must be settled before distribution
                                    </div>
                                  </div>
                                </div>
                                <DormantAccounts data={dormantData} />
                              </div>

                              <div className="h-full min-h-[220px]">
                                <NomineeChecker data={nomineeData} />
                              </div>
                            </>
                          )}

                          {/* Portfolio scan (asset organiser status) */}
                          <div className="md:col-span-2 lg:col-span-3">
                            <AssetScanCard />
                          </div>

                          {/* Financial Protection Shield */}
                          <div className="md:col-span-2 lg:col-span-3">
                            <FinancialShield
                              totalAssets={summary?.totalWithLand || summary?.totalNetWorth || 0}
                              totalAccounts={assets.length}
                              nomineeCoveredCount={nomineeData?.covered ?? 0}
                              totalNomineeAccounts={nomineeData?.total ?? assets.length}
                              hasWill={false}
                              hasDormantAccounts={Array.isArray(dormantData) && dormantData.length > 0}
                              landRecordsCount={landRecords.length}
                              hasInsurance={assets.some(a => a.fiType === 'INSURANCE_POLICIES')}
                            />
                          </div>
                        </div>
                      );
                    })()}
                  </>
                ) : (
                  <div role="status" aria-busy="true" aria-label="Loading your assets">
                    <OverviewCardsSkeleton />
                    <span className="sr-only">Loading your assets…</span>
                  </div>
                )}

              </>
            )}

            {/* ════════ ASSET DISCOVERY TAB ════════ */}
            {activeTab === 'discovery' && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                {/* Search and Filters */}
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1 min-w-0">
                    <div className="flex items-center gap-2 bg-white dark:bg-[#1A1D27] rounded-full pl-3 pr-2 py-1.5 shadow-sm w-full sm:w-72 shrink-0 border border-zinc-200/50 dark:border-[#2E3148]">
                      <Search className="size-3.5 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} />
                      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search assets, institutions…"
                        className="flex-1 min-w-0 bg-transparent outline-none text-sm placeholder:text-zinc-400 dark:text-zinc-200" />
                      {query && <button onClick={() => setQuery('')} className="text-[10px] text-zinc-500 hover:text-foreground px-2 py-1 rounded-full hover:bg-zinc-100 dark:hover:bg-white/10">Clear</button>}
                    </div>
                    <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide pb-1">
                      <button aria-label="Filters" className="shrink-0 size-9 rounded-full bg-white dark:bg-[#1A1D27] grid place-items-center shadow-sm hover:bg-zinc-100 dark:hover:bg-white/5 transition border border-zinc-200/50 dark:border-[#2E3148] text-zinc-900 dark:text-zinc-300">
                        <SlidersHorizontal className="size-3.5" strokeWidth={1.75} />
                      </button>
                      {(() => {
                        const allKeys = Object.keys(FILTER_META) as FilterKey[];
                        const visibleKeys = allKeys.slice(0, 5);
                        const hiddenKeys = allKeys.slice(5);
                        return (
                          <>
                            {visibleKeys.map(key => (
                              <FilterChip key={key} active={filter === key} onClick={() => setFilter(key)}>
                                {FILTER_META[key].icon}{FILTER_META[key].label}
                              </FilterChip>
                            ))}
                            {hiddenKeys.length > 0 && (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button className={`shrink-0 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition active:scale-95 ${hiddenKeys.includes(filter as FilterKey) ? "bg-zinc-900 text-white shadow-sm dark:bg-white dark:text-zinc-900" : "bg-white dark:bg-[#1A1D27] text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-white/5 border border-zinc-200/50 dark:border-[#2E3148]"}`}>
                                    More <ChevronDown className="size-3" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" className="w-48 bg-white dark:bg-[#1A1D27] border border-zinc-200 dark:border-[#2E3148]">
                                  {hiddenKeys.map(key => (
                                    <DropdownMenuItem key={key} onClick={() => setFilter(key)} className="flex items-center gap-2 text-xs py-2 cursor-pointer focus:bg-zinc-100 dark:focus:bg-white/10 outline-none">
                                      {FILTER_META[key].icon}{FILTER_META[key].label}
                                      {filter === key && <span className="ml-auto size-1.5 rounded-full bg-lime-500" />}
                                    </DropdownMenuItem>
                                  ))}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  </div>

                  <button onClick={() => setShowAddManualAsset(true)}
                    className="shrink-0 flex justify-center items-center gap-2 rounded-full bg-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 text-white pl-2 pr-5 py-2 text-sm font-medium hover:bg-zinc-800 active:scale-95 transition">
                    <span className="size-7 rounded-full bg-lime-300 text-foreground grid place-items-center"><Plus className="size-4" strokeWidth={2.5} /></span>
                    Add Asset
                  </button>
                </div>

                {/* Loading */}
                {isLoadingAssets && (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-5 mb-10">
                    {[1, 2, 3].map(i => (
                      <div key={i} className="bg-white dark:bg-[#1A1D27] rounded-2xl p-6 shadow-sm animate-pulse">
                        <div className="flex items-start justify-between mb-4"><div className="size-10 rounded-xl bg-zinc-100 dark:bg-white/10" /><div className="h-4 w-16 bg-zinc-100 dark:bg-white/10 rounded-full" /></div>
                        <div className="h-3 w-24 bg-zinc-100 dark:bg-white/10 rounded mb-2" /><div className="h-4 w-32 bg-zinc-100 dark:bg-white/10 rounded mb-4" /><div className="h-7 w-28 bg-zinc-100 dark:bg-white/10 rounded" />
                      </div>
                    ))}
                  </div>
                )}

                {/* Asset sections by category */}
                {!isLoadingAssets && Object.keys(grouped).length > 0 && (
                  <div className="mb-8 mt-2">
                    <h2 className="font-display text-3xl md:text-4xl tracking-tight bg-clip-text text-transparent bg-gradient-to-r from-zinc-900 to-zinc-500 dark:from-zinc-100 dark:to-zinc-400 font-medium relative inline-block pb-2">
                      Assets Discovered
                      <span className="absolute bottom-0 left-0 w-3/4 h-[3px] bg-gradient-to-r from-zinc-900 to-transparent dark:from-zinc-100 rounded-full"></span>
                    </h2>
                  </div>
                )}
                {!isLoadingAssets && Object.entries(grouped).map(([fiType, items]) => (
                  <div key={fiType}>
                    <SectionHeader title={FILTER_META[fiType as FilterKey]?.label || fiType.replace('_', ' ')} count={String(items.length)} label="Accounts" totalValue={items.reduce((sum, a) => sum + (a.balance || 0), 0)} />
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-5 mb-10" style={{ contain: 'layout', minHeight: '200px' }}>
                      {items.map((asset: any) => asset._isManual ? (
                        <ManualAssetCard
                          key={`manual-${asset.id}`}
                          asset={asset}
                          onUpdateValue={async (val) => { await api.patch(`/manual/assets/${asset.id}`, { currentValuePaise: val }); loadData(); }}
                          onDelete={async () => { await api.delete(`/manual/assets/${asset.id}`); loadData(); }}
                        />
                      ) : (
                        <AssetCard key={asset.id} asset={asset} fmt={fmt} />
                      ))}
                    </div>
                  </div>
                ))}

                {/* Load failure (distinct from a genuinely empty account) */}
                {!isLoadingAssets && loadError && assets.length === 0 && (
                  <div className="mb-10">
                    <ErrorCard error={loadError} title="We couldn't load your assets" onRetry={() => { void loadData(); }} />
                  </div>
                )}

                {/* Empty state */}
                {!isLoadingAssets && !(loadError && assets.length === 0) && filteredAssets.length === 0 && (
                  <div className="bg-white dark:bg-[#1A1D27] rounded-2xl p-10 text-center shadow-sm">
                    <p className="text-sm text-zinc-500 dark:text-zinc-400">{query || filter !== 'all' ? 'No assets match your search.' : 'No financial assets found.'}</p>
                    {(query || filter !== 'all') ? (
                      <button onClick={() => { setQuery(''); setFilter('all'); }} className="mt-3 text-xs font-medium text-zinc-900 dark:text-zinc-200 underline underline-offset-4">Reset filters</button>
                    ) : (
                      <button onClick={() => navigate('/consent')} className="mt-4 inline-flex items-center gap-2 rounded-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 pl-2 pr-5 py-2 text-sm font-medium hover:bg-zinc-800 dark:hover:bg-zinc-100 active:scale-95 transition">
                        <span className="size-7 rounded-full bg-lime-300 text-zinc-900 grid place-items-center"><Plus className="size-4" strokeWidth={2.5} /></span>
                        Grant Consent to Fetch Data
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ════════ LAND TAB ════════ */}
            {activeTab === 'land' && dataConsents.land && isLoadingAssets && <PropertyTabSkeleton />}
            {activeTab === 'land' && dataConsents.land && !isLoadingAssets && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                <div className="mb-2">
                  <SectionHeader title="Property Records" count={String(parcelsToDisplay.length)} label="Properties" totalValue={parcelsToDisplay.reduce((sum, p) => sum + (p.estimatedValue || 0), 0)}>
                    <button
                      onClick={() => setSearchParams({ tab: 'ancestral' })}
                      className="flex items-center gap-2 px-3 py-1.5 bg-white dark:bg-[#1A1D27] hover:bg-zinc-50 dark:hover:bg-white/5 border border-zinc-200 dark:border-[#2E3148] text-zinc-800 dark:text-zinc-200 rounded-full text-sm font-medium transition active:scale-95 shadow-sm"
                    >
                      <Search className="size-3.5 text-muted-foreground" strokeWidth={2} />
                      Find Ancestral Property
                    </button>
                  </SectionHeader>
                </div>
                <LandPropertyMap parcels={parcelsToDisplay} hasLandConsent={hasLandConsent} />
              </div>
            )}
            {activeTab === 'land' && !dataConsents.land && (
              <div className="py-20 text-center text-zinc-500 dark:text-zinc-400 bg-white dark:bg-[#1A1D27] rounded-2xl shadow-sm border border-zinc-200 dark:border-[#2E3148]">
                <Building2 className="size-8 mx-auto text-zinc-300 dark:text-zinc-600 mb-3" />
                <p>Land & Property syncing is disabled in your consent settings.</p>
              </div>
            )}

            {/* ════════ UNCLAIMED TAB ════════ */}
            {activeTab === 'unclaimed' && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                <UnclaimedAssets />
              </div>
            )}



            {/* ════════ GOVERNMENT BENEFITS TAB ════════ */}
            {activeTab === 'benefits' && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                <GovtBenefits
                  key={benefitsKey}
                  onAddFarmLand={() => { setAddAssetCategory('AGRICULTURAL_LAND'); setShowAddManualAsset(true); }}
                />
              </div>
            )}

            {/* ════════ ANALYTICS TAB ════════ */}
            {activeTab === 'analytics' && <SpendDashboard />}

            {/* ════════ DIGITAL WILL TAB ════════ */}
            {activeTab === 'will' && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                <WillBuilder />
              </div>
            )}

            {/* ════════ DOCUMENTS TAB ════════ */}
            {activeTab === 'documents' && (
              <div className="animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
                <DocumentVault />
              </div>
            )}
          </ErrorBoundary>
        </main>
      </div>

      {showAddManualAsset && (
        <AddAssetFlow
          initialCategory={addAssetCategory}
          onAdded={() => { loadData(); setBenefitsKey(k => k + 1); }}
          onClose={() => { setShowAddManualAsset(false); setAddAssetCategory(undefined); }}
        />
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════
   Sub-components
   ═══════════════════════════════════════════════════ */

function ProfileMenu({ name, onLogout }: { name: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    const onClick = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(v => !v)} aria-label="Profile menu" aria-expanded={open}
        className="flex items-center gap-1 sm:gap-2 bg-white dark:bg-white/10 rounded-full pl-1 pr-2 md:pr-3 py-1 shadow-sm hover:bg-zinc-100 dark:hover:bg-white/15 active:scale-[0.98] transition border border-transparent dark:border-white/10">
        <img src={advisor1} alt={name} width={32} height={32} className="size-6 sm:size-8 rounded-full object-cover" />
        <span className="hidden md:flex flex-col items-start leading-tight text-left">
          {/* Bounded width so a long name wraps instead of pushing the top bar off screen */}
          <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 max-w-[6rem] [overflow-wrap:anywhere]">{name}</span>
          <span className="text-[10px] text-zinc-500 dark:text-zinc-400">Codas</span>
        </span>
        <ChevronDown className={"hidden md:block size-3.5 text-zinc-500 dark:text-zinc-400 transition " + (open ? "rotate-180" : "")} strokeWidth={2} />
      </button>
      {open && (
        <div className="absolute right-0 mt-2 w-60 bg-white dark:bg-[#21253A] rounded-2xl shadow-lg ring-1 ring-black/5 dark:ring-white/10 py-2 z-30">
          <div className="px-4 py-3 border-b border-zinc-100 dark:border-[#2E3148]"><p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 [overflow-wrap:anywhere]">{name}</p><p className="text-xs text-zinc-500 dark:text-zinc-400">Codas User</p></div>
          <MenuItem onClick={() => { setOpen(false); navigate('/profile'); }} icon={<UserRound className="size-4" strokeWidth={1.75} />}>My Profile</MenuItem>
          <MenuItem onClick={() => { setOpen(false); navigate('/settings'); }} icon={<Settings className="size-4" strokeWidth={1.75} />}>Account Settings</MenuItem>
          <MenuItem onClick={() => { setOpen(false); navigate('/help'); }} icon={<HelpCircle className="size-4" strokeWidth={1.75} />}>Help & Support</MenuItem>
          <div className="my-1 border-t border-zinc-100 dark:border-[#2E3148]" />
          <button onClick={onLogout} className="w-full flex items-center gap-3 px-4 py-2 text-sm text-left hover:bg-zinc-50 dark:hover:bg-white/5 transition text-rose-600 dark:text-rose-500">
            <span className="text-rose-500"><LogOut className="size-4" strokeWidth={1.75} /></span>Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function MenuItem({ children, icon, onClick }: { children: React.ReactNode; icon: React.ReactNode; onClick?: () => void }) {
  return (<button onClick={onClick} className="w-full flex items-center gap-3 px-4 py-2 text-sm text-left hover:bg-zinc-50 dark:hover:bg-white/5 transition text-zinc-800 dark:text-zinc-200"><span className="text-zinc-500 dark:text-zinc-400">{icon}</span>{children}</button>);
}

function Kpi({ label, value, delta }: { label: string; value: string; delta: string }) {
  const isTrend = delta.includes('%');
  return (
    <div className="flex items-baseline gap-1.5 sm:gap-3">
      <span className="text-[18px] sm:text-3xl md:text-4xl lg:text-5xl font-sans leading-[0.8] font-normal text-zinc-900 dark:text-zinc-100 tracking-tight">{value}</span>
      <div className="hidden md:flex flex-col">
        <span className="text-[10px] font-medium uppercase tracking-widest text-zinc-500 dark:text-zinc-400">{label}</span>
        <span className={`text-xs font-medium inline-flex items-center gap-0.5 ${isTrend ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
          {isTrend && <TrendingUp className="size-3" strokeWidth={2} />}
          {delta}
        </span>
      </div>
    </div>
  );
}

function AnimatedNetWorthKpi({ summary, isPrivacyMode, delta }: { summary: any; isPrivacyMode: boolean; delta: string }) {
  const [animatedWorth, setAnimatedWorth] = useState(0);

  useEffect(() => {
    if (!summary) return;
    const target = summary.totalWithLand || summary.totalNetWorth;
    const dur = 1800, start = performance.now();
    let rafId: number;
    const anim = (now: number) => {
      const p = Math.min((now - start) / dur, 1);
      setAnimatedWorth(Math.round(target * (1 - Math.pow(1 - p, 4))));
      if (p < 1) rafId = requestAnimationFrame(anim);
    };
    rafId = requestAnimationFrame(anim);
    return () => cancelAnimationFrame(rafId);
  }, [summary]);

  return <Kpi label="Net Worth" value={isPrivacyMode ? '****' : formatAbbreviated(animatedWorth)} delta={delta} />;
}

function FilterChip({ children, active, onClick }: { children: React.ReactNode; active?: boolean; onClick?: () => void }) {
  return (
    <button onClick={onClick} aria-pressed={!!active}
      className={"shrink-0 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition active:scale-95 " +
        (active ? "bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 shadow-sm" : "bg-white dark:bg-[#1A1D27] text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-white/5 border border-zinc-200 dark:border-[#2E3148]")}>
      {children}
    </button>
  );
}

function SectionHeader({ title, count, label, totalValue, children }: { title: string; count: string; label: string; totalValue?: number; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-5 w-full">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-[26px] font-sans font-normal tracking-tight text-zinc-900 dark:text-zinc-100">{title}</h2>
        <span className="text-sm text-zinc-500 dark:text-zinc-400 flex items-baseline gap-1.5">
          {totalValue !== undefined && (
            <span className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
              ({fmt(totalValue)})
            </span>
          )}
          <span><span className="text-zinc-800 dark:text-zinc-200 font-medium">{count}</span>{' '}<span className="underline underline-offset-4 decoration-zinc-300 dark:decoration-zinc-600">{label}</span></span>
        </span>
      </div>
      {children && <div className="flex-shrink-0">{children}</div>}
    </div>
  );
}

function getCardStyle(institutionName: string) {
  const n = (institutionName || '').toLowerCase();
  if (n.includes('hdfc')) return 'from-[#004b87] via-[#003b6b] to-[#002244]';
  if (n.includes('sbi') || n.includes('state bank')) return 'from-[#007cc3] via-[#005c99] to-[#003b66]';
  if (n.includes('icici')) return 'from-[#f15a22] via-[#d94a18] to-[#993411]';
  if (n.includes('axis')) return 'from-[#97144d] via-[#7a0f3d] to-[#4d0a26]';
  if (n.includes('kotak')) return 'from-[#ed1c24] via-[#c4151b] to-[#8a0f13]';
  if (n.includes('yes')) return 'from-[#00529b] via-[#004080] to-[#00264d]';
  if (n.includes('indusind')) return 'from-[#802a2a] via-[#662222] to-[#401515]';
  if (n.includes('pnb') || n.includes('punjab')) return 'from-[#fbb034] via-[#d9962a] to-[#996a1e]';

  if (n.includes('goldman')) return 'from-emerald-700 via-emerald-800 to-teal-900';
  if (n.includes('hsbc')) return 'from-indigo-800 via-indigo-900 to-rose-900';

  const hashCode = n.split('').reduce((a, b) => { a = ((a << 5) - a) + b.charCodeAt(0); return a & a }, 0);
  if (Math.abs(hashCode) % 3 === 0) return 'from-emerald-700 via-emerald-800 to-teal-900';
  if (Math.abs(hashCode) % 3 === 1) return 'from-indigo-800 via-indigo-900 to-rose-900';

  return 'from-zinc-800 via-zinc-900 to-black';
}

function AssetCard({ asset, fmt }: { asset: any; fmt: (n: number) => string }) {
  const navigate = useNavigate();
  // Stable "monthly change" value derived from asset id (no flicker on re-render)
  const monthlyChange = useMemo(() => {
    const hash = (asset.id || '').split('').reduce((a: number, c: string) => a + c.charCodeAt(0), 0);
    return ((hash * 7 + 1234) % 5000) + 500;
  }, [asset.id]);
  if (asset.fiType === 'DEPOSIT') {
    const last4 = asset.accountRef ? asset.accountRef.slice(-4) : '0000';
    const cardGradient = getCardStyle(asset.institutionName);

    return (
      <article onClick={() => navigate(`/asset/${asset.id}`)} className="group relative cursor-pointer">
        {/* Physical Card Representation */}
        <div className={`relative w-full aspect-[1.586/1] rounded-[22px] bg-gradient-to-br ${cardGradient} p-5 flex flex-col justify-between text-white overflow-hidden group-hover:-translate-y-1 transition-all duration-300`}>
          {/* Sharp diagonal light reflection */}
          <div
            className="absolute inset-0 pointer-events-none mix-blend-overlay opacity-80"
            style={{ background: 'linear-gradient(115deg, transparent 20%, rgba(255,255,255,0.3) 45%, rgba(255,255,255,0.1) 50%, transparent 70%)' }}
          ></div>

          {/* Top row */}
          <div className="relative z-10 flex justify-between items-start">
            <div className="flex flex-col">
              <span className="text-[9px] tracking-[0.25em] text-white/50 font-medium uppercase mb-1.5">DEBIT</span>
              <div className="flex items-center gap-2.5">
                <InstitutionLogo name={asset.institutionName} className="size-7 rounded-md bg-white p-0.5 object-contain shadow-sm shrink-0" />
                <h3 className="font-semibold text-[17px] leading-tight tracking-wide drop-shadow-sm line-clamp-2">{asset.institutionName}</h3>
              </div>
            </div>
            <span className="text-[10px] font-medium bg-white/10 border border-white/5 text-white rounded-full px-3 py-1 backdrop-blur-md shadow-sm">
              Primary
            </span>
          </div>

          {/* Bottom Area */}
          <div className="relative z-10 mt-auto">
            {/* Card Number */}
            <div className="flex items-center gap-4 mb-5 text-white/90">
              <span className="text-[13px] leading-none tracking-[0.25em] mb-0.5">••••</span>
              <span className="text-[13px] leading-none tracking-[0.25em] mb-0.5">••••</span>
              <span className="text-[13px] leading-none tracking-[0.25em] mb-0.5">••••</span>
              <span className="font-mono text-[15px] tracking-[0.2em] leading-none">{last4}</span>
            </div>

            {/* Cardholder */}
            <div className="-mb-1">
              <p className="text-[7px] tracking-[0.25em] text-white/50 font-bold uppercase mb-1">Account Holder</p>
              <p className="text-[10px] font-bold tracking-widest uppercase text-white/90 drop-shadow-sm truncate">MARCUS STERLING</p>
            </div>
          </div>
        </div>

        {/* Balance section below the card */}
        <div className="px-3 pt-3 pb-2 flex justify-between items-end">
          <div>
            <p className="text-[19px] font-sans font-normal text-foreground tracking-tight">{fmt(asset.balance)}</p>
          </div>
          <div className="text-right">
            <div className="flex justify-end gap-0.5 mb-1">
              <span className="size-[6px] rounded-full bg-cyan-400" />
              <span className="size-[6px] rounded-full bg-emerald-400" />
              <span className="size-[6px] rounded-full bg-amber-400" />
            </div>
            <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">+₹{monthlyChange} this mo.</p>
          </div>
        </div>
      </article>
    );
  } else if (asset.fiType === 'ALTERNATIVE') {
    return (
      <article className="bg-[#18181b] rounded-xl p-5 flex flex-col justify-between text-white shadow-lg cursor-pointer hover:-translate-y-1 transition-transform border border-white/5 h-[160px]">
        <div className="flex justify-between items-start mb-2">
          <div className="size-10 rounded-lg bg-[#bef264] grid place-items-center text-lime-950 dark:text-lime-300">
            <Layers className="size-5" />
          </div>
          <span className="text-[10px] font-semibold bg-white/10 text-white/80 rounded-full px-2.5 py-1">
            {asset.accountRef || 'Fund'}
          </span>
        </div>

        <h3 className="font-semibold text-sm leading-tight tracking-wide mb-3">{asset.institutionName}</h3>

        <div className="pt-3 border-t border-white/10 flex items-end justify-between">
          <div>
            <p className="text-[8px] tracking-[0.1em] text-white/40 font-semibold uppercase mb-0.5">COMMITTED</p>
            <p className="text-[14px] font-medium text-white">${(asset.balance || 0).toLocaleString()}</p>
          </div>
          <div className="text-right">
            <p className="text-[8px] tracking-[0.1em] text-white/40 font-semibold uppercase mb-0.5">RETURN</p>
            <p className="text-[12px] font-medium text-lime-400 tracking-wide">IRR {asset.currentValue || 0}%</p>
          </div>
        </div>
      </article>
    );
  }

  // Fallback for non-DEPOSIT assets
  const colors = FI_COLORS[asset.fiType] || FI_COLORS.DEPOSIT;
  const icon = FI_ICONS[asset.fiType] || <Wallet className="size-4" strokeWidth={1.75} />;
  return (
    <article onClick={() => navigate(asset.fiType === 'EQUITY' ? `/broker/${asset.id}` : `/asset/${asset.id}`)} className="bg-white dark:bg-[#1A1D27] rounded-2xl p-4 shadow-sm hover:shadow-md transition cursor-pointer border border-transparent dark:border-[#2E3148]">
      <div className="flex items-start justify-between mb-4">
        <div className={`size-12 rounded-xl ${colors.iconBg} grid place-items-center overflow-hidden shrink-0`}>
          <InstitutionLogo name={asset.institutionName} className="size-full object-contain bg-white p-2" fallback={icon} />
        </div>
        <span className="text-[10px] font-medium bg-zinc-100 dark:bg-white/10 text-zinc-600 dark:text-zinc-400 rounded-full px-2 py-0.5">{colors.tag}</span>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400 mb-1 font-mono">{asset.accountRef}</p>
      <h3 className="text-base font-display font-semibold leading-tight text-zinc-900 dark:text-zinc-100"></h3>
      <p className="mt-3 text-[19px] font-sans font-normal text-zinc-900 dark:text-zinc-100 tracking-tight">{fmt(asset.balance)}</p>
      <div className="mt-3 pt-3 border-t border-zinc-100 dark:border-[#2E3148] flex items-center justify-between">
        <div className="flex -space-x-0.5"><span className="size-2 rounded-full bg-sky-400" /><span className="size-2 rounded-full bg-emerald-400" /><span className="size-2 rounded-full bg-amber-400" /></div>
        <span className="text-xs font-medium text-zinc-400 dark:text-zinc-500">{new Date(asset.fetchedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
      </div>
    </article>
  );
}

