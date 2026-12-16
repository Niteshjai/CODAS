// The one address the website shows for support and sales (Help page "Contact us", Pricing page
// "Contact sales"). VITE_SUPPORT_EMAIL overrides it at build time.
export const SUPPORT_EMAIL: string = import.meta.env.VITE_SUPPORT_EMAIL || 'support@codas.co.in';

/** mailto: link to SUPPORT_EMAIL with a subject line. */
export const supportMailto = (subject: string) => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;
