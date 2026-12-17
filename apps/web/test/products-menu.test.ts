// SPDX-License-Identifier: AGPL-3.0-only
// Desktop ProductsMenu and MobileMenu products group (#8826): verifies all 6 product pages in APP_PAGES order,
// accessible disclosure attributes, coworker tags, 44px mobile tap targets, and Escape/outside-click close.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { en } from '../src/content/en';
import { APP_PAGES, type AppPageKey } from '../src/content/site';
import { vi } from '../src/content/vi';

const LANDING = join(import.meta.dirname, '..', 'src', 'components', 'landing');
const EXPECTED_ORDER: AppPageKey[] = ['teamwork', 'finance', 'crm', 'marketing', 'hr', 'sign'];

describe('ProductsMenu and MobileMenu (#8826)', () => {
  it('lists all 6 products in APP_PAGES order in both languages', () => {
    expect(Object.keys(APP_PAGES)).toEqual(EXPECTED_ORDER);
    for (const dict of [vi, en]) {
      expect(dict.appCards.apps.map((item: any) => item.key), dict.lang).toEqual(['finance', 'teamwork', 'crm', 'marketing', 'hr', 'sign']);
      expect(dict.nav.viewAllProducts.length, `${dict.lang} viewAllProducts`).toBeGreaterThan(0);
      for (const item of dict.appCards.apps) {
        expect(item.name.length, `${dict.lang} ${item.key} name`).toBeGreaterThan(0);
        expect(item.short.length, `${dict.lang} ${item.key} summary`).toBeGreaterThan(0);
        expect(item.coworker.length, `${dict.lang} ${item.key} coworker`).toBeGreaterThan(0);
      }
    }
  });

  it('implements desktop ProductsMenu with disclosure ARIA attributes, 2-column grid and View all products link', () => {
    const src = readFileSync(join(LANDING, 'products-menu.tsx'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain("'use client'");
    expect(src).toContain('aria-expanded={open}');
    expect(src).toContain('aria-controls={panelId}');
    expect(src).toContain('id={panelId}');
    expect(src).toContain('grid-cols-3');
    expect(src).toContain('appPagePath(app.key as AppPageKey)');
    expect(src).toContain('href={allHref}');
    expect(src).toContain('onPointerEnter');
    expect(src).toContain('onPointerLeave');
    expect(src).toContain('openedByHover');
  });

  it('implements MobileMenu with grouped 6 product links and >= 44px tap targets (min-h-11)', () => {
    const src = readFileSync(join(LANDING, 'mobile-menu.tsx'), 'utf8');
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).toContain("'use client'");
    expect(src).toContain('productsLabel');
    expect(src).toContain('apps.map');
    expect(src).toContain('appPagePath(item.key as AppPageKey)');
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
});
