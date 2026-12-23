// SPDX-License-Identifier: AGPL-3.0-only
// Verifies that every in-page and cross-page #hash anchor rendered on the home page,
// all 6 product pages, and all legal/support pages resolves to an existing id on its
// target page in both VI and EN (#12040).
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountingPage } from '../src/components/apps/accounting-page';
import { CrmPage } from '../src/components/apps/crm-page';
import { EsignPage } from '../src/components/apps/esign-page';
import { HrmPage } from '../src/components/apps/hrm-page';
import { MarketingPage } from '../src/components/apps/marketing-page';
import { TeamworkPage } from '../src/components/apps/teamwork-page';
import { Landing } from '../src/components/landing/landing';
import { PrivacyPage } from '../src/components/privacy-page';
import { SupportPage } from '../src/components/support-page';
import { TermsPage } from '../src/components/terms-page';
import { getDictionary } from '../src/content/global-en';
import { APP_PAGES, GITHUB_URL, LEGAL_PAGES } from '../src/content/site';
import type { Edition } from '../src/lib/edition';

// apps/web uses "jsx": "preserve" for Next.js, so provide React globally in case Vite
// compiles imported .tsx modules with the classic JSX transform under Vitest.
(globalThis as unknown as { React?: typeof React }).React = React;

interface RenderedPage {
  path: string;
  html: string;
}

interface BrokenAnchor {
  sourcePath: string;
  href: string;
  targetPath: string;
  hash: string;
}

function extractIds(html: string): Set<string> {
  const ids = new Set<string>();
  const pattern = /\bid="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    if (match[1]) ids.add(match[1]);
  }
  return ids;
}

function extractAnchorHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const pattern = /<a\b[^>]*\bhref="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    if (match[1]) hrefs.push(match[1]);
  }
  return hrefs;
}

function findBrokenAnchors(pages: ReadonlyArray<RenderedPage>): BrokenAnchor[] {
  const idsByPath = new Map<string, Set<string>>();
  for (const page of pages) {
    idsByPath.set(page.path, extractIds(page.html));
  }

  const broken: BrokenAnchor[] = [];
  for (const page of pages) {
    for (const href of extractAnchorHrefs(page.html)) {
      if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:') || href.startsWith('?')) {
        continue;
      }
      const hashIndex = href.indexOf('#');
      if (hashIndex === -1) continue;

      const rawPath = href.slice(0, hashIndex);
      const hash = href.slice(hashIndex + 1);
      const targetPath = rawPath === '' ? page.path : rawPath;
      const targetIds = idsByPath.get(targetPath);

      if (!hash || !targetIds || !targetIds.has(hash)) {
        broken.push({ sourcePath: page.path, href, targetPath, hash });
      }
    }
  }
  return broken;
}

function renderSitePages(lang: 'vi' | 'en', edition: Edition): RenderedPage[] {
  const dict = getDictionary(lang, edition);
  return [
    { path: '/', html: renderToStaticMarkup(React.createElement(Landing, { dict, edition })) },
    { path: APP_PAGES.finance.path, html: renderToStaticMarkup(React.createElement(AccountingPage, { lang, edition })) },
    { path: APP_PAGES.crm.path, html: renderToStaticMarkup(React.createElement(CrmPage, { lang, edition })) },
    { path: APP_PAGES.marketing.path, html: renderToStaticMarkup(React.createElement(MarketingPage, { lang, edition })) },
    { path: APP_PAGES.hr.path, html: renderToStaticMarkup(React.createElement(HrmPage, { lang, edition })) },
    { path: APP_PAGES.teamwork.path, html: renderToStaticMarkup(React.createElement(TeamworkPage, { lang, edition })) },
    { path: APP_PAGES.sign.path, html: renderToStaticMarkup(React.createElement(EsignPage, { lang, edition })) },
    { path: LEGAL_PAGES.privacy.path, html: renderToStaticMarkup(React.createElement(PrivacyPage, { lang, edition })) },
    { path: LEGAL_PAGES.terms.path, html: renderToStaticMarkup(React.createElement(TermsPage, { lang, edition })) },
    { path: LEGAL_PAGES.support.path, html: renderToStaticMarkup(React.createElement(SupportPage, { lang, edition })) },
  ];
}

describe('landing and product page hash anchors (#12040)', () => {
  it('resolves every rendered #hash link to an existing id on its target page in VI and EN', () => {
    for (const [lang, edition] of [
      ['vi', 'vn'],
      ['en', 'vn'],
      ['en', 'global'],
    ] as const) {
      const pages = renderSitePages(lang, edition);
      expect(findBrokenAnchors(pages), `${lang} (${edition}) broken anchors`).toEqual([]);
    }
  });

  it('links the hero secondary CTA to #apps and the Products menu strip to #agents, GitHub and #bang-gia', () => {
    for (const [lang, edition] of [
      ['vi', 'vn'],
      ['en', 'vn'],
      ['en', 'global'],
    ] as const) {
      const pages = renderSitePages(lang, edition);
      const home = pages.find((page) => page.path === '/')!;
      const homeHrefs = extractAnchorHrefs(home.html);
      const homeIds = extractIds(home.html);

      expect(homeIds.has('apps'), `${lang} home has #apps`).toBe(true);
      expect(homeIds.has('agents'), `${lang} home has #agents`).toBe(true);
      expect(homeIds.has('bang-gia'), `${lang} home has #bang-gia`).toBe(true);

      expect(homeHrefs, `${lang} home hero CTA`).toContain('#apps');
      expect(homeHrefs, `${lang} home hero CTA no broken #san-pham`).not.toContain('#san-pham');
      expect(homeHrefs, `${lang} home strip AI team`).toContain('#agents');
      expect(homeHrefs, `${lang} home strip GitHub`).toContain(GITHUB_URL);
      expect(homeHrefs, `${lang} home strip pricing`).toContain('#bang-gia');
      expect(homeHrefs, `${lang} home no broken #oss`).not.toContain('#oss');
      expect(homeHrefs, `${lang} home no broken #pricing`).not.toContain('#pricing');

      for (const page of pages.filter((entry) => entry.path !== '/')) {
        const hrefs = extractAnchorHrefs(page.html);
        expect(hrefs, `${lang} ${page.path} strip AI team`).toContain('/#agents');
        expect(hrefs, `${lang} ${page.path} strip GitHub`).toContain(GITHUB_URL);
        expect(hrefs, `${lang} ${page.path} strip pricing`).toContain('/#bang-gia');
        expect(hrefs, `${lang} ${page.path} no bare #agents`).not.toContain('#agents');
        expect(hrefs, `${lang} ${page.path} no broken #oss`).not.toContain('#oss');
        expect(hrefs, `${lang} ${page.path} no broken #pricing`).not.toContain('#pricing');
      }
    }
  });

  it('reports broken links when a page links to a missing id or omits the home prefix', () => {
    const broken = findBrokenAnchors([
      {
        path: '/',
        html: '<main id="main"><section id="apps"></section><section id="agents"></section><a href="#san-pham">Apps</a><a href="#pricing">Pricing</a></main>',
      },
      {
        path: '/crm',
        html: '<main id="main"><a href="#agents">AI team</a><a href="/#oss">OSS</a></main>',
      },
    ]);

    expect(broken).toEqual([
      { sourcePath: '/', href: '#san-pham', targetPath: '/', hash: 'san-pham' },
      { sourcePath: '/', href: '#pricing', targetPath: '/', hash: 'pricing' },
      { sourcePath: '/crm', href: '#agents', targetPath: '/crm', hash: 'agents' },
      { sourcePath: '/crm', href: '/#oss', targetPath: '/', hash: 'oss' },
    ]);
  });
});
