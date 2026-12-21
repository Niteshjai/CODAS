import { api } from '../../services/api';

export type SchemeId = 'PMJJBY' | 'PMSBY' | 'APY';

export interface SchemeInfo {
  scheme: SchemeId;
  name: string;
  kind: 'LIFE_COVER' | 'ACCIDENT_COVER' | 'PENSION';
  coverPaise: number | null;
}

export interface FoundScheme extends SchemeInfo {
  confidence: 'HIGH' | 'MEDIUM';
  status: 'ACTIVE' | 'LAPSED' | 'OVERDUE';
  lastPaidOn: string;
  lastAmountPaise: number;
  firstSeenOn: string;
  paymentsSeen: number;
  coveredUntil: string | null;
  frequency: 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | null;
  account: { institution: string | null; last4: string | null } | null;
}

export interface GovtBenefits {
  asOf: string;
  found: FoundScheme[];
  notFound: SchemeInfo[];
  bankAccountsLinked: number;
  historyFrom: string | null;
}

export async function fetchGovtBenefits(): Promise<GovtBenefits> {
  const res = await api.get('/benefits');
  if (!res.data?.success) throw new Error('Could not check your government benefits');
  return res.data.data as GovtBenefits;
}

const lakh = (paise: number | null) => (paise ? `₹${(paise / 100).toLocaleString('en-IN')}` : '');

// TODO(verify with official scheme pages before launch): ages, premiums and pension range below.
export const SCHEME_COPY: Record<SchemeId, {
  short: string;
  headline: (s: FoundScheme) => string;
  about: string;
  familyTitle: string;
  familySteps: string[];
}> = {
  PMJJBY: {
    short: 'Life insurance',
    headline: s => `If something happens to you, your family gets ${lakh(s.coverPaise)}`,
    about: '₹2 lakh life cover for about ₹436 a year, for ages 18 to 50.',
    familyTitle: 'Make sure your family can claim it',
    familySteps: [
      'Confirm the nominee with your bank. The bank holds it, not Codas.',
      'Tell your nominee the cover exists. They claim at the branch of the account it is paid from.',
    ],
  },
  PMSBY: {
    short: 'Accident insurance',
    headline: s => `${lakh(s.coverPaise)} if an accident causes death or full disability`,
    about: '₹2 lakh accident cover for about ₹20 a year, for ages 18 to 70.',
    familyTitle: 'Make sure your family can claim it',
    familySteps: [
      'Confirm the nominee with your bank. The bank holds it, not Codas.',
      'Tell your nominee the cover exists. They claim at the branch of the account it is paid from.',
    ],
  },
  APY: {
    short: 'Pension',
    headline: () => 'You are building a government pension from age 60',
    about: 'A fixed pension of ₹1,000 to ₹5,000 a month from 60. You can join from 18 to 40.',
    familyTitle: 'What your family should know',
    familySteps: [
      'Your spouse continues to receive the pension after you, and then your nominee receives the saved amount.',
      'Confirm the nominee with your bank.',
    ],
  },
};
