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
  /** Absent from an older backend */
  kisan?: KisanCheck;
  /** Absent from an older backend */
  apy?: ApyCheck;
  /** "You may be missing" suggestions to show, in page order. Absent from an older backend */
  suggestions?: BenefitCard[];
  /** Suggestions that apply but the user hid with "Not for me". Absent from an older backend */
  hidden?: BenefitCard[];
}

/** One suggestion in one situation; hiding one doesn't hide another (backend src/accounts/benefitCards.ts). */
export type BenefitCard = 'KISAN_MAY_QUALIFY' | 'KISAN_STOPPED' | 'APY_CAN_JOIN';

/** The suggestions that apply, for an older backend that doesn't send them. Same rules as the server. */
export function suggestedCards(d: GovtBenefits): BenefitCard[] {
  const out: BenefitCard[] = [];
  if (d.kisan?.status === 'MAY_QUALIFY') out.push('KISAN_MAY_QUALIFY');
  if (d.kisan?.status === 'STOPPED') out.push('KISAN_STOPPED');
  if (d.bankAccountsLinked > 0 && d.apy?.status === 'CAN_JOIN') out.push('APY_CAN_JOIN');
  return out;
}

export interface ApyCheck {
  /** HAS_IT: contributions found. CAN_JOIN: none found, a bank linked, aged 18 to 40.
   *  OUTSIDE_JOINING_AGE: none found and outside 18 to 40. UNKNOWN: no bank or no usable age. */
  status: 'HAS_IT' | 'CAN_JOIN' | 'OUTSIDE_JOINING_AGE' | 'UNKNOWN';
  /** Age from Aadhaar KYC; min < max when only the year of birth is known */
  age: { min: number; max: number } | null;
  joiningAge: { min: number; max: number };
  infoUrl: string;
}

export type BankAccountLabel = { institution: string | null; last4: string | null };

export interface KisanCheck {
  /** RECEIVING: a PM-KISAN credit in the last 12 months. STOPPED: credits before, none since.
   *  MAY_QUALIFY: farm land and no credit. NO_FARM_LAND: no farm land on record. */
  status: 'RECEIVING' | 'STOPPED' | 'MAY_QUALIFY' | 'NO_FARM_LAND';
  name: string;
  yearlyPaise: number;
  land: { parcels: number; hectares: number | null; places: string[]; ownership: 'SELF' | 'SHARED' | 'UNKNOWN' } | null;
  lastCredit: { on: string; amountPaise: number; account: BankAccountLabel | null } | null;
  creditsInWindow: number;
  receivedInWindowPaise: number;
}

export async function fetchGovtBenefits(): Promise<GovtBenefits> {
  const res = await api.get('/benefits');
  if (!res.data?.success) throw new Error('Could not check your government benefits');
  return res.data.data as GovtBenefits;
}

/** "Not for me": hidden until the user presses "Show again", on every device. */
export async function hideBenefitCard(card: BenefitCard): Promise<void> {
  const res = await api.post('/benefits/dismissals', { card }, { suppressErrorToast: true });
  if (!res.data?.success) throw new Error('Could not hide this suggestion');
}

/** "Show again" */
export async function showBenefitCard(card: BenefitCard): Promise<void> {
  const res = await api.delete(`/benefits/dismissals/${card}`, { suppressErrorToast: true });
  if (!res.data?.success) throw new Error('Could not show this suggestion again');
}

/** Counts that the user opened the official site from a suggestion. Best effort: never shows an error. */
export function countLinkOpen(card: BenefitCard): void {
  void api.post('/benefits/events', { card, event: 'opened_link' }, { suppressErrorToast: true }).catch(() => {});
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

// The income-tax rule was checked 2026-12-22 against PFRDA's APY page: since 1 October 2022,
// anyone who is or has been an income-tax payer can't join. TODO(verify with PFRDA before launch):
// the pension range, and that banks and post offices enrol people.
export const APY_COPY = {
  title: 'Atal Pension Yojana: a fixed pension from age 60',
  about: 'You choose a pension of ₹1,000 to ₹5,000 a month. The monthly contribution depends on your age when you join, and joining younger costs less.',
  question: 'Have you ever paid income tax?',
  yesAnswer: 'Since 1 October 2022, anyone who pays or has paid income tax can’t join Atal Pension Yojana.',
  noAnswer: 'Ask your bank or post office to enrol you from your savings account; some banks also offer it in net banking. Codas never applies for you and never charges for this.',
};

// TODO(verify with the official PM-KISAN pages before launch): the portal address, amounts, the
// exclusion rules behind the three questions and the family definition below are from memory.
export const KISAN_PORTAL_URL = 'https://pmkisan.gov.in/';

export const KISAN_QUESTIONS: { id: string; text: string }[] = [
  { id: 'tax', text: 'Did anyone in your family pay income tax last year?' },
  {
    id: 'govt',
    text: 'Does anyone work for the government, or get a pension of ₹10,000 a month or more? Group D and multi-tasking staff don’t count.',
  },
  {
    id: 'office',
    text: 'Is anyone a registered doctor, engineer, lawyer, CA or architect, or now or ever an MP, MLA, minister, mayor or district panchayat chair?',
  },
];

export const KISAN_COPY = {
  short: 'Farm income support',
  title: 'PM-KISAN: ₹6,000 a year for farm landowners',
  about: '₹6,000 a year in three instalments of ₹2,000, paid straight into the bank account of a family that owns farm land.',
  family: 'Family here means you, your husband or wife, and your children under 18.',
  stoppedWhy: 'Instalments are often held back until e-KYC, the land details or the Aadhaar link to the bank account are updated. The official portal shows your status and the reason.',
  familyTitle: 'What your family should know',
  familySteps: [
    'Payments stop when the landholder dies. They don’t pass to the family on their own.',
    'Once the land is transferred to an heir in the land records, that heir can register in their own name.',
  ],
};
