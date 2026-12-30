// SPDX-License-Identifier: AGPL-3.0-only
// Browser catalog source (aliased by apps/app/vite.config.ts): dynamically imports only the active locale's needed
// namespace chunks instead of loading the entire 1 MB monolith before first render (#8173, #12172).
import {
  initialChunksForPath,
  mergeCatalogPart,
  type LocaleChunkId,
} from './chunk-manifest.ts';
import { resolveSubdomainInternalPathname } from '../lib/public-portal-url.ts';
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
      case 'public-core': return import('./chunks/vi/public-core.ts').then((m) => m.default);
      case 'public-sign': return import('./chunks/vi/public-sign.ts').then((m) => m.default);
      case 'public-quote': return import('./chunks/vi/public-quote.ts').then((m) => m.default);
      case 'public-misc': return import('./chunks/vi/public-misc.ts').then((m) => m.default);
      case 'core': return import('./chunks/vi/core.ts').then((m) => m.default);
      case 'projects': return import('./chunks/vi/projects.ts').then((m) => m.default);
      case 'sign': return import('./chunks/vi/sign.ts').then((m) => m.default);
      case 'meetings': return import('./chunks/vi/meetings.ts').then((m) => m.default);
      case 'social': return import('./chunks/vi/social.ts').then((m) => m.default);
      case 'hr': return import('./chunks/vi/hr.ts').then((m) => m.default);
      case 'crm': return import('./chunks/vi/crm.ts').then((m) => m.default);
      case 'email-ads': return import('./chunks/vi/email-ads.ts').then((m) => m.default);
      case 'notes': return import('./chunks/vi/notes.ts').then((m) => m.default);
      case 'finance': return import('./chunks/vi/finance.ts').then((m) => m.default);
      case 'settings': return import('./chunks/vi/settings.ts').then((m) => m.default);
      case 'kernel-errors': return import('./chunks/vi/kernel-errors.ts').then((m) => m.default);
      case 'commands': return import('./chunks/vi/commands.ts').then((m) => m.default);
    }
  }
  switch (chunkId) {
    case 'public-core': return import('./chunks/en/public-core.ts').then((m) => m.default);
    case 'public-sign': return import('./chunks/en/public-sign.ts').then((m) => m.default);
    case 'public-quote': return import('./chunks/en/public-quote.ts').then((m) => m.default);
    case 'public-misc': return import('./chunks/en/public-misc.ts').then((m) => m.default);
    case 'core': return import('./chunks/en/core.ts').then((m) => m.default);
    case 'projects': return import('./chunks/en/projects.ts').then((m) => m.default);
    case 'sign': return import('./chunks/en/sign.ts').then((m) => m.default);
    case 'meetings': return import('./chunks/en/meetings.ts').then((m) => m.default);
    case 'social': return import('./chunks/en/social.ts').then((m) => m.default);
    case 'hr': return import('./chunks/en/hr.ts').then((m) => m.default);
    case 'crm': return import('./chunks/en/crm.ts').then((m) => m.default);
    case 'email-ads': return import('./chunks/en/email-ads.ts').then((m) => m.default);
    case 'notes': return import('./chunks/en/notes.ts').then((m) => m.default);
    case 'finance': return import('./chunks/en/finance.ts').then((m) => m.default);
    case 'settings': return import('./chunks/en/settings.ts').then((m) => m.default);
    case 'kernel-errors': return import('./chunks/en/kernel-errors.ts').then((m) => m.default);
    case 'commands': return import('./chunks/en/commands.ts').then((m) => m.default);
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
  const rawPath = pathname ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
  const currentPath = resolveSubdomainInternalPathname(rawPath);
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
