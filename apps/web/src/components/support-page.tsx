// SPDX-License-Identifier: AGPL-3.0-only
import { getDictionary } from '../content/global-en';
import { DOCS_URL, GITHUB_URL, LEGAL_PAGES, MCP_GUIDE_URL, PRIVACY_CONTACT_EMAIL, SECURITY_URL } from '../content/site';
import type { SupportBlock, SupportCopy, SupportLinkKind } from '../content/support';
import { supportEn } from '../content/support-en';
import { supportVi } from '../content/support-vi';
import type { Edition } from '../lib/edition';
import { SiteFooter } from './landing/site-footer';
import { SiteHeader } from './landing/site-header';

const LINK_HREF: Readonly<Record<SupportLinkKind, string>> = {
  mcpGuide: MCP_GUIDE_URL,
  githubIssues: `${GITHUB_URL}/issues`,
  docs: DOCS_URL,
  security: SECURITY_URL,
  privacy: LEGAL_PAGES.privacy.path,
  terms: LEGAL_PAGES.terms.path,
};

// Support page in either language (/support, served from /en/support for an English visitor). Server-rendered, zero client JS.
function Block({ block }: { block: SupportBlock }) {
  if (block.kind === 'p') return <p className="mt-4 max-w-[70ch] text-base text-muted">{block.text}</p>;
  return (
    <ul className="mt-4 max-w-[70ch] list-disc space-y-2 pl-5 text-base text-muted marker:text-subtle">
      {block.items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

export function SupportPage({
  lang,
  contactEmail = PRIVACY_CONTACT_EMAIL,
  edition = 'vn',
}: {
  lang: 'vi' | 'en';
  contactEmail?: string | null;
  edition?: Edition;
}) {
  const dict = getDictionary(lang, edition);
  const copy: SupportCopy = lang === 'vi' ? supportVi : supportEn;
  return (
    <>
      <SiteHeader dict={dict} linkToHome edition={edition} />
      <main id="main">
        <article aria-labelledby="support-title" className="pt-10 pb-16 sm:pt-14 sm:pb-24">
          <div className="wrap">
            <nav aria-label={copy.crumbLabel} className="text-sm text-muted">
              <ol className="flex flex-wrap gap-x-2">
                <li>
                  <a href="/" className="hover:text-fg">
                    Ludy
                  </a>
                  <span aria-hidden="true"> /</span>
                </li>
                <li aria-current="page" className="font-medium text-fg">
                  {copy.title}
                </li>
              </ol>
            </nav>
            <h1 id="support-title" className="mt-8 font-display text-[2.375rem] leading-[1.12] font-semibold tracking-[-0.025em] text-fg sm:text-5xl">
              {copy.title}
            </h1>
            <p className="mt-6 max-w-[70ch] text-base text-muted sm:text-lg">{copy.lead}</p>
            <nav aria-labelledby="support-contents" className="mt-10 max-w-[70ch]">
              <h2 id="support-contents" className="text-sm font-semibold text-fg">
                {copy.contentsTitle}
              </h2>
              <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-muted">
                {copy.sections.map((section) => (
                  <li key={section.id}>
                    <a href={`#${section.id}`} className="hover:text-fg hover:underline">
                      {section.title}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
            {copy.sections.map((section) => (
              <section key={section.id} id={section.id} aria-labelledby={`${section.id}-title`} className="mt-14 scroll-mt-24">
                <h2 id={`${section.id}-title`} className="font-display text-[1.75rem] leading-[1.15] font-semibold tracking-[-0.02em] text-fg">
                  {section.title}
                </h2>
                {section.blocks.map((block, i) => (
                  <Block key={i} block={block} />
                ))}
                {section.id === 'contact' && contactEmail !== null ? (
                  <p className="mt-4 max-w-[70ch] text-base text-muted">
                    {copy.contact.emailLead}{' '}
                    <a href={`mailto:${contactEmail}`} className="font-medium text-fg underline">
                      {contactEmail}
                    </a>
                    .
                  </p>
                ) : null}
                {section.links && section.links.length > 0 ? (
                  <ul className="mt-4 max-w-[70ch] divide-y divide-line rounded-md border border-line">
                    {section.links.map((item) => (
                      <li key={item.kind} className="p-4">
                        <a href={LINK_HREF[item.kind]} className="font-medium text-fg underline">
                          {item.label}
                        </a>
                        <p className="mt-1 text-sm text-muted">{item.description}</p>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))}
          </div>
        </article>
      </main>
      <SiteFooter dict={dict} edition={edition} />
    </>
  );
}
