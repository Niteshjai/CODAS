import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Mail } from 'lucide-react';
import { SiteFooter, SiteHeader, SkipLink, container, muted, pageShell } from '../landing/site';
import { LEGAL } from './legal';

/*
 * Layout of the privacy policy and terms. Prerendered like the landing page (prerender.tsx), so
 * it must render in Node: browser globals only inside effects.
 */

export type LegalSection = { id: string; title: string; content: React.ReactNode };

export function P({ children }: { children: React.ReactNode }) {
  return <p className={`mt-4 text-[16px] leading-[1.75] ${muted}`}>{children}</p>;
}

export function List({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className={`mt-4 space-y-2.5 text-[16px] leading-[1.7] ${muted}`}>
      {items.map((item, i) => (
        <li key={i} className="flex gap-3">
          <span aria-hidden="true" className="mt-[0.7em] size-1.5 shrink-0 rounded-full bg-[#059669] dark:bg-[#34d399]" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

export function Strong({ children }: { children: React.ReactNode }) {
  return <strong className="font-semibold text-[#0f1a14] dark:text-white">{children}</strong>;
}

export function Table({ head, rows }: { head: [string, string]; rows: [React.ReactNode, React.ReactNode][] }) {
  return (
    <div className="mt-5 overflow-x-auto rounded-2xl border border-black/10 dark:border-white/10">
      <table className="w-full min-w-[30rem] text-left text-[15px]">
        <thead className="bg-black/[0.03] dark:bg-white/5">
          <tr>{head.map((h) => <th key={h} scope="col" className="px-4 py-3 font-semibold">{h}</th>)}</tr>
        </thead>
        <tbody className={`divide-y divide-black/5 dark:divide-white/10 ${muted}`}>
          {rows.map(([a, b], i) => (
            <tr key={i}><td className="px-4 py-3 align-top font-medium text-[#0f1a14] dark:text-white">{a}</td><td className="px-4 py-3 align-top">{b}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const EmailLink = () => (
  <a href={`mailto:${LEGAL.email}`} className="font-medium text-[#047857] underline decoration-[#059669]/30 underline-offset-2 hover:decoration-[#059669] dark:text-[#6ee7b7]">
    {LEGAL.email}
  </a>
);

export default function LegalPage({
  title,
  documentTitle,
  intro,
  summary,
  sections,
  signedIn = false,
  effectiveDate = LEGAL.effectiveDate,
}: {
  title: string;
  documentTitle: string;
  intro: React.ReactNode;
  summary: string[];
  sections: LegalSection[];
  signedIn?: boolean;
  effectiveDate?: string;
}) {
  // The prerendered HTML already has the right <title>; this covers client-side navigation.
  useEffect(() => {
    const previous = document.title;
    document.title = documentTitle;
    return () => { document.title = previous; };
  }, [documentTitle]);

  return (
    <div className={pageShell}>
      <SkipLink />
      <SiteHeader signedIn={signedIn} />

      <main id="main">
        <section className="relative overflow-hidden border-b border-black/5 dark:border-white/10">
          <div aria-hidden="true" className="landing-grid pointer-events-none absolute inset-0" />
          <div className={`${container} relative py-14 sm:py-20`}>
            <nav aria-label="Breadcrumb" className={`text-[14px] ${muted}`}>
              <Link to="/" className="hover:text-[#0f1a14] dark:hover:text-white">Home</Link>
              <span aria-hidden="true" className="mx-2">/</span>
              <span aria-current="page">{title}</span>
            </nav>
            <h1 className="font-headline-xl mt-4 text-[38px] font-bold tracking-[-0.02em] sm:text-[52px]">{title}</h1>
            <p className={`mt-3 text-[15px] ${muted}`}>Effective {effectiveDate}</p>
            <div className={`mt-6 max-w-[46rem] text-[18px] leading-relaxed ${muted}`}>{intro}</div>
          </div>
        </section>

        <div className={`${container} grid gap-12 py-14 lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-16 lg:py-20`}>
          <aside className="lg:sticky lg:top-24 lg:self-start">
            <nav aria-label="On this page" className="rounded-2xl border border-black/5 bg-white p-5 dark:border-white/10 dark:bg-[#121a16]">
              <p className="text-[13px] font-semibold uppercase tracking-[0.14em] text-[#059669] dark:text-[#34d399]">On this page</p>
              <ol className="mt-3 space-y-1 text-[14px]">
                {sections.map((s, i) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`} className={`flex gap-2 rounded-lg px-2 py-1.5 transition hover:bg-black/5 hover:text-[#0f1a14] dark:hover:bg-white/10 dark:hover:text-white ${muted}`}>
                      <span className="w-5 shrink-0 tabular-nums opacity-60">{i + 1}.</span>{s.title}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          </aside>

          <article className="max-w-[46rem]">
            <div className="rounded-2xl border border-[#059669]/20 bg-[#ecfdf5] p-6 dark:border-[#34d399]/20 dark:bg-[#064e3b]/30">
              <h2 className="text-[17px] font-semibold text-[#064e3b] dark:text-[#d1fae5]">In short</h2>
              <ul className="mt-3 space-y-2 text-[15px] leading-relaxed text-[#30443a] dark:text-[#c3d6cc]">
                {summary.map((s) => (
                  <li key={s} className="flex gap-3">
                    <span aria-hidden="true" className="mt-[0.6em] size-1.5 shrink-0 rounded-full bg-[#059669] dark:bg-[#34d399]" />
                    <span>{s}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-[14px] text-[#30443a] dark:text-[#c3d6cc]">This summary helps you read the document; the full text below is what applies.</p>
            </div>

            {sections.map((s, i) => (
              <section key={s.id} id={s.id} aria-labelledby={`${s.id}-title`} className="scroll-mt-24 border-b border-black/5 py-10 last:border-0 dark:border-white/10">
                <h2 id={`${s.id}-title`} className="font-headline-md text-[22px] font-bold tracking-tight sm:text-[26px]">
                  <span className="mr-2 text-[#059669] dark:text-[#34d399]">{i + 1}.</span>{s.title}
                </h2>
                {s.content}
              </section>
            ))}

            <div className="mt-6 flex flex-col gap-4 rounded-2xl bg-[#0b1f17] p-6 text-white sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-[17px] font-semibold">Questions about this document?</p>
                <p className="mt-1 text-[14px] text-[#c9d8d0]">Write to us and we’ll get back to you.</p>
              </div>
              <a href={`mailto:${LEGAL.email}`} className="inline-flex items-center justify-center gap-2 rounded-full bg-[#10b981] px-5 py-3 text-[15px] font-semibold text-[#04140d] transition hover:bg-[#34d399]">
                <Mail className="size-4" aria-hidden="true" />{LEGAL.email}
              </a>
            </div>
          </article>
        </div>
      </main>

      <SiteFooter signedIn={signedIn} />
    </div>
  );
}
