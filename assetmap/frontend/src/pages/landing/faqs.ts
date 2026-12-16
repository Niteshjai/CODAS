// Shown on the landing page and published as FAQPage structured data (prerender.tsx), so the
// two can never disagree.
export const FAQS: { q: string; a: string }[] = [
  {
    q: 'Is my data safe?',
    a: 'Your personal details are encrypted before they are saved, you can add extra protection when you sign in, and every important action is recorded. Your financial data reaches Codas only with your consent, through a system approved by the Reserve Bank of India.',
  },
  {
    q: 'What is an Account Aggregator?',
    a: 'A company approved by the Reserve Bank of India that passes your financial details from your bank to an app like Codas, only with your consent. You choose which accounts to share and for how long, and you never share your bank passwords.',
  },
  {
    q: 'Does Codas store my Aadhaar number?',
    a: 'No. Aadhaar is used only to confirm that it’s you, and the number itself is never saved.',
  },
  {
    q: 'Which banks and insurers are supported?',
    a: 'Codas works with the banks, insurers and investment platforms that take part in India’s consent-based data sharing system. More join over time.',
  },
  {
    q: 'Is Codas free?',
    a: 'Yes, you can start on the free plan. Some features need a paid plan, and you’ll see every plan and its price inside the app before you pay anything.',
  },
  {
    q: 'Can I stop sharing my data?',
    a: 'Yes. You can withdraw your consent at any time, and Codas stops receiving new data from those accounts.',
  },
  {
    q: 'How do I delete my account and data?',
    a: 'Go to Settings and choose to delete your account. Your account and personal data are then deleted.',
  },
];
