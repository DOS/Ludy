// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #8173: apps/app must lazy-load route components and dynamically import only the active locale in
// browser builds so users do not download every route and both vi/en message catalogs upfront.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const routerSrc = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
const runtimeSrc = readFileSync(new URL('../src/i18n/runtime.ts', import.meta.url), 'utf8');
const browserCatalogSrc = readFileSync(new URL('../src/i18n/catalog-source.browser.ts', import.meta.url), 'utf8');
const viteConfigSrc = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');

describe('apps/app bundle splitting (#8173)', () => {
  it('lazy-loads every .tsx route component in router.tsx with zero static route imports', () => {
    const staticRouteImports = routerSrc
      .split('\n')
      .filter((line) => /^\s*import\s+(?!type\b).*from\s+['"]\.\/routes\/[^'"]+\.tsx['"]/.test(line));
    expect(staticRouteImports).toEqual([]);
    expect(routerSrc).toContain("lazyRouteComponent(() => import('./routes/org-layout.tsx'), 'OrgLayout')");
    expect(routerSrc).toContain("lazyRouteComponent(() => import('./routes/overview.tsx'), 'OverviewPage')");
    expect(routerSrc).toContain("lazyRouteComponent(() => import('./routes/quote-document.tsx'), 'QuoteDocumentPage')");
    expect(routerSrc).toContain("lazyRouteComponent(() => import('./routes/booking-page.tsx'), 'BookingPage')");
  });

  it('keeps vi.ts and en.ts out of static imports in i18n/runtime.ts and i18n/catalog-source.browser.ts', () => {
    const staticCatalogImport = /^\s*import\s+(?!type\b).*from\s+['"]\.\/messages\/(vi|en)\.ts['"]/m;
    expect(runtimeSrc).not.toMatch(staticCatalogImport);
    expect(browserCatalogSrc).not.toMatch(staticCatalogImport);
    expect(browserCatalogSrc).toContain("import('./messages/vi.ts')");
    expect(browserCatalogSrc).toContain("import('./messages/en.ts')");
  });

  it('aliases catalog-source.ts to catalog-source.browser.ts and configures manualChunks in vite.config.ts', () => {
    expect(viteConfigSrc).toContain('catalog-source.ts');
    expect(viteConfigSrc).toContain('catalog-source.browser.ts');
    expect(viteConfigSrc).toContain('manualChunks');
  });
});
