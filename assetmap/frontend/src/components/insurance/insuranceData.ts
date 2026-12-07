import { api } from '../../services/api';

// Shapes returned by GET /api/insurance/policies (backend: services/insurancePolicies.ts).
export interface RenewalInfo {
  endDate: string | null;
  endsInDays: number | null;
  nextPremiumDate: string | null;
  nextPremiumEstimated: boolean;
  premiumDueInDays: number | null;
  dueSoon: boolean;
  dueReasons: Array<'ENDS_SOON' | 'PREMIUM_DUE'>;
  checkStatus: boolean;
}

export interface PolicyItem {
  id: string;
  origin: 'insurance_policies' | 'canonical_assets';
  insurer: string | null;
  planName: string | null;
  policyType: string;
  sumAssuredPaise: number | null;
  reportedValuePaise: number | null;
  premiumPaise: number | null;
  premiumFrequency: string | null;
  startDate: string | null;
  endDate: string | null;
  maturityDate: string | null;
  status: string | null;
  policyNumberMasked: string | null;
  nomineePresent: boolean | null;
  nomineeAssetId: string | null;
  source: string;
  sourceLabel: string;
  renewal: RenewalInfo;
}

export interface CoverRow { havePaise: number; needPaise: number; gapPaise: number }

export interface CoverVsNeed {
  profile: {
    annualIncomePaise: number;
    age: number;
    dependentsCount: number;
    outstandingLoansPaise: number;
    monthlyExpensesPaise: number;
  };
  life: CoverRow;
  term: CoverRow;
  health: CoverRow;
  rules: { life: string; term: string; health: string };
}

export interface InsuranceOverviewData {
  policies: PolicyItem[];
  coverVsNeed: CoverVsNeed | null;
  renewalWindows: { endingSoonDays: number; premiumDueDays: number };
}

export async function fetchInsuranceOverview(): Promise<InsuranceOverviewData> {
  const res = await api.get('/insurance/policies');
  if (!res.data?.success) throw new Error('Could not load your policies');
  return res.data.data as InsuranceOverviewData;
}

export const POLICY_TYPE_LABELS: Record<string, string> = {
  LIFE: 'Life', TERM: 'Term', HEALTH: 'Health', VEHICLE: 'Vehicle', PROPERTY: 'Property',
  TRAVEL: 'Travel', ULIP: 'ULIP', ENDOWMENT: 'Endowment', PENSION: 'Pension',
  CRITICAL_ILLNESS: 'Critical illness', OTHER: 'Other',
};

export const FREQUENCY_LABELS: Record<string, string> = {
  MONTHLY: 'month', QUARTERLY: 'quarter', HALF_YEARLY: 'half-year', ANNUALLY: 'year',
};

/** YYYY-MM-DD -> "15 Mar 2026" (parsed as a calendar date, so no timezone shift). */
export function formatDate(d: string | null): string {
  if (!d) return '';
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
