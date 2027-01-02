// SPDX-License-Identifier: AGPL-3.0-only
// Desktop ProductsMenu, MobileMenu, AppCards, and 2-tone brand SVG icons (#8826, #13230):
// verifies all 9 marketing suite cards mapped from kernel-contract APP_IDS (Model B1 #13691 splits
// teamwork into mail, calendar, meetings, work, and notes on the in-app rail while ludy.vn keeps
// its 9-card suite layout at /cong-tac and /en/teamwork), zero 404 link resolution,
// 28x28 2-tone brand SVGs, accessible disclosure attributes, 44px mobile tap targets, and Escape/outside-click close.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { APP_LOGOS } from '../src/components/landing/app-logos';
import { en } from '../src/content/en';
import { globalEn } from '../src/content/global-en';
import { APP_PAGES, CORE_APP_KEYS, appCardHref, appPagePath, type AppPageKey, type CoreAppKey } from '../src/content/site';
import { STATS } from '../src/content/stats';
import { vi } from '../src/content/vi';

const LANDING = join(import.meta.dirname, '..', 'src', 'components', 'landing');
const EXPECTED_PAGE_ORDER: AppPageKey[] = ['teamwork', 'finance', 'crm', 'marketing', 'hr', 'sign'];
const EXPECTED_CORE_ORDER: CoreAppKey[] = ['finance', 'teamwork', 'crm', 'marketing', 'hr', 'sign', 'messenger', 'analytics', 'ai'];

const MARKETING_SUITE_BY_KERNEL_APP_ID: Readonly<Record<string, string>> = {
  mail: 'teamwork',
  calendar: 'teamwork',
  meetings: 'teamwork',
  work: 'teamwork',
  notes: 'teamwork',
};

function readKernelAppIds(): string[] {
  const src = readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'kernel-contract', 'src', 'apps.ts'), 'utf8');
  const match = src.match(/export const APP_IDS = \[([^\]]+)\] as const/);
  if (!match?.[1]) throw new Error('APP_IDS not found in packages/kernel-contract/src/apps.ts');
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort();
}

describe('ProductsMenu, MobileMenu, and 9 core apps grid (#8826, #13230)', () => {
  it('maps every kernel-contract APP_ID to a marketing suite in CORE_APP_KEYS, APP_LOGOS, and all landing dictionaries', () => {
    const kernelAppIds = readKernelAppIds();
    expect(kernelAppIds).toHaveLength(13);
    const marketingSuiteIds = [...new Set(kernelAppIds.map((id) => MARKETING_SUITE_BY_KERNEL_APP_ID[id] ?? id))].sort();
    expect(marketingSuiteIds).toHaveLength(9);
    expect([...CORE_APP_KEYS].sort()).toEqual(marketingSuiteIds);
    expect(Object.keys(APP_LOGOS).sort()).toEqual(marketingSuiteIds);
    expect(Object.keys(APP_PAGES)).toEqual(EXPECTED_PAGE_ORDER);

    for (const dict of [vi, en, globalEn]) {
      expect(dict.appCards.apps.map((item) => item.key), dict.lang).toEqual(EXPECTED_CORE_ORDER);
      expect(dict.appCards.title, `${dict.lang} no stale 6-app heading`).not.toMatch(/Six domain apps|Sáu sản phẩm nghiệp vụ/i);
      expect(dict.appCards.desc, `${dict.lang} names 9 apps and ${STATS.modules} modules`).toMatch(
        new RegExp(`\\b${STATS.modules} (?:phân hệ|modules)(?![\\p{L}\\p{N}_])`, 'u'),
      );
      expect(dict.appCards.desc, `${dict.lang} no stale Inbox standalone app`).not.toContain('Inbox');
      expect(dict.appCards.tryCta.length, `${dict.lang} tryCta`).toBeGreaterThan(0);
      expect(dict.nav.viewAllProducts.length, `${dict.lang} viewAllProducts`).toBeGreaterThan(0);
      for (const item of dict.appCards.apps) {
        expect(item.name.length, `${dict.lang} ${item.key} name`).toBeGreaterThan(0);
        expect(item.short.length, `${dict.lang} ${item.key} summary`).toBeGreaterThan(0);
        expect(item.coworker.length, `${dict.lang} ${item.key} coworker`).toBeGreaterThan(0);
        expect(item.bullets, `${dict.lang} ${item.key} 2 bullets`).toHaveLength(2);
      }
    }
  });

  it('resolves every core app to a valid live destination with zero 404 routes', () => {
    const signUpHref = 'https://app.ludy.vn/login?mode=signup';
    for (const key of EXPECTED_PAGE_ORDER) {
      expect(appCardHref(key, { homeBase: '', signUpHref }), `${key} home`).toBe(appPagePath(key));
      expect(appCardHref(key, { homeBase: '/', signUpHref }), `${key} subpage`).toBe(appPagePath(key));
    }
    expect(appCardHref('ai', { homeBase: '', signUpHref })).toBe('#agents');
    expect(appCardHref('ai', { homeBase: '/', signUpHref })).toBe('/#agents');
    expect(appCardHref('messenger', { homeBase: '', signUpHref })).toBe(signUpHref);
    expect(appCardHref('analytics', { homeBase: '/', signUpHref })).toBe(signUpHref);
  });

  it('renders 28x28 2-tone Ludy brand SVGs for all 9 core apps', () => {
    for (const key of CORE_APP_KEYS) {
      const Logo = APP_LOGOS[key];
      const svg = renderToStaticMarkup(createElement(Logo, { className: 'size-7' }));
      expect(svg, `${key} viewBox`).toContain('viewBox="0 0 28 28"');
      expect(svg, `${key} aria-hidden`).toContain('aria-hidden="true"');
      expect(svg, `${key} --accent`).toContain('var(--accent)');
      expect(svg, `${key} --brand-spark`).toContain('var(--brand-spark)');
      expect(svg, `${key} no strokeWidth 2`).not.toMatch(/stroke-width="2(\.0+)?"/);
    }
  });

  it('implements desktop ProductsMenu with disclosure ARIA attributes, 3x3 grid and View all products link', () => {
    const src = readFileSync(join(LANDING, 'products-menu.tsx'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain("'use client'");
    expect(src).toContain('aria-expanded={open}');
    expect(src).toContain('aria-controls={panelId}');
    expect(src).toContain('id={panelId}');
    expect(src).toContain('grid-cols-3');
    expect(src).toContain('appCardHref(app.key');
    expect(src).toContain('href={allHref}');
    expect(src).toContain('onPointerEnter');
    expect(src).toContain('onPointerLeave');
    expect(src).toContain('openedByHover');
  });

  it('implements MobileMenu with grouped 9 core app links and >= 44px tap targets (min-h-11)', () => {
    const src = readFileSync(join(LANDING, 'mobile-menu.tsx'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain("'use client'");
    expect(src).toContain('productsLabel');
    expect(src).toContain('apps.map');
    expect(src).toContain('appCardHref(item.key');
    expect(src).toContain('href={allProductsHref}');
    const linkMatches = [...src.matchAll(/<a\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1] ?? '');
    expect(linkMatches.length).toBe(3);
    for (const className of linkMatches) {
      expect(className).toContain('min-h-11');
    }
  });

  it('wires ProductsMenu and MobileMenu into SiteHeader for home and subpages', () => {
    const header = readFileSync(join(LANDING, 'site-header.tsx'), 'utf8');
    expect(header).toContain('<ProductsMenu');
    expect(header).toContain('<MobileMenu');
    expect(header).toContain('allProductsHref = `${base}#apps`');
    expect(header).toContain('mega={nav.mega}');
    expect(header).toContain('apps={appCards.apps}');
  });

  it('enforces disclosure close on Escape (with focus return) and outside pointerdown', () => {
    for (const file of ['products-menu.tsx', 'mobile-menu.tsx']) {
      const src = readFileSync(join(LANDING, file), 'utf8');
      expect(src, file).toContain("event.key !== 'Escape'");
      expect(src, file).toContain('button.current?.focus()');
      expect(src, file).toContain("'pointerdown'");
    }
  });

  it('switches header nav and mobile menu at lg (1024px) with nowrap labels and dynamic footer year (#14092)', () => {
    const header = readFileSync(join(LANDING, 'site-header.tsx'), 'utf8');
    const mobile = readFileSync(join(LANDING, 'mobile-menu.tsx'), 'utf8');
    const products = readFileSync(join(LANDING, 'products-menu.tsx'), 'utf8');
    const footer = readFileSync(join(LANDING, 'site-footer.tsx'), 'utf8');

    expect(header).toContain('hidden items-center gap-1 lg:flex');
    expect(header).not.toContain('md:flex');
    expect(header).toContain('mobileOnly: true');
    expect(mobile).toContain('className="lg:hidden"');
    expect(mobile).not.toContain('md:hidden');
    expect(mobile).toContain("link.mobileOnly ? 'sm:hidden' : undefined");
    expect(products).toContain('whitespace-nowrap');

    // Every visible header text link (logo, section links, language toggle, sign in, sign up) prevents wrapping.
    const headerLinks = [...header.matchAll(/<a\b[\s\S]*?className="([^"]*)"/g)].map((m) => m[1] ?? '').filter((cls) => !cls.includes('sr-only'));
    expect(headerLinks.length).toBe(5);
    for (const className of headerLinks) {
      expect(className).toContain('whitespace-nowrap');
    }

    expect(footer).toContain('new Date().getUTCFullYear()');
    expect(footer).not.toContain('2026');
  });
});
