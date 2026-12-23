import { Link } from 'react-router-dom';
import LegalPage, { EmailLink, List, P, Strong, Table, type LegalSection } from './LegalPage';
import { LEGAL } from './legal';
import { muted } from '../landing/site';

export const PRIVACY_TITLE = 'Privacy Policy | Codas';
export const PRIVACY_DESCRIPTION =
  'How Codas collects, uses, shares and protects your personal data, and how to use your rights under India’s Digital Personal Data Protection Act, 2023.';

const SUMMARY = [
  'We collect only what we need to find, show and protect your assets, and we never sell your data or show you ads.',
  'Your Aadhaar number is never stored: we keep a one-way hash. Other personal details are encrypted before they are saved.',
  'Financial data reaches us only with your Account Aggregator consent, which you can revoke at any time.',
  'You can see, correct and delete your data, and complain to our Grievance Officer or the Data Protection Board of India.',
];

const SECTIONS: LegalSection[] = [
  {
    id: 'who-we-are',
    title: 'Who we are',
    content: (
      <>
        <P>
          Codas ({LEGAL.site}) is operated by <Strong>{LEGAL.operatorName}</Strong>, an individual based in {LEGAL.operatorCity},
          India (“Codas”, “we”, “us”). For the personal data described here, we are the Data Fiduciary under the Digital
          Personal Data Protection Act, 2023 (the “DPDP Act”).
        </P>
        <P>
          This policy applies to the Codas website, web app and related services. It explains what we collect, why, who we
          share it with, how long we keep it, and the rights you have. Our <Link to="/terms" className="font-medium text-[#047857] underline underline-offset-2 dark:text-[#6ee7b7]">Terms of Use</Link> apply alongside it.
        </P>
      </>
    ),
  },
  {
    id: 'what-we-collect',
    title: 'What we collect',
    content: (
      <>
        <P><Strong>Details you give us</Strong></P>
        <List items={[
          'Your mobile number and email address, used to sign in and to contact you.',
          'Your Aadhaar number, used once to verify your identity through Aadhaar OKYC. We store only a salted one-way hash of it, so the number cannot be read back.',
          'The identity details the verification returns, such as your name and date of birth, and your PAN if you add it.',
          'Assets and documents you add yourself, details of family members and nominees, and the contents of any will you write in Codas.',
          'Messages you send to our support team.',
        ]} />
        <P><Strong>Details we receive with your consent</Strong></P>
        <List items={[
          'Financial information shared through the RBI Account Aggregator framework, such as accounts, balances, transactions, deposits, investments and insurance policies. You choose the accounts, the purpose and the duration of each consent.',
          'Land and property records, and documents you fetch from DigiLocker.',
          'Results of searches for unclaimed money, for example with the Investor Education and Protection Fund (IEPF).',
        ]} />
        <P><Strong>Details collected automatically</Strong></P>
        <List items={[
          'Technical and security information: IP address, browser and device type, sign-in times, and a record of sensitive actions in our audit log.',
          'Payment status and reference numbers from our payment provider. We never see or store your full card, UPI or bank login details.',
          'Which government benefit suggestions you were shown, whether you opened the official scheme website from one, and whether you hid one with “Not for me” or showed it again, with the dates and how many times. We do not store your answers to the yes/no questions on the Govt. Benefits page.',
        ]} />
      </>
    ),
  },
  {
    id: 'how-we-use',
    title: 'How we use your data',
    content: (
      <>
        <List items={[
          'To verify your identity and keep your account secure, including two-factor sign-in.',
          'To find your assets and show them in your dashboard, track your net worth and send you alerts.',
          'To provide the features you choose: unclaimed money search, recovery help, nominee checks and updates, will builder, family vault, insurance gap finder and loan eligibility.',
          'To show which government schemes you already have and which you may qualify for. We look in your bank transactions for scheme payments, such as Pradhan Mantri Jeevan Jyoti Bima Yojana, Pradhan Mantri Suraksha Bima Yojana, Atal Pension Yojana and PM-KISAN, and use your age from identity verification and the area, district, state and ownership type of any farm land in your records. The check runs inside Codas: we do not send your details to the government or apply for a scheme for you, and only the scheme can decide whether you qualify. We link you to its official website.',
          'To count how often each benefit suggestion is shown, opened and hidden, so we can tell whether these suggestions help. The counts are kept with your account and deleted with it; our reports show only totals, never who did what.',
          'To take payments for paid plans and services.',
          'To answer support requests.',
          'To detect fraud and misuse, and to meet our legal obligations.',
          'To improve Codas using aggregated or de-identified information that does not identify you.',
        ]} />
        <P>We do not sell your personal data, and we do not use it for advertising.</P>
        <P>
          <Strong>AI features.</Strong> Some features use an AI service (Claude, provided by Anthropic) to organise asset details,
          explain results in plain language and help answer support questions. We send it only the information the feature
          needs. AI output is information to help you, not financial, legal or tax advice.
        </P>
      </>
    ),
  },
  {
    id: 'consent',
    title: 'Consent and legal basis',
    content: (
      <>
        <P>
          We process your personal data on the basis of your consent, which you give when you sign up, verify your identity and
          approve Account Aggregator or DigiLocker requests. We may also process it without consent where the DPDP Act allows,
          for example to comply with the law, a court order or a request from a government authority.
        </P>
        <P>
          You can withdraw consent at any time: revoke an Account Aggregator consent, or delete your account in Settings.
          Withdrawal does not affect processing that happened before it, and some features stop working without the data they
          depend on.
        </P>
      </>
    ),
  },
  {
    id: 'sharing',
    title: 'Who we share it with',
    content: (
      <>
        <P>We share personal data only as described here. Our service providers process it on our behalf and only for the purpose we give them:</P>
        <Table
          head={['Purpose', 'Provider']}
          rows={[
            ['Account Aggregator data', 'Setu, and the Account Aggregator you choose'],
            ['Identity, PAN and land record checks', 'UIDAI (Aadhaar OKYC), Surepass and government record systems'],
            ['Documents', 'DigiLocker'],
            ['Sign-in codes and messages', 'Twilio (SMS and WhatsApp) and our email provider'],
            ['Payments', 'Razorpay'],
            ['Electronic signatures for wills', 'Zoho Sign'],
            ['AI features', 'Anthropic (Claude)'],
            ['Hosting, storage, security and analytics', 'Our cloud hosting providers and Cloudflare'],
          ]}
        />
        <P>We also share data:</P>
        <List items={[
          'With a bank, insurer or other institution when you ask us to act for you, for example to request a nominee update. The request includes the details the institution needs, such as your name, policy number and your nominee’s details.',
          'With family members you invite, limited to what you choose to share with them.',
          'With a lender, insurer or other partner institution only if you give consent for that specific sharing.',
          'With authorities when the law requires it, or to protect the rights, safety or property of our users or the public.',
        ]} />
      </>
    ),
  },
  {
    id: 'cookies',
    title: 'Cookies and analytics',
    content: (
      <>
        <P>We use only the cookies Codas needs to work:</P>
        <Table
          head={['Cookie', 'Why']}
          rows={[
            [<code key="a">access_token</code>, 'Keeps you signed in. Secure and HTTP-only; expires after 15 minutes.'],
            [<code key="r">refresh_token</code>, 'Renews your session without asking you to sign in again. Expires after 7 days.'],
            [<code key="d">device_token</code>, 'Remembers a device you marked as trusted for two-factor sign-in. Expires after 30 days.'],
          ]}
        />
        <P>
          We use no advertising or tracking cookies. Cloudflare Web Analytics gives us aggregated visit counts without cookies
          and without identifying you.
        </P>
      </>
    ),
  },
  {
    id: 'storage-security',
    title: 'Storage and security',
    content: (
      <>
        <List items={[
          'Personal details are encrypted with AES-256-GCM before they are stored. Aadhaar numbers, mobile numbers and email addresses used for lookups are stored as salted hashes.',
          'Data travels over encrypted connections (HTTPS/TLS).',
          'Sign-in is protected by one-time passwords, with optional authenticator, email codes and backup codes.',
          'Sensitive actions are written to an append-only audit log.',
          'Access to production systems is limited to the people who need it.',
        ]} />
        <P>
          Some of our providers may process data outside India. We transfer personal data only as permitted under Indian law.
          No system is perfectly secure; if a personal data breach affects you, we will inform you and the Data Protection
          Board of India as the law requires.
        </P>
      </>
    ),
  },
  {
    id: 'retention',
    title: 'How long we keep it',
    content: (
      <>
        <List items={[
          'We keep your data while your account is open and you use Codas.',
          'When you revoke an Account Aggregator consent, we stop receiving new data under it.',
          'When you delete your account, we delete your account and personal data from our systems. Backups are overwritten on a rolling schedule.',
          'Where the law requires, we keep records of security, consent and deletion events, such as audit log entries, for up to seven years.',
        ]} />
      </>
    ),
  },
  {
    id: 'your-rights',
    title: 'Your rights',
    content: (
      <>
        <P>Under the DPDP Act you have the right to:</P>
        <List items={[
          'Get a summary of the personal data we process about you and who we shared it with.',
          'Have inaccurate or incomplete data corrected, completed or updated.',
          'Have your data erased when it is no longer needed for the purpose you consented to, unless the law requires us to keep it.',
          'Withdraw your consent at any time.',
          'Nominate another person to exercise your rights if you die or become unable to.',
          'Have your complaints addressed by our Grievance Officer.',
        ]} />
        <P>
          You can update most details and delete your account in Settings. For anything else, email <EmailLink />. We may need
          to verify your identity before acting on a request.
        </P>
      </>
    ),
  },
  {
    id: 'children',
    title: 'Children',
    content: (
      <P>
        Codas is for adults. You must be 18 or older to create an account. If we learn that we have collected personal data from
        someone under 18 without verifiable parental consent, we will delete it.
      </P>
    ),
  },
  {
    id: 'changes',
    title: 'Changes to this policy',
    content: (
      <P>
        We may update this policy as Codas or the law changes. The effective date at the top shows the latest version. If we make
        a significant change, we will tell you in the app or by email before it applies, and ask for your consent again where the
        law requires it.
      </P>
    ),
  },
  {
    id: 'grievance',
    title: 'Grievance Officer and contact',
    content: (
      <>
        <P>For questions, requests or complaints about your personal data, contact our Grievance Officer:</P>
        <div className="mt-5 rounded-2xl border border-black/10 p-5 text-[15px] leading-relaxed dark:border-white/10">
          <p><Strong>{LEGAL.operatorName}</Strong>, Grievance Officer, Codas</p>
          <p className={muted}>{LEGAL.operatorCity}, India</p>
          <p className="mt-1">Email: <EmailLink /></p>
        </div>
        <P>
          We acknowledge complaints within 48 hours and aim to resolve them within 30 days. If you are not satisfied with our
          response, you can complain to the Data Protection Board of India.
        </P>
      </>
    ),
  },
];

export default function PrivacyPolicy({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <LegalPage
      title="Privacy Policy"
      documentTitle={PRIVACY_TITLE}
      signedIn={signedIn}
      effectiveDate={LEGAL.privacyEffectiveDate}
      intro={<p>How we collect, use and protect your personal data, and the choices you have.</p>}
      summary={SUMMARY}
      sections={SECTIONS}
    />
  );
}
