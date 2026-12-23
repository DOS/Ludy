// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #8173 and #12172: apps/app must lazy-load route components and dynamically import only the
// active locale's needed namespace chunks in browser builds so users do not download every route, both vi/en catalogs,
// or the entire 1 MB locale monolith upfront.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const routerSrc = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
const runtimeSrc = readFileSync(new URL('../src/i18n/runtime.ts', import.meta.url), 'utf8');
const browserCatalogSrc = readFileSync(new URL('../src/i18n/catalog-source.browser.ts', import.meta.url), 'utf8');
const viteConfigSrc = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');

describe('apps/app bundle splitting (#8173, #12172)', () => {
  it('lazy-loads every .tsx route component in router.tsx with zero static route imports', () => {
    const staticRouteImports = routerSrc
      .split('\n')
      .filter((line) => /^\s*import\s+(?!type\b).*from\s+['"]\.\/routes\/[^'"]+\.tsx['"]/.test(line));
    expect(staticRouteImports).toEqual([]);
    expect(routerSrc).toContain("lazyPage(['core'], () => import('./routes/org-layout.tsx'), 'OrgLayout')");
    expect(routerSrc).toContain("() => import('./routes/overview.tsx'), 'OverviewPage'");
    expect(routerSrc).toContain("lazyPage(['public-core', 'public-quote'], () => import('./routes/quote-document.tsx'), 'QuoteDocumentPage')");
    expect(routerSrc).toContain("lazyPage(['public-core', 'public-misc'], () => import('./routes/booking-page.tsx'), 'BookingPage')");
    expect(routerSrc).toContain("lazyPage(['public-core', 'public-sign'], () => import('./routes/sign-ceremony.tsx'), 'SignCeremonyPage')");
  });

  it('keeps vi.ts and en.ts out of static and monolith runtime imports in browser catalog loader', () => {
    const staticCatalogImport = /^\s*import\s+(?!type\b).*from\s+['"]\.\/messages\/(vi|en)\.ts['"]/m;
    const monolithDynamicImport = /import\(\s*['"]\.\/messages\/(vi|en)\.ts['"]\s*\)/;
    expect(runtimeSrc).not.toMatch(staticCatalogImport);
    expect(browserCatalogSrc).not.toMatch(staticCatalogImport);
    expect(browserCatalogSrc).not.toMatch(monolithDynamicImport);
    expect(browserCatalogSrc).toContain("import('virtual:ludy-i18n/vi/core')");
    expect(browserCatalogSrc).toContain("import('virtual:ludy-i18n/en/core')");
    expect(browserCatalogSrc).toContain("import('virtual:ludy-i18n/vi/public-core')");
    expect(browserCatalogSrc).toContain("import('virtual:ludy-i18n/en/public-core')");
  });

  it('aliases catalog-source.ts to catalog-source.browser.ts, wires i18nSplitPlugin, and configures manualChunks in vite.config.ts', () => {
    expect(viteConfigSrc).toContain('catalog-source.ts');
    expect(viteConfigSrc).toContain('catalog-source.browser.ts');
    expect(viteConfigSrc).toContain('i18nSplitPlugin');
    expect(viteConfigSrc).toContain('manualChunks');
  });
});
