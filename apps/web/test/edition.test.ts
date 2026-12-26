// SPDX-License-Identifier: AGPL-3.0-only
// Host-aware Global edition (ludy.so) vs Vietnam edition (ludy.vn) (#11157):
// host detection, language defaults, canonical metadata origins, primary app CTA URLs,
// and Global SME / Core Multi-Currency Finance positioning copy.
import { describe, expect, it } from 'vitest';
import { accountingEn } from '../src/content/accounting-en';
import { accountingVi } from '../src/content/accounting-vi';
import { en } from '../src/content/en';
import { accountingGlobalEn, getAccountingCopy, getDictionary, globalEn } from '../src/content/global-en';
import { privacyEn } from '../src/content/privacy-en';
import { vi } from '../src/content/vi';
import {
  appUrlForEdition,
  appUrlsForEdition,
  editionFromHeaders,
  editionFromHost,
  GLOBAL_APP_URL,
  GLOBAL_SITE_URL,
  normalizeHost,
  siteUrlForEdition,
  VN_APP_URL,
  VN_SITE_URL,
} from '../src/lib/edition';
import { chooseLanguage } from '../src/lib/language';
import { appPageMetadata, landingMetadata, legalPageMetadata } from '../src/lib/metadata';
import { buildRobots, buildSitemap } from '../src/lib/site-routes';

describe('host and edition resolution (#11157)', () => {
  it('normalizes hosts with ports, trailing dots, uppercase and proxy chains', () => {
    expect(normalizeHost('LUDY.SO')).toBe('ludy.so');
    expect(normalizeHost('www.ludy.so:443')).toBe('www.ludy.so');
    expect(normalizeHost('ludy.so.')).toBe('ludy.so');
    expect(normalizeHost('ludy.so, proxy.internal:8080')).toBe('ludy.so');
    expect(normalizeHost('[::1]:3000')).toBe('::1');
    expect(normalizeHost(undefined)).toBe('');
  });

  it('classifies ludy.so and www.ludy.so as global, and ludy.vn, localhost and lookalikes as vn', () => {
    expect(editionFromHost('ludy.so')).toBe('global');
    expect(editionFromHost('www.ludy.so')).toBe('global');
    expect(editionFromHost('LUDY.SO:443')).toBe('global');

    for (const host of ['ludy.vn', 'www.ludy.vn', 'localhost:3000', 'evil-ludy.so', 'ludy.so.evil.com', 'app.ludy.so', '', null, undefined]) {
      expect(editionFromHost(host), String(host)).toBe('vn');
    }
  });

  it('prefers x-forwarded-host over host when resolving from request headers', () => {
    expect(editionFromHeaders(new Headers({ host: 'localhost:3000', 'x-forwarded-host': 'ludy.so' }))).toBe('global');
    expect(editionFromHeaders(new Headers({ host: 'ludy.so', 'x-forwarded-host': 'ludy.vn' }))).toBe('vn');
    expect(editionFromHeaders(new Headers({ host: 'www.ludy.so' }))).toBe('global');
    expect(editionFromHeaders(new Headers())).toBe('vn');
  });

  it('defaults global edition to English unless ludy-lang=vi is explicitly set', () => {
    expect(chooseLanguage(undefined, undefined, 'global')).toBe('en');
    expect(chooseLanguage(undefined, 'vi-VN,vi;q=0.9', 'global')).toBe('en');
    expect(chooseLanguage('fr', 'vi-VN', 'global')).toBe('en');
    expect(chooseLanguage('vi', 'en-US', 'global')).toBe('vi');
    expect(chooseLanguage('en', 'vi-VN', 'global')).toBe('en');

    // Vietnam edition keeps Vietnamese-first / Accept-Language behavior.
    expect(chooseLanguage(undefined, undefined, 'vn')).toBe('vi');
    expect(chooseLanguage(undefined, 'vi-VN', 'vn')).toBe('vi');
    expect(chooseLanguage(undefined, 'en-US', 'vn')).toBe('en');
  });
});

describe('edition URLs and metadata origins (#11157)', () => {
  it('routes primary sign-in and sign-up CTAs to app.ludy.so on global and app.ludy.vn on vn', () => {
    expect(siteUrlForEdition('global')).toBe(GLOBAL_SITE_URL);
    expect(siteUrlForEdition('vn')).toBe(VN_SITE_URL);

    expect(appUrlsForEdition('global', '')).toEqual({
      appUrl: GLOBAL_APP_URL,
      signInUrl: 'https://app.ludy.so/login?auto=1',
      signUpUrl: 'https://app.ludy.so/login?mode=signup',
    });
    expect(appUrlsForEdition('vn', '')).toEqual({
      appUrl: VN_APP_URL,
      signInUrl: 'https://app.ludy.vn/login?auto=1',
      signUpUrl: 'https://app.ludy.vn/login?mode=signup',
    });
    // Self-hosted override via NEXT_PUBLIC_APP_URL still wins when explicitly set,
    // while a default VN_APP_URL env var does not override global ludy.so CTAs.
    expect(appUrlForEdition('global', 'https://ludy.example.com/')).toBe('https://ludy.example.com');
    expect(appUrlForEdition('global', 'https://app.ludy.vn')).toBe(GLOBAL_APP_URL);
    expect(appUrlForEdition('global', 'https://app.ludy.vn/')).toBe(GLOBAL_APP_URL);
  });

  it('sets metadataBase to https://ludy.so on global and https://ludy.vn on vn', () => {
    const originOf = (base: string | URL | null | undefined) => new URL(String(base)).origin;
    expect(originOf(landingMetadata(globalEn, '/', 'global').metadataBase)).toBe(GLOBAL_SITE_URL);
    expect(originOf(landingMetadata(en, '/', 'vn').metadataBase)).toBe(VN_SITE_URL);
    expect(originOf(appPageMetadata(accountingGlobalEn, 'en', '/ke-toan', 'global').metadataBase)).toBe(GLOBAL_SITE_URL);
    expect(originOf(appPageMetadata(accountingEn, 'en', '/ke-toan', 'vn').metadataBase)).toBe(VN_SITE_URL);
    expect(originOf(legalPageMetadata(privacyEn.meta, 'en', '/privacy', 'global').metadataBase)).toBe(GLOBAL_SITE_URL);
    expect(originOf(legalPageMetadata(privacyEn.meta, 'en', '/privacy', 'vn').metadataBase)).toBe(VN_SITE_URL);
  });

  it('generates host-aware sitemap and robots URLs for both global and vn editions', () => {
    const globalSitemap = buildSitemap('global');
    const vnSitemap = buildSitemap('vn');
    expect(globalSitemap.length).toBe(vnSitemap.length);
    for (const entry of globalSitemap) expect(entry.url.startsWith(`${GLOBAL_SITE_URL}/`), entry.url).toBe(true);
    for (const entry of vnSitemap) expect(entry.url.startsWith(`${VN_SITE_URL}/`), entry.url).toBe(true);
    expect(globalSitemap.map((entry) => entry.url)).toContain(`${GLOBAL_SITE_URL}/privacy`);
    expect(globalSitemap.map((entry) => entry.url)).toContain(`${GLOBAL_SITE_URL}/terms`);
    expect(globalSitemap.map((entry) => entry.url)).toContain(`${GLOBAL_SITE_URL}/support`);

    expect(buildRobots('global').sitemap).toBe(`${GLOBAL_SITE_URL}/sitemap.xml`);
    expect(buildRobots('vn').sitemap).toBe(`${VN_SITE_URL}/sitemap.xml`);
  });
});

describe('Global English positioning copy (#11157)', () => {
  it('selects Global English copy only for English on global edition, preserving vn and vi copy', () => {
    expect(getDictionary('en', 'global')).toBe(globalEn);
    expect(getDictionary('en', 'vn')).toBe(en);
    expect(getDictionary('vi', 'global')).toBe(vi);
    expect(getDictionary('vi', 'vn')).toBe(vi);

    expect(getAccountingCopy('en', 'global')).toBe(accountingGlobalEn);
    expect(getAccountingCopy('en', 'vn')).toBe(accountingEn);
    expect(getAccountingCopy('vi', 'global')).toBe(accountingVi);
    expect(getAccountingCopy('vi', 'vn')).toBe(accountingVi);
  });

  it('positions ludy.so for global solo founders and small businesses with Core Multi-Currency Finance and no Vietnam-only claims', () => {
    const heroAndSummary = [
      globalEn.meta.title,
      globalEn.meta.description,
      globalEn.hero.eyebrow,
      globalEn.hero.tagline,
      globalEn.nav.mega.subtitle,
      ...globalEn.appCards.apps.flatMap((app) => [app.short, ...app.bullets]),
      globalEn.modules.finance.body,
      ...globalEn.modules.finance.points,
      globalEn.modules.crm.points.join('\n'),
      globalEn.modules.marketing.points.join('\n'),
      globalEn.modules.sign.points.join('\n'),
      globalEn.modules.sign.soon,
      ...globalEn.trust.cards.flatMap((c) => [c.title, c.body]),
      globalEn.footer.tagline,
    ].join('\n');

    expect(heroAndSummary).toContain('Core Multi-Currency Finance');
    expect(heroAndSummary).toContain('solo founders and small businesses worldwide');
    expect(heroAndSummary).toContain('Global Mode unlocks all operational apps');
    expect(heroAndSummary).toContain('non-VND book-currency Finance is rolling out next');
    expect(heroAndSummary).not.toMatch(/double-entry accounting.*out of the box/i);
    expect(heroAndSummary).not.toMatch(/USD accounting/i);
    expect(heroAndSummary).not.toMatch(/Vietnam|TT133|Circular 133|General Department of Taxation|MISA SME|01\/GTGT|B01-DNN|Zalo OA|VNPT|Viettel MySign/i);
    expect(heroAndSummary).not.toMatch(/[–—]/);
    expect(heroAndSummary).not.toMatch(/assistant|trợ lý|\bcrove\b/i);
  });

  it('positions Global Finance page around Core Multi-Currency Finance with no Vietnam-only tax codes and within copy budgets', () => {
    const text = JSON.stringify(accountingGlobalEn);
    expect(text).toContain('Core Multi-Currency Finance');
    expect(text).toContain('non-VND book-currency Finance is rolling out next');
    expect(text).not.toMatch(/USD accounting/i);
    expect(text).not.toMatch(/Vietnam|TT133|Circular 133|General Department of Taxation|MISA SME|01\/GTGT|B01-DNN|B02-DNN|911 and 4212/i);
    expect(text).not.toMatch(/[–—]/);
    expect(text).not.toMatch(/assistant|trợ lý|\bcrove\b/i);
    expect(accountingGlobalEn.meta.title).toMatch(/^Ludy Finance: /);
    expect(accountingGlobalEn.meta.description.length).toBeGreaterThan(80);
    expect(accountingGlobalEn.meta.description.length).toBeLessThanOrEqual(320);
    expect(accountingGlobalEn.hero.lead.length).toBeLessThanOrEqual(210);
    expect(accountingGlobalEn.how.steps).toHaveLength(4);
    for (const step of accountingGlobalEn.how.steps) expect(step.body.length).toBeLessThanOrEqual(155);
    for (const group of accountingGlobalEn.groups.items) {
      expect(group.lead.length).toBeLessThanOrEqual(155);
      for (const point of group.points) expect(point.length).toBeLessThanOrEqual(145);
    }
    for (const item of accountingGlobalEn.faq.items) expect(item.a.length).toBeLessThanOrEqual(240);
  });
});
