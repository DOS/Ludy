// SPDX-License-Identifier: AGPL-3.0-only
// Node/test catalog source: keeps both catalogs synchronously available for Vitest unit tests and TypeScript checks.
// In Vite dev/build, apps/app/vite.config.ts swaps this module for catalog-source.browser.ts so browsers only download
// the active locale on demand (#8173).
import type { CatalogShape } from './catalog.ts';
import type { Locale } from './locale.ts';
import { en } from './messages/en.ts';
import { vi, type Messages as SourceMessages } from './messages/vi.ts';

export type { SourceMessages };

// en.ts is checked against vi.ts key by key and argument by argument (catalog.ts), so it stands in for the Vietnamese
// message types use-intl is configured with.
export const SOURCE_CATALOGS: Record<Locale, SourceMessages> = {
  vi,
  en: en satisfies CatalogShape<SourceMessages> as unknown as SourceMessages,
};

export function isSourceCatalogLoaded(_locale: Locale): boolean {
  return true;
}

export function getLoadedSourceCatalog(locale: Locale): SourceMessages {
  return SOURCE_CATALOGS[locale];
}

export function loadSourceCatalog(locale: Locale): Promise<SourceMessages> {
  return Promise.resolve(SOURCE_CATALOGS[locale]);
}
