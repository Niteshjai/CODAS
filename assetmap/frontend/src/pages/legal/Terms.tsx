import { Link } from 'react-router-dom';
import LegalPage, { EmailLink, List, P, Strong, type LegalSection } from './LegalPage';
import { LEGAL } from './legal';

export const TERMS_TITLE = 'Terms of Use | Codas';
export const TERMS_DESCRIPTION =
  'The terms for using Codas: your account, what the service does and doesn’t do, plans and payments, and how disputes are handled.';

const link = 'font-medium text-[#047857] underline underline-offset-2 dark:text-[#6ee7b7]';

const SUMMARY = [
  'Codas helps you find, organise and protect your assets. It is not financial, legal or tax advice.',
  'Data comes from banks, registries and other third parties, so it can be incomplete or delayed.',
  'You can start for free. Paid plans and fees are always shown before you pay, and you can cancel renewal at any time.',
  'You can close your account whenever you like. Indian law applies, and disputes go to the courts at ' + LEGAL.courts + '.',
];

const SECTIONS: LegalSection[] = [
  {
    id: 'agreement',
    title: 'About these terms',
    content: (
      <>
        <P>
          These terms are an agreement between you and <Strong>{LEGAL.operatorName}</Strong>, who operates Codas from {LEGAL.operatorCity},
          India (“Codas”, “we”, “us”). They apply to the website {LEGAL.site}, the Codas app and related services.
        </P>
        <P>
          By creating an account or using Codas, you agree to these terms and to our{' '}
          <Link to="/privacy" className={link}>Privacy Policy</Link>. If you don’t agree, please don’t use Codas.
        </P>
      </>
    ),
  },
  {
    id: 'eligibility',
    title: 'Who can use Codas',
    content: (
      <List items={[
        'You must be at least 18 years old and able to enter into a binding contract under Indian law.',
        'You must be a resident of India with your own Aadhaar number and mobile number.',
        'You may use Codas only for yourself, or for another person when you have their permission or the legal authority to act for them.',
      ]} />
    ),
  },
  {
    id: 'account',
    title: 'Your account',
    content: (
      <List items={[
        'Give accurate information and keep it up to date.',
        'Keep your sign-in codes, devices and backup codes safe. You are responsible for activity on your account.',
        <>Tell us straight away at <EmailLink /> if you think someone else has used your account.</>,
        'One account per person.',
      ]} />
    ),
  },
  {
    id: 'service',
    title: 'What Codas does',
    content: (
      <>
        <P>
          Codas brings together information about your assets from sources you authorise: the Account Aggregator network, land
          record systems, DigiLocker, unclaimed money records and details you add yourself. It shows them in one dashboard, flags
          things that need attention and offers tools such as nominee updates, a will builder, a family vault and recovery help.
        </P>
        <P>
          Codas depends on these third-party sources. Their data can be incomplete, out of date or wrong, and some institutions are
          not connected. We don’t guarantee that Codas will find every asset you own or that every figure is accurate. Check
          important details with the institution concerned.
        </P>
      </>
    ),
  },
  {
    id: 'no-advice',
    title: 'Not financial, legal or tax advice',
    content: (
      <>
        <P>
          Codas gives you information, not advice. Net worth figures, loan eligibility, insurance gaps, AI explanations and other
          results are estimates to help you understand your situation. Talk to a qualified professional before making financial,
          legal or tax decisions.
        </P>
        <List items={[
          <><Strong>Will builder.</Strong> Codas provides a tool to prepare and sign a will. It is not a lawyer. You are responsible for making sure your will meets the legal requirements that apply to you, such as witnesses and, where you choose, registration.</>,
          <><Strong>Nominee updates and recovery.</Strong> When you ask us to request a nominee update or help recover money, we act on your instructions. The bank, insurer or authority decides the outcome and its timing.</>,
        ]} />
      </>
    ),
  },
  {
    id: 'third-parties',
    title: 'Consents and third-party services',
    content: (
      <P>
        Some features rely on other services, including your Account Aggregator, DigiLocker, Razorpay and Zoho Sign. Their own terms
        also apply when you use them through Codas. You control the consents you give, and you can revoke Account Aggregator
        consent at any time. Links to partner products, such as insurance offers, take you to that partner; your dealings with
        them are between you and the partner.
      </P>
    ),
  },
  {
    id: 'payments',
    title: 'Plans, fees and payments',
    content: (
      <List items={[
        'You can use Codas on the free plan. Paid plans add features and higher limits; their prices are shown in the app before you pay.',
        'Payments are processed by Razorpay. Prices include or add taxes as shown at checkout.',
        'Paid plans renew automatically at the end of each billing period until you cancel. You can cancel renewal at any time in Billing; your plan stays active until the end of the period you paid for.',
        'Some services, such as recovery help, carry a fee that may depend on the amount recovered. We show the fee and ask for your agreement before you start, and charge it only as agreed.',
        'Fees are not refundable, except where the law requires a refund or we tell you otherwise.',
        'We may change prices. Changes apply from your next billing period, and we’ll tell you before they do.',
      ]} />
    ),
  },
  {
    id: 'acceptable-use',
    title: 'Acceptable use',
    content: (
      <>
        <P>When you use Codas, you agree not to:</P>
        <List items={[
          'Break any law, or use Codas for fraud, money laundering or any other unlawful purpose.',
          'Access or add another person’s information without their permission or legal authority.',
          'Impersonate anyone or give false information.',
          'Interfere with Codas or its security, probe or test it for weaknesses without our written permission, or introduce malware.',
          'Copy, scrape, resell or reverse engineer Codas, except where the law allows it.',
        ]} />
      </>
    ),
  },
  {
    id: 'others-data',
    title: 'Information about other people',
    content: (
      <P>
        When you add family members or nominees, or share details with them, you confirm that you are allowed to give us their
        information and that they know you are doing so. We handle their data as described in our{' '}
        <Link to="/privacy" className={link}>Privacy Policy</Link>.
      </P>
    ),
  },
  {
    id: 'ip',
    title: 'Your content and ours',
    content: (
      <P>
        Your data stays yours. You allow us to store and process it only to provide Codas to you and as described in the Privacy
        Policy. Codas itself, including its software, design, name and logo, belongs to us. These terms give you the right to use
        Codas for your own personal use, and no other rights.
      </P>
    ),
  },
  {
    id: 'availability',
    title: 'Changes and availability',
    content: (
      <P>
        We keep improving Codas, so features may change, and we may add or remove some. We aim to keep Codas available, but it may
        be unavailable at times, for example during maintenance or when a third-party source is down. We’ll give notice of major
        changes that affect paid features.
      </P>
    ),
  },
  {
    id: 'termination',
    title: 'Closing your account',
    content: (
      <>
        <P>
          You can delete your account at any time in Settings. We then delete your data as described in the Privacy Policy.
        </P>
        <P>
          We may suspend or close your account if you break these terms, if the law requires it, or to protect you, other users or
          Codas. Where we can, we’ll tell you why and give you a chance to fix the problem first.
        </P>
      </>
    ),
  },
  {
    id: 'liability',
    title: 'Our responsibility to you',
    content: (
      <>
        <P>
          Codas is provided “as is”. To the extent the law allows, we don’t give warranties beyond those in these terms, and we are
          not responsible for errors or delays in information from third-party sources.
        </P>
        <P>
          To the extent the law allows, we are not liable for indirect or consequential loss, such as lost profits or lost
          opportunities, and our total liability to you for any claim is limited to the amount you paid us in the 12 months before
          the claim. Nothing in these terms limits liability that cannot be limited under Indian law.
        </P>
        <P>
          You agree to compensate us for losses caused by your breach of these terms or your misuse of Codas.
        </P>
      </>
    ),
  },
  {
    id: 'law',
    title: 'Governing law and disputes',
    content: (
      <P>
        These terms are governed by the laws of India. If you have a complaint, please contact us first at <EmailLink />; we’ll try
        to resolve it with you. Any dispute that we can’t resolve is subject to the exclusive jurisdiction of the courts at{' '}
        {LEGAL.courts}.
      </P>
    ),
  },
  {
    id: 'changes',
    title: 'Changes to these terms',
    content: (
      <P>
        We may update these terms. The effective date at the top shows the latest version. If a change is significant, we’ll tell
        you in the app or by email before it applies. If you keep using Codas after that, the new terms apply; if you don’t agree,
        you can close your account.
      </P>
    ),
  },
  {
    id: 'contact',
    title: 'Contact and grievances',
    content: (
      <>
        <P>
          Questions and complaints about Codas or these terms go to our Grievance Officer, <Strong>{LEGAL.operatorName}</Strong>, at{' '}
          <EmailLink />. We acknowledge complaints within 48 hours and aim to resolve them within 30 days.
        </P>
        <P>
          If any part of these terms is found unenforceable, the rest still applies. These terms and the Privacy Policy are the whole
          agreement between you and us about Codas.
        </P>
      </>
    ),
  },
];

export default function Terms({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <LegalPage
      title="Terms of Use"
      documentTitle={TERMS_TITLE}
      signedIn={signedIn}
      intro={<p>The rules for using Codas, written to be read. Please take a few minutes to go through them.</p>}
      summary={SUMMARY}
      sections={SECTIONS}
    />
  );
}
