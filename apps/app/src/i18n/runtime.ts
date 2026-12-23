// The active locale and its messages, kept outside React so non-component code (API errors, the startup screen)
// translates too, and React follows it through useSyncExternalStore (provider.tsx). The preference is stored in this
// browser only; it is a display setting, not account data.
import { createTranslator } from 'use-intl';
import { readMigratedItem, writeMigratedItem } from '../lib/storage-migrate.ts';
import { brandCatalog, brandName, subscribeBrand } from './brand.ts';
import {
  SOURCE_CATALOGS,
  getLoadedSourceCatalog,
  isSourceCatalogLoaded,
  isSourceChunkLoaded,
  loadSourceCatalog,
  loadSourceChunks,
  subscribeSourceCatalog,
  type SourceMessages,
} from './catalog-source.ts';
import type { LocaleChunkId } from './chunk-manifest.ts';
import { LEGACY_LOCALE_STORAGE_KEY, LOCALE_STORAGE_KEY, isLocale, resolveLocale, type Locale } from './locale.ts';

export { SOURCE_CATALOGS, type SourceMessages, type LocaleChunkId };

// The messages use-intl is given: the source catalog with the product name filled in at runtime (brand.ts).
// At the type level, branded placeholders are stripped lazily per leaf in use-intl-types.d.ts (#11923).
export type Messages = SourceMessages;

export function sourceCatalog(locale: Locale): SourceMessages {
  return getLoadedSourceCatalog(locale);
}

export function isLocaleLoaded(locale: Locale = activeLocale()): boolean {
  return isSourceCatalogLoaded(locale);
}

export function isLocaleChunkLoaded(chunkId: LocaleChunkId, locale: Locale = activeLocale()): boolean {
  return isSourceChunkLoaded(locale, chunkId);
}

export function ensureLocaleLoaded(locale: Locale = activeLocale(), pathname?: string): Promise<SourceMessages> {
  return loadSourceCatalog(locale, pathname);
}

export function ensureLocaleChunksLoaded(
  chunkIds: readonly LocaleChunkId[],
  locale: Locale = activeLocale(),
): Promise<SourceMessages> {
  return loadSourceChunks(locale, chunkIds);
}

const filled = new Map<Locale, { brand: string; messages: Messages }>();
let version = 0;
const catalogListeners = new Set<() => void>();

export function catalogVersion(): number {
  return version;
}

export function subscribeCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

// The catalog of a locale with the current product name, made once per locale and name.
export function catalog(locale: Locale): Messages {
  const brand = brandName();
  let entry = filled.get(locale);
  if (entry?.brand !== brand) {
    entry = { brand, messages: brandCatalog(getLoadedSourceCatalog(locale) as Record<string, unknown>, brand) as unknown as Messages };
    filled.set(locale, entry);
  }
  return entry.messages;
}

function localStorageOrNull(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

function readStoredLocale(): string | null {
  try {
    return readMigratedItem(localStorage, LOCALE_STORAGE_KEY, LEGACY_LOCALE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeLocale(locale: Locale): void {
  try {
    writeMigratedItem(localStorage, LOCALE_STORAGE_KEY, LEGACY_LOCALE_STORAGE_KEY, locale);
  } catch {
    // Storage may be unavailable (private mode); the choice then lasts until the page is reloaded.
  }
}

function browserLanguages(): readonly string[] {
  return typeof navigator === 'undefined' ? [] : navigator.languages;
}

// Resolved on first use, so importing this module (in tests, for example) touches no browser storage.
let active: Locale | null = null;
let desired: Locale | null = null;
const listeners = new Set<() => void>();

export function activeLocale(): Locale {
  active ??= resolveLocale(readStoredLocale(), browserLanguages());
  return active;
}

function commitLocale(locale: Locale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  if (locale === active) return;
  active = locale;
  for (const listener of listeners) listener();
}

// <html lang> follows the active locale, so screen readers and the browser's own UI use it.
// When switching to a locale whose catalog chunk is not loaded yet in the browser, keep the current catalog active
// until the dynamic import resolves so the UI never flashes missing keys or throws (#8173).
function applyLocale(locale: Locale): void {
  desired = locale;
  if (isSourceCatalogLoaded(locale)) {
    commitLocale(locale);
    return;
  }
  if (typeof document !== 'undefined' && (active === null || active === locale)) {
    document.documentElement.lang = locale;
  }
  void loadSourceCatalog(locale)
    .then(() => {
      if (desired !== locale) return;
      if (!isSourceCatalogLoaded(locale)) {
        applyLocale(locale);
        return;
      }
      commitLocale(locale);
    })
    .catch(() => {
      // Keep the currently loaded locale active if the chunk download fails (e.g. offline).
    });
}

// Saves the user's choice and makes it the active locale; every subscriber (the React tree) re-renders.
export function setActiveLocale(locale: Locale): void {
  storeLocale(locale);
  applyLocale(locale);
}

// Calls `listener` after every change of the active locale. Returns the unsubscribe function.
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Sets <html lang> and follows the choice made in other tabs of this browser: localStorage fires `storage` in every
// other tab when one tab saves `ludy-locale`. A removed or unknown value falls back to the browser languages.
// Returns the function that stops listening.
export function startLocaleSync(target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window): () => void {
  applyLocale(activeLocale());
  const onStorage = (event: StorageEvent) => {
    // key null: the whole storage was cleared. sessionStorage fires the same event; only localStorage holds the choice.
    if (event.key !== LOCALE_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    applyLocale(isLocale(event.newValue) ? event.newValue : resolveLocale(null, browserLanguages()));
  };
  target.addEventListener('storage', onStorage);
  return () => target.removeEventListener('storage', onStorage);
}

export function translatorFor(locale: Locale) {
  return createTranslator({ locale, messages: catalog(locale) });
}

// A translator over the whole catalog, as useTranslations() returns it; pure helpers take one as an argument.
export type Translate = ReturnType<typeof translatorFor>;

const translators = new Map<Locale, Translate>();
// A new product name makes new translators.
subscribeBrand(() => translators.clear());
// A newly loaded lazy locale chunk invalidates cached branded catalogs and translators (#12172).
subscribeSourceCatalog((locale) => {
  filled.delete(locale);
  translators.delete(locale);
  if (locale === active || active === null) {
    version += 1;
    for (const listener of catalogListeners) listener();
  }
});

// A translator for the active locale, for code outside React components. One per locale, made on first use.
export function translator(): Translate {
  const locale = activeLocale();
  let t = translators.get(locale);
  if (!t) {
    t = translatorFor(locale);
    translators.set(locale, t);
  }
  return t;
}
