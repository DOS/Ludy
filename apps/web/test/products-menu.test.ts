// SPDX-License-Identifier: AGPL-3.0-only
// Desktop ProductsMenu and MobileMenu products group (#8826): renders all 6 product pages in APP_PAGES order
// with accessible disclosure attributes, coworker tags, 44px mobile tap targets, and Escape/outside-click close.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MobileMenu } from '../src/components/landing/mobile-menu';
import { ProductsMenu } from '../src/components/landing/products-menu';
import { SiteHeader } from '../src/components/landing/site-header';
import { en } from '../src/content/en';
import { APP_PAGES, type AppPageKey } from '../src/content/site';
import { vi } from '../src/content/vi';

const EXPECTED_ORDER: AppPageKey[] = ['teamwork', 'finance', 'crm', 'marketing', 'hr', 'sign'];

describe('ProductsMenu and MobileMenu (#8826)', () => {
  it('lists all 6 products in APP_PAGES order in both languages', () => {
    expect(Object.keys(APP_PAGES)).toEqual(EXPECTED_ORDER);
    for (const dict of [vi, en]) {
      expect(dict.nav.products.map((item) => item.key), dict.lang).toEqual(EXPECTED_ORDER);
      for (const item of dict.nav.products) {
        expect(item.name.length, `${dict.lang} ${item.key} name`).toBeGreaterThan(0);
        expect(item.summary.length, `${dict.lang} ${item.key} summary`).toBeGreaterThan(0);
        expect(item.coworker.length, `${dict.lang} ${item.key} coworker`).toBeGreaterThan(0);
      }
    }
  });

  it('renders desktop ProductsMenu with disclosure ARIA attributes, 6 product links and View all products', () => {
    for (const dict of [vi, en]) {
      const html = renderToStaticMarkup(
        createElement(ProductsMenu, {
          label: dict.nav.product,
          items: dict.nav.products,
          allHref: '/#san-pham',
          allLabel: dict.nav.viewAllProducts,
        }),
      );
      expect(html, dict.lang).toContain('aria-expanded="false"');
      const controls = html.match(/aria-controls="([^"]+)"/)?.[1];
      expect(controls, `${dict.lang} aria-controls`).toBeTruthy();
      expect(html, dict.lang).toContain(`id="${controls}"`);
      expect(html, dict.lang).toContain('grid-cols-2');
      for (const key of EXPECTED_ORDER) {
        expect(html, `${dict.lang} ${key}`).toContain(`href="${APP_PAGES[key].path}"`);
      }
      expect(html, dict.lang).toContain('href="/#san-pham"');
      expect(html, dict.lang).toContain(dict.nav.viewAllProducts);
    }
  });

  it('renders MobileMenu with grouped 6 product links and >= 44px tap targets (min-h-11)', () => {
    for (const dict of [vi, en]) {
      const html = renderToStaticMarkup(
        createElement(MobileMenu, {
          productsLabel: dict.nav.product,
          products: dict.nav.products,
          allProductsHref: '/#san-pham',
          allProductsLabel: dict.nav.viewAllProducts,
          links: [{ label: dict.nav.pricing, href: '/#bang-gia' }],
          openLabel: dict.nav.openMenu,
          closeLabel: dict.nav.closeMenu,
        }),
      );
      expect(html, dict.lang).toContain(dict.nav.product);
      expect(html, dict.lang).toContain(dict.nav.viewAllProducts);
      for (const key of EXPECTED_ORDER) {
        expect(html, `${dict.lang} ${key}`).toContain(`href="${APP_PAGES[key].path}"`);
      }
      const links = html.match(/<a\s[^>]*>/g) ?? [];
      expect(links.length, dict.lang).toBe(8);
      for (const link of links) {
        expect(link, `${dict.lang} tap target`).toContain('min-h-11');
      }
    }
  });

  it('wires ProductsMenu and MobileMenu into SiteHeader for home and subpages', () => {
    const homeHtml = renderToStaticMarkup(createElement(SiteHeader, { dict: vi }));
    expect(homeHtml).toContain('href="#san-pham"');
    const subHtml = renderToStaticMarkup(createElement(SiteHeader, { dict: en, linkToHome: true }));
    expect(subHtml).toContain('href="/#san-pham"');
    expect(subHtml).toContain('href="/crm"');
    expect(subHtml).toContain('href="/marketing"');
  });

  it('enforces disclosure close on Escape (with focus return) and outside pointerdown', () => {
    for (const file of ['products-menu.tsx', 'mobile-menu.tsx']) {
      const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'landing', file), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).toContain("'use client'");
      expect(src, file).toContain("event.key !== 'Escape'");
      expect(src, file).toContain('button.current?.focus()');
      expect(src, file).toContain("'pointerdown'");
    }
  });
});
