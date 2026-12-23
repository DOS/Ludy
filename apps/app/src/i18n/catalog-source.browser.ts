// SPDX-License-Identifier: AGPL-3.0-only
// Browser catalog source (aliased by apps/app/vite.config.ts): dynamically imports only the active locale's needed
// namespace chunks instead of loading the entire 1 MB monolith before first render (#8173, #12172).
import {
  initialChunksForPath,
  mergeCatalogPart,
  type LocaleChunkId,
} from './chunk-manifest.ts';
import type { Locale } from './locale.ts';
import type { Messages as SourceMessages } from './messages/vi.ts';

export type { SourceMessages };

const loadedCatalogs = new Map<Locale, Record<string, unknown>>();
const loadedChunks = new Map<Locale, Set<LocaleChunkId>>();
const pendingChunks = new Map<string, Promise<void>>();
// Every chunk requested in this session; switching locale downloads the exact same set so nothing flashes missing keys.
const activeChunks = new Set<LocaleChunkId>();
const catalogListeners = new Set<(locale: Locale) => void>();

function importChunk(locale: Locale, chunkId: LocaleChunkId): Promise<Record<string, unknown>> {
  if (locale === 'vi') {
    switch (chunkId) {
      case 'public-core': return import('virtual:ludy-i18n/vi/public-core').then((m) => m.default);
      case 'public-sign': return import('virtual:ludy-i18n/vi/public-sign').then((m) => m.default);
      case 'public-quote': return import('virtual:ludy-i18n/vi/public-quote').then((m) => m.default);
      case 'public-misc': return import('virtual:ludy-i18n/vi/public-misc').then((m) => m.default);
      case 'core': return import('virtual:ludy-i18n/vi/core').then((m) => m.default);
      case 'projects': return import('virtual:ludy-i18n/vi/projects').then((m) => m.default);
      case 'sign': return import('virtual:ludy-i18n/vi/sign').then((m) => m.default);
      case 'meetings': return import('virtual:ludy-i18n/vi/meetings').then((m) => m.default);
      case 'social': return import('virtual:ludy-i18n/vi/social').then((m) => m.default);
      case 'hr': return import('virtual:ludy-i18n/vi/hr').then((m) => m.default);
      case 'crm': return import('virtual:ludy-i18n/vi/crm').then((m) => m.default);
      case 'email-ads': return import('virtual:ludy-i18n/vi/email-ads').then((m) => m.default);
      case 'notes': return import('virtual:ludy-i18n/vi/notes').then((m) => m.default);
      case 'finance': return import('virtual:ludy-i18n/vi/finance').then((m) => m.default);
      case 'settings': return import('virtual:ludy-i18n/vi/settings').then((m) => m.default);
      case 'kernel-errors': return import('virtual:ludy-i18n/vi/kernel-errors').then((m) => m.default);
      case 'commands': return import('virtual:ludy-i18n/vi/commands').then((m) => m.default);
    }
  }
  switch (chunkId) {
    case 'public-core': return import('virtual:ludy-i18n/en/public-core').then((m) => m.default);
    case 'public-sign': return import('virtual:ludy-i18n/en/public-sign').then((m) => m.default);
    case 'public-quote': return import('virtual:ludy-i18n/en/public-quote').then((m) => m.default);
    case 'public-misc': return import('virtual:ludy-i18n/en/public-misc').then((m) => m.default);
    case 'core': return import('virtual:ludy-i18n/en/core').then((m) => m.default);
    case 'projects': return import('virtual:ludy-i18n/en/projects').then((m) => m.default);
    case 'sign': return import('virtual:ludy-i18n/en/sign').then((m) => m.default);
    case 'meetings': return import('virtual:ludy-i18n/en/meetings').then((m) => m.default);
    case 'social': return import('virtual:ludy-i18n/en/social').then((m) => m.default);
    case 'hr': return import('virtual:ludy-i18n/en/hr').then((m) => m.default);
    case 'crm': return import('virtual:ludy-i18n/en/crm').then((m) => m.default);
    case 'email-ads': return import('virtual:ludy-i18n/en/email-ads').then((m) => m.default);
    case 'notes': return import('virtual:ludy-i18n/en/notes').then((m) => m.default);
    case 'finance': return import('virtual:ludy-i18n/en/finance').then((m) => m.default);
    case 'settings': return import('virtual:ludy-i18n/en/settings').then((m) => m.default);
    case 'kernel-errors': return import('virtual:ludy-i18n/en/kernel-errors').then((m) => m.default);
    case 'commands': return import('virtual:ludy-i18n/en/commands').then((m) => m.default);
  }
}

function chunksSetFor(locale: Locale): Set<LocaleChunkId> {
  let set = loadedChunks.get(locale);
  if (!set) {
    set = new Set<LocaleChunkId>();
    loadedChunks.set(locale, set);
  }
  return set;
}

function notifyCatalogUpdated(locale: Locale): void {
  for (const listener of catalogListeners) listener(locale);
}

export function subscribeSourceCatalog(listener: (locale: Locale) => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function isSourceChunkLoaded(locale: Locale, chunkId: LocaleChunkId): boolean {
  return loadedChunks.get(locale)?.has(chunkId) ?? false;
}

export function isSourceCatalogLoaded(locale: Locale): boolean {
  const loaded = loadedChunks.get(locale);
  if (!loaded || loaded.size === 0) return false;
  if (activeChunks.size === 0) return true;
  for (const chunkId of activeChunks) {
    if (!loaded.has(chunkId)) return false;
  }
  return true;
}

export function getLoadedSourceCatalog(locale: Locale): SourceMessages {
  const entry = loadedCatalogs.get(locale);
  if (entry) return entry as unknown as SourceMessages;
  // Fall back to any already-loaded locale rather than throwing if a caller reads during an in-flight switch.
  const fallback = loadedCatalogs.values().next().value;
  if (fallback) return fallback as unknown as SourceMessages;
  throw new Error(`Locale catalog "${locale}" is not loaded yet. Call ensureLocaleLoaded() before rendering.`);
}

function loadSingleChunk(locale: Locale, chunkId: LocaleChunkId): Promise<void> {
  if (isSourceChunkLoaded(locale, chunkId)) return Promise.resolve();
  const key = `${locale}:${chunkId}`;
  let promise = pendingChunks.get(key);
  if (!promise) {
    promise = importChunk(locale, chunkId)
      .then((part) => {
        const current = loadedCatalogs.get(locale) ?? {};
        loadedCatalogs.set(locale, mergeCatalogPart(current, part));
        chunksSetFor(locale).add(chunkId);
        pendingChunks.delete(key);
        notifyCatalogUpdated(locale);
      })
      .catch((error: unknown) => {
        pendingChunks.delete(key);
        throw error;
      });
    pendingChunks.set(key, promise);
  }
  return promise;
}

export async function loadSourceChunks(locale: Locale, chunkIds: readonly LocaleChunkId[]): Promise<SourceMessages> {
  const unique: LocaleChunkId[] = [];
  for (const id of chunkIds) {
    activeChunks.add(id);
    if (!unique.includes(id)) unique.push(id);
  }
  await Promise.all(unique.map((id) => loadSingleChunk(locale, id)));
  return getLoadedSourceCatalog(locale);
}

export async function loadSourceCatalog(locale: Locale, pathname?: string): Promise<SourceMessages> {
  const currentPath = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
  for (const id of initialChunksForPath(currentPath)) activeChunks.add(id);
  // Re-check activeChunks after awaiting in case navigation requested additional chunks while a locale switch was in flight.
  while (true) {
    const missing = [...activeChunks].filter((id) => !isSourceChunkLoaded(locale, id));
    if (missing.length === 0) break;
    await loadSourceChunks(locale, missing);
  }
  return getLoadedSourceCatalog(locale);
}

// Proxy kept for API parity with catalog-source.ts; browser code reads loaded catalogs via getLoadedSourceCatalog().
export const SOURCE_CATALOGS: Record<Locale, SourceMessages> = new Proxy({} as Record<Locale, SourceMessages>, {
  get(_target, prop) {
    if (prop === 'vi' || prop === 'en') return getLoadedSourceCatalog(prop);
    return undefined;
  },
  ownKeys() {
    return [...loadedCatalogs.keys()];
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (prop === 'vi' || prop === 'en') {
      return { configurable: true, enumerable: true, value: getLoadedSourceCatalog(prop) };
    }
    return undefined;
  },
});
