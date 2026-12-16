// Build-time only: renders the public pages to static HTML so search engines and link previews
// see their content without running JavaScript. Loaded by the `prerender-pages` plugin in
// vite.config.ts after the client build; never imported by the app.
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import Landing from './Landing';
import { FAQS } from './faqs';
import PrivacyPolicy, { PRIVACY_DESCRIPTION, PRIVACY_TITLE } from '../legal/PrivacyPolicy';
import Terms, { TERMS_DESCRIPTION, TERMS_TITLE } from '../legal/Terms';

export const SITE_URL = 'https://www.codas.co.in';

export type PrerenderedPage = {
  /** Route path, e.g. `/privacy`. */
  path: string;
  /** Output file in dist, e.g. `privacy.html`. */
  file: string;
  /** Replaces the shell's <title> and title/description meta tags; omit to keep index.html's. */
  title?: string;
  description?: string;
  html: string;
  structuredData?: string;
};

const render = (path: string, page: React.ReactNode) =>
  renderToString(<MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>);

// `<` escaped so the JSON can never close the script element it sits in
const json = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

/** JSON-LD for the landing page: the organisation, the website and the FAQ. */
function landingStructuredData(): string {
  return json([
    { '@context': 'https://schema.org', '@type': 'Organization', name: 'Codas', url: `${SITE_URL}/`, logo: `${SITE_URL}/logo.png` },
    { '@context': 'https://schema.org', '@type': 'WebSite', name: 'Codas', url: `${SITE_URL}/` },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: FAQS.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  ]);
}

export function prerenderPages(): PrerenderedPage[] {
  return [
    { path: '/', file: 'index.html', html: render('/', <Landing />), structuredData: landingStructuredData() },
    { path: '/privacy', file: 'privacy.html', title: PRIVACY_TITLE, description: PRIVACY_DESCRIPTION, html: render('/privacy', <PrivacyPolicy />) },
    { path: '/terms', file: 'terms.html', title: TERMS_TITLE, description: TERMS_DESCRIPTION, html: render('/terms', <Terms />) },
  ];
}
