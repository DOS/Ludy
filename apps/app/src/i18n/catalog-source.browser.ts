// SPDX-License-Identifier: AGPL-3.0-only
// Browser catalog source (aliased by apps/app/vite.config.ts): dynamically imports only the active locale chunk so
// users never download both vi.ts and en.ts on initial load (#8173).
import type { Locale } from './locale.ts';
import type { Messages as SourceMessages } from './messages/vi.ts';

export type { SourceMessages };

const loaded = new Map<Locale, SourceMessages>();
const pending = new Map<Locale, Promise<SourceMessages>>();

async function importCatalog(locale: Locale): Promise<SourceMessages> {
  if (locale === 'vi') {
    const mod = await import('./messages/vi.ts');
    return mod.vi;
  }
  const mod = await import('./messages/en.ts');
  // catalog-source.ts already checks `en satisfies CatalogShape<SourceMessages>` at compile time; avoid checking 36k+ keys twice in tsc.
  return mod.en as unknown as SourceMessages;
}

export function isSourceCatalogLoaded(locale: Locale): boolean {
  return loaded.has(locale);
}

export function getLoadedSourceCatalog(locale: Locale): SourceMessages {
  const entry = loaded.get(locale);
  if (entry) return entry;
  // Fall back to any already-loaded locale rather than throwing if a caller reads during an in-flight switch.
  const fallback = loaded.values().next().value;
  if (fallback) return fallback;
  throw new Error(`Locale catalog "${locale}" is not loaded yet. Call ensureLocaleLoaded() before rendering.`);
}

export function loadSourceCatalog(locale: Locale): Promise<SourceMessages> {
  const existing = loaded.get(locale);
  if (existing) return Promise.resolve(existing);
  let promise = pending.get(locale);
  if (!promise) {
    promise = importCatalog(locale)
      .then((catalog) => {
        loaded.set(locale, catalog);
        pending.delete(locale);
        return catalog;
      })
      .catch((error: unknown) => {
        pending.delete(locale);
        throw error;
      });
    pending.set(locale, promise);
  }
  return promise;
}

// Proxy kept for API parity with catalog-source.ts; browser code reads loaded catalogs via getLoadedSourceCatalog().
export const SOURCE_CATALOGS: Record<Locale, SourceMessages> = new Proxy({} as Record<Locale, SourceMessages>, {
  get(_target, prop) {
    if (prop === 'vi' || prop === 'en') return getLoadedSourceCatalog(prop);
    return undefined;
  },
  ownKeys() {
    return [...loaded.keys()];
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (prop === 'vi' || prop === 'en') {
      return { configurable: true, enumerable: true, value: getLoadedSourceCatalog(prop) };
    }
    return undefined;
  },
});
