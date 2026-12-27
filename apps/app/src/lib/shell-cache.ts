// SPDX-License-Identifier: AGPL-3.0-only
// Strictly non-PII UI shell chrome cache (#11741): stores only allowlisted layout chrome preferences
// (never PII, emails, names, tokens, secrets, org slugs, or business/financial records) and wipes
// all shell chrome state on logout or user switch.
import { useSyncExternalStore } from 'react';
import { APP_RAIL_COLLAPSED_STORAGE_KEY, resetAppRailCollapsed, resetAppRailOrder } from './app-rail-prefs.ts';
import { parseOrgPathname } from './org-path.ts';
import { wipeQueryCache } from './query-cache-idb.ts';
import { SIDEBAR_COLLAPSED_STORAGE_KEY, resetSidebarCollapsed } from './sidebar-rail.ts';
import { VY_DOCK_MINIMIZED_STORAGE_KEY, resetVyDockMinimized } from './vy-floating-dock.ts';

export const SHELL_CHROME_STORAGE_KEY = 'ludy-shell-chrome-v1';
export const SHELL_CHROME_USER_KEY = 'ludy-shell-chrome-user-v1';

export const SHELL_ROUTE_KINDS = ['vy', 'messenger', 'teamwork', 'settings', 'overview', 'other'] as const;
export type ShellRouteKind = (typeof SHELL_ROUTE_KINDS)[number];

export interface ShellChromeMetadata {
  version: 1;
  vyBriefCollapsed: boolean;
  lastRouteKind: ShellRouteKind;
}

export type ShellStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const DEFAULT_CHROME: ShellChromeMetadata = Object.freeze({
  version: 1,
  vyBriefCollapsed: true,
  lastRouteKind: 'other',
});

const ROUTE_KIND_SET: ReadonlySet<string> = new Set(SHELL_ROUTE_KINDS);

const listeners = new Set<() => void>();
let memoryChrome: ShellChromeMetadata = DEFAULT_CHROME;
let storageWriteFailed = false;
let stopStorageListener: (() => void) | null = null;

function localStorageOrNull(): ShellStorageLike | null {
  try {
    return typeof window === 'undefined' ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function isSameChrome(a: ShellChromeMetadata, b: ShellChromeMetadata): boolean {
  return a.vyBriefCollapsed === b.vyBriefCollapsed && a.lastRouteKind === b.lastRouteKind;
}

function normalizeChrome(raw: unknown): ShellChromeMetadata {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_CHROME;
  const record = raw as Record<string, unknown>;
  if (record['version'] !== 1) return DEFAULT_CHROME;
  const vyBriefCollapsed = typeof record['vyBriefCollapsed'] === 'boolean' ? record['vyBriefCollapsed'] : true;
  const candidateKind = record['lastRouteKind'];
  const lastRouteKind: ShellRouteKind =
    typeof candidateKind === 'string' && ROUTE_KIND_SET.has(candidateKind)
      ? (candidateKind as ShellRouteKind)
      : 'other';
  if (vyBriefCollapsed === true && lastRouteKind === 'other') return DEFAULT_CHROME;
  return { version: 1, vyBriefCollapsed, lastRouteKind };
}

function parseStoredChrome(raw: string | null): ShellChromeMetadata {
  if (!raw) return DEFAULT_CHROME;
  try {
    return normalizeChrome(JSON.parse(raw));
  } catch {
    return DEFAULT_CHROME;
  }
}

/**
 * Classifies an org pathname into a non-sensitive UI route kind without retaining org slugs,
 * record identifiers, query strings, or hash fragments.
 */
export function classifyShellRouteKind(pathname: string): ShellRouteKind {
  const parsed = parseOrgPathname(pathname);
  if (!parsed) return 'other';
  const first = parsed.segments[0]?.toLowerCase();
  if (!first || first === 'vy') return 'vy';
  if (first === 'messenger') return 'messenger';
  if (first === 'my-work' || first === 'projects' || first === 'notes' || first === 'tasks' || first === 'meetings') {
    return 'teamwork';
  }
  if (first === 'settings') return 'settings';
  if (first === 'overview') return 'overview';
  return 'other';
}

/**
 * Computes a deterministic, non-reversible 64-bit hex fingerprint of an internal user ID so
 * user-switch detection never persists raw user identifiers or PII in browser storage.
 */
export function fingerprintUserId(userId: string): string {
  const trimmed = userId.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function readShellChromeCache(storage?: ShellStorageLike | null): ShellChromeMetadata {
  if (storage === undefined && storageWriteFailed) return memoryChrome;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (!store) return memoryChrome;
  try {
    const parsed = parseStoredChrome(store.getItem(SHELL_CHROME_STORAGE_KEY));
    if (storage === undefined) {
      if (!isSameChrome(memoryChrome, parsed)) {
        memoryChrome = parsed;
      }
      return memoryChrome;
    }
    return parsed;
  } catch {
    return storage === undefined ? memoryChrome : DEFAULT_CHROME;
  }
}

export function writeShellChromeCache(
  patch: Partial<Pick<ShellChromeMetadata, 'vyBriefCollapsed' | 'lastRouteKind'>>,
  storage?: ShellStorageLike | null,
): ShellChromeMetadata {
  const current = readShellChromeCache(storage);
  const next = normalizeChrome({
    version: 1,
    vyBriefCollapsed: patch.vyBriefCollapsed ?? current.vyBriefCollapsed,
    lastRouteKind: patch.lastRouteKind ?? current.lastRouteKind,
  });
  const changed = !isSameChrome(current, next);
  if (storage === undefined) {
    memoryChrome = next;
  }
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      // Strictly serialize only allowlisted non-PII fields.
      const serialized = JSON.stringify({
        version: 1 as const,
        vyBriefCollapsed: next.vyBriefCollapsed,
        lastRouteKind: next.lastRouteKind,
      });
      store.setItem(SHELL_CHROME_STORAGE_KEY, serialized);
      if (storage === undefined) storageWriteFailed = false;
    } catch {
      if (storage === undefined) storageWriteFailed = true;
    }
  }
  if (storage === undefined && changed) {
    notify();
  }
  return next;
}

/**
 * Wipes all non-PII shell chrome preferences and resets in-memory shell stores to defaults.
 * Must be called on logout and when a different authenticated user signs in on the same browser.
 */
export function clearShellChromeCache(
  storage?: ShellStorageLike | null,
  options: { skipQueryCacheWipe?: boolean | undefined } = {},
): void {
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      store.removeItem(SHELL_CHROME_STORAGE_KEY);
      store.removeItem(SHELL_CHROME_USER_KEY);
    } catch {
      // Ignore blocked storage during teardown.
    }
  }
  if (storage === undefined) {
    const hadChanges = !isSameChrome(memoryChrome, DEFAULT_CHROME);
    memoryChrome = DEFAULT_CHROME;
    storageWriteFailed = false;
    resetSidebarCollapsed();
    resetAppRailCollapsed();
    resetAppRailOrder();
    resetVyDockMinimized();
    if (!options.skipQueryCacheWipe) {
      void wipeQueryCache({ reason: 'logout' });
    }
    if (hadChanges) notify();
  } else {
    // Also wipe companion shell chrome keys when an explicit storage handle is passed (unit tests).
    try {
      store?.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
      store?.removeItem(APP_RAIL_COLLAPSED_STORAGE_KEY);
      store?.removeItem(VY_DOCK_MINIMIZED_STORAGE_KEY);
      resetAppRailOrder(undefined, store);
    } catch {
      // Ignore blocked storage.
    }
  }
}

/**
 * Reconciles the persisted opaque user fingerprint with the active authenticated user.
 * Returns `true` when a user switch was detected and the previous user's shell chrome cache was wiped.
 */
export function reconcileShellCacheUser(
  userId: string | null | undefined,
  options: {
    storage?: ShellStorageLike | null;
    onUserSwitch?: () => void;
    skipQueryCacheWipe?: boolean | undefined;
  } = {},
): boolean {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (!trimmed) return false;
  const store = options.storage !== undefined ? options.storage : localStorageOrNull();
  const nextFingerprint = fingerprintUserId(trimmed);
  let previousFingerprint: string | null = null;
  if (store) {
    try {
      previousFingerprint = store.getItem(SHELL_CHROME_USER_KEY);
    } catch {
      previousFingerprint = null;
    }
  }
  const switched = previousFingerprint !== null && previousFingerprint !== nextFingerprint;
  if (switched) {
    clearShellChromeCache(options.storage, { skipQueryCacheWipe: true });
    if (options.storage === undefined && !options.skipQueryCacheWipe) {
      void wipeQueryCache({ reason: 'user_switch' });
    }
    options.onUserSwitch?.();
  }
  if (store && previousFingerprint !== nextFingerprint) {
    try {
      store.setItem(SHELL_CHROME_USER_KEY, nextFingerprint);
    } catch {
      // Ignore storage quota / private mode failures.
    }
  }
  return switched;
}

function attachStorageSync(): void {
  if (stopStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryChrome = readShellChromeCache();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SHELL_CHROME_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    storageWriteFailed = false;
    const prev = memoryChrome;
    const next =
      event.key === SHELL_CHROME_STORAGE_KEY
        ? parseStoredChrome(event.newValue)
        : readShellChromeCache();
    if (!isSameChrome(prev, next)) {
      memoryChrome = next;
      notify();
    }
  };
  window.addEventListener('storage', onStorage);
  stopStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopStorageListener = null;
  };
}

export function subscribeShellChromeCache(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageSync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopStorageListener?.();
  };
}

function readVyBriefCollapsedSnapshot(): boolean {
  return readShellChromeCache().vyBriefCollapsed;
}

export function setVyBriefCollapsed(next: boolean | ((prev: boolean) => boolean)): void {
  const resolved = typeof next === 'function' ? next(readShellChromeCache().vyBriefCollapsed) : next;
  writeShellChromeCache({ vyBriefCollapsed: resolved });
}

export function useVyBriefCollapsed(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const collapsed = useSyncExternalStore(
    subscribeShellChromeCache,
    readVyBriefCollapsedSnapshot,
    () => true,
  );
  return [collapsed, setVyBriefCollapsed] as const;
}
