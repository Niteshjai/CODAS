// Shown on the landing page and published as FAQPage structured data (prerender.tsx), so the
// two can never disagree.
export const FAQS: { q: string; a: string }[] = [
  {
    q: 'Is my data safe?',
    a: 'Your personal details are encrypted with AES-256 before they are saved, sign-in can be protected with two-factor authentication, and every sensitive action is written to an audit log. Financial data reaches Codas only with your consent through the Account Aggregator network.',
  },
  {
    q: 'What is an Account Aggregator?',
    a: 'Account Aggregators are entities licensed by the Reserve Bank of India to move your financial data between institutions, only with your explicit consent. You choose which accounts to share and for how long, and you never give anyone your bank passwords.',
  },
  {
    q: 'Does Codas store my Aadhaar number?',
    a: 'No. Aadhaar is used only to verify that it’s you. We keep a one-way hash to recognise you, so the number itself can’t be read back from our systems.',
  },
  {
    q: 'Which banks and insurers are supported?',
    a: 'Codas works with the banks, insurers and investment platforms that share data through the Account Aggregator network. More institutions join the network over time.',
  },
  {
    q: 'Is Codas free?',
    a: 'Yes, you can start on the free plan. Some features need a paid plan, and you’ll see every plan and its price inside the app before you pay anything.',
  },
  {
    q: 'Can I stop sharing my data?',
    a: 'Yes. You can revoke your Account Aggregator consent at any time, and Codas stops receiving new data from those accounts.',
  },
  {
    q: 'How do I delete my account and data?',
    a: 'Go to Settings and choose to delete your account. Your account and personal data are then deleted.',
  },
];
