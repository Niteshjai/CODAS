// Build-time only: renders the landing page to static HTML so search engines and link previews
// see its content without running JavaScript. Loaded by the `prerender-landing` plugin in
// vite.config.ts after the client build; never imported by the app.
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import Landing from './Landing';
import { FAQS } from './faqs';

export const SITE_URL = 'https://www.codas.co.in';

export function renderLanding(): string {
  return renderToString(
    <MemoryRouter initialEntries={['/']}>
      <Landing />
    </MemoryRouter>,
  );
}

/** JSON-LD for the landing page: the organisation, the website and the FAQ. */
export function landingStructuredData(): string {
  const data = [
    {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Codas',
      url: `${SITE_URL}/`,
      logo: `${SITE_URL}/logo.png`,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Codas',
      url: `${SITE_URL}/`,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: FAQS.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    },
  ];
  // `<` escaped so the JSON can never close the script element it sits in
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
