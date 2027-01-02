// SPDX-License-Identifier: AGPL-3.0-only
// Strictly non-PII UI shell chrome cache (#11741): stores only allowlisted layout chrome preferences
// (never PII, emails, names, tokens, secrets, org slugs, or business/financial records) and wipes
// all shell chrome state on logout or user switch.
import { useCallback, useSyncExternalStore } from 'react';
import {
  APP_RAIL_COLLAPSED_STORAGE_KEY,
  APP_RAIL_WIDTH_STORAGE_KEY,
  resetAppRailB1Preset,
  resetAppRailCollapsed,
  resetAppRailHidden,
  resetAppRailOrder,
  resetAppRailV2Migrated,
  resetAppRailWidth,
} from './app-rail-prefs.ts';
import { clearLastActiveVyThreadIds } from './coworker-chat-cache.ts';
import { parseOrgPathname } from './org-path.ts';
import {
  MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  resetMessengerSidebarCollapsed,
  resetSidebarCollapsed,
} from './sidebar-rail.ts';
import { resetStoredSidebarWidth } from './resizable-sidebar.ts';
import { VY_DOCK_MINIMIZED_STORAGE_KEY, resetVyDockMinimized } from './vy-floating-dock.ts';

export const SHELL_CHROME_STORAGE_KEY = 'ludy-shell-chrome-v1';
export const SHELL_CHROME_USER_KEY = 'ludy-shell-chrome-user-v1';
export const VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY = 'ludy:vy:left-sidebar-open';
export const VY_RIGHT_PANEL_OPEN_STORAGE_KEY = 'ludy:vy:right-panel-open';
export const VY_PINNED_THREADS_STORAGE_KEY = 'ludy:vy:pinned-threads';

const VY_PINNED_THREADS_MAX_PER_ORG = 50;
const VY_PINNED_THREADS_MAX_ORGS = 12;
const VY_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EMPTY_STRING_LIST: readonly string[] = Object.freeze([]);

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

const vyPanelListeners = new Set<() => void>();
let memoryVyLeftOpen = true;
let memoryVyRightOpen = true;
let memoryVyPinnedByOrg: Readonly<Record<string, readonly string[]>> = Object.freeze({});
let cachedPinnedRaw: string | null = null;
let vyPanelWriteFailed = false;
let stopVyPanelStorageListener: (() => void) | null = null;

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
export function clearShellChromeCache(storage?: ShellStorageLike | null): void {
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
    resetMessengerSidebarCollapsed();
    resetStoredSidebarWidth();
    resetAppRailCollapsed();
    resetAppRailWidth();
    resetAppRailOrder();
    resetAppRailHidden();
    resetAppRailV2Migrated();
    resetAppRailB1Preset();
    resetVyDockMinimized();
    resetVyWorkspaceChrome();
    clearLastActiveVyThreadIds();
    if (hadChanges) notify();
  } else {
    // Also wipe companion shell chrome keys when an explicit storage handle is passed (unit tests).
    try {
      store?.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
      store?.removeItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY);
      resetStoredSidebarWidth(undefined, store);
      store?.removeItem(APP_RAIL_COLLAPSED_STORAGE_KEY);
      store?.removeItem(APP_RAIL_WIDTH_STORAGE_KEY);
      store?.removeItem(VY_DOCK_MINIMIZED_STORAGE_KEY);
      store?.removeItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY);
      store?.removeItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY);
      store?.removeItem(VY_PINNED_THREADS_STORAGE_KEY);
      resetAppRailOrder(undefined, store);
      resetAppRailHidden(undefined, store);
      resetAppRailV2Migrated(undefined, store);
      resetAppRailB1Preset(undefined, store);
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
  options: { storage?: ShellStorageLike | null; onUserSwitch?: () => void } = {},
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
    clearShellChromeCache(options.storage);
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

function notifyVyPanel(): void {
  for (const listener of vyPanelListeners) listener();
}

function parseOpenPreference(raw: string | null, fallback = true): boolean {
  if (raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  return fallback;
}

function sanitizePinnedIds(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return EMPTY_STRING_LIST;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!VY_THREAD_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= VY_PINNED_THREADS_MAX_PER_ORG) break;
  }
  return out.length === 0 ? EMPTY_STRING_LIST : Object.freeze(out);
}

function isSamePinnedMap(
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const listA = a[key];
    const listB = b[key];
    if (!listA || !listB || listA.length !== listB.length) return false;
    for (let i = 0; i < listA.length; i += 1) {
      if (listA[i] !== listB[i]) return false;
    }
  }
  return true;
}

function parsePinnedMap(raw: string | null): Readonly<Record<string, readonly string[]>> {
  if (!raw) return Object.freeze({});
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.freeze({});
    const out: Record<string, readonly string[]> = {};
    let orgCount = 0;
    for (const [orgFp, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^[0-9a-f]{16}$/.test(orgFp)) continue;
      const ids = sanitizePinnedIds(value);
      if (ids.length === 0) continue;
      out[orgFp] = ids;
      orgCount += 1;
      if (orgCount >= VY_PINNED_THREADS_MAX_ORGS) break;
    }
    return Object.freeze(out);
  } catch {
    return Object.freeze({});
  }
}

export function readVyLeftSidebarOpen(storage?: ShellStorageLike | null): boolean {
  if (storage === undefined && vyPanelWriteFailed) return memoryVyLeftOpen;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (!store) return memoryVyLeftOpen;
  try {
    const parsed = parseOpenPreference(store.getItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY), true);
    if (storage === undefined) memoryVyLeftOpen = parsed;
    return parsed;
  } catch {
    return storage === undefined ? memoryVyLeftOpen : true;
  }
}

export function setVyLeftSidebarOpen(
  next: boolean | ((prev: boolean) => boolean),
  storage?: ShellStorageLike | null,
): boolean {
  const current = readVyLeftSidebarOpen(storage);
  const resolved = typeof next === 'function' ? next(current) : next;
  const changed = current !== resolved;
  if (storage === undefined) memoryVyLeftOpen = resolved;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      store.setItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY, resolved ? '1' : '0');
      if (storage === undefined) vyPanelWriteFailed = false;
    } catch {
      if (storage === undefined) vyPanelWriteFailed = true;
    }
  }
  if (storage === undefined && changed) notifyVyPanel();
  return resolved;
}

export function readVyRightPanelOpen(storage?: ShellStorageLike | null): boolean {
  if (storage === undefined && vyPanelWriteFailed) return memoryVyRightOpen;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (!store) return memoryVyRightOpen;
  try {
    const parsed = parseOpenPreference(store.getItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY), true);
    if (storage === undefined) memoryVyRightOpen = parsed;
    return parsed;
  } catch {
    return storage === undefined ? memoryVyRightOpen : true;
  }
}

export function setVyRightPanelOpen(
  next: boolean | ((prev: boolean) => boolean),
  storage?: ShellStorageLike | null,
): boolean {
  const current = readVyRightPanelOpen(storage);
  const resolved = typeof next === 'function' ? next(current) : next;
  const changed = current !== resolved;
  if (storage === undefined) memoryVyRightOpen = resolved;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      store.setItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY, resolved ? '1' : '0');
      if (storage === undefined) vyPanelWriteFailed = false;
    } catch {
      if (storage === undefined) vyPanelWriteFailed = true;
    }
  }
  if (storage === undefined && changed) notifyVyPanel();
  return resolved;
}

function readVyPinnedMap(storage?: ShellStorageLike | null): Readonly<Record<string, readonly string[]>> {
  if (storage === undefined && vyPanelWriteFailed) return memoryVyPinnedByOrg;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (!store) return memoryVyPinnedByOrg;
  try {
    const raw = store.getItem(VY_PINNED_THREADS_STORAGE_KEY);
    if (storage === undefined && raw === cachedPinnedRaw) {
      return memoryVyPinnedByOrg;
    }
    const parsed = parsePinnedMap(raw);
    if (storage === undefined) {
      cachedPinnedRaw = raw;
      if (!isSamePinnedMap(memoryVyPinnedByOrg, parsed)) {
        memoryVyPinnedByOrg = parsed;
      }
      return memoryVyPinnedByOrg;
    }
    return parsed;
  } catch {
    return storage === undefined ? memoryVyPinnedByOrg : Object.freeze({});
  }
}

/**
 * Reads local pinned thread IDs for an org (Slice 1 client fallback until Slice 2 DB-backed pinned_at).
 * Keyed by an opaque hash of orgId so browser storage never holds raw org IDs, org slugs, or thread titles.
 */
export function readVyPinnedThreadIds(orgId: string, storage?: ShellStorageLike | null): readonly string[] {
  const trimmedOrg = orgId.trim();
  if (!trimmedOrg) return EMPTY_STRING_LIST;
  const orgKey = fingerprintUserId(trimmedOrg);
  return readVyPinnedMap(storage)[orgKey] ?? EMPTY_STRING_LIST;
}

export function toggleVyPinnedThreadId(
  orgId: string,
  threadId: string,
  storage?: ShellStorageLike | null,
): readonly string[] {
  const trimmedOrg = orgId.trim();
  const trimmedThread = threadId.trim();
  if (!trimmedOrg || !VY_THREAD_ID_RE.test(trimmedThread)) return readVyPinnedThreadIds(orgId, storage);

  const orgKey = fingerprintUserId(trimmedOrg);
  const currentMap = readVyPinnedMap(storage);
  const currentList = currentMap[orgKey] ?? EMPTY_STRING_LIST;
  const exists = currentList.includes(trimmedThread);
  const nextList = exists
    ? currentList.filter((id) => id !== trimmedThread)
    : [trimmedThread, ...currentList].slice(0, VY_PINNED_THREADS_MAX_PER_ORG);

  const nextEntries = Object.entries(currentMap).filter(([key]) => key !== orgKey);
  if (nextList.length > 0) {
    nextEntries.unshift([orgKey, Object.freeze(nextList)]);
  }
  const trimmedEntries = nextEntries.slice(0, VY_PINNED_THREADS_MAX_ORGS);
  const nextMap: Readonly<Record<string, readonly string[]>> = Object.freeze(Object.fromEntries(trimmedEntries));

  if (storage === undefined) memoryVyPinnedByOrg = nextMap;
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      if (trimmedEntries.length === 0) {
        store.removeItem(VY_PINNED_THREADS_STORAGE_KEY);
        if (storage === undefined) cachedPinnedRaw = null;
      } else {
        const serialized = JSON.stringify(nextMap);
        store.setItem(VY_PINNED_THREADS_STORAGE_KEY, serialized);
        if (storage === undefined) cachedPinnedRaw = serialized;
      }
      if (storage === undefined) vyPanelWriteFailed = false;
    } catch {
      if (storage === undefined) vyPanelWriteFailed = true;
    }
  }
  if (storage === undefined) notifyVyPanel();
  return nextMap[orgKey] ?? EMPTY_STRING_LIST;
}

export function resetVyWorkspaceChrome(storage?: ShellStorageLike | null): void {
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (store) {
    try {
      store.removeItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY);
      store.removeItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY);
      store.removeItem(VY_PINNED_THREADS_STORAGE_KEY);
    } catch {
      // Ignore blocked storage during cleanup.
    }
  }
  if (storage === undefined) {
    const hadChanges =
      memoryVyLeftOpen !== true || memoryVyRightOpen !== true || Object.keys(memoryVyPinnedByOrg).length > 0;
    memoryVyLeftOpen = true;
    memoryVyRightOpen = true;
    memoryVyPinnedByOrg = Object.freeze({});
    cachedPinnedRaw = null;
    vyPanelWriteFailed = false;
    if (hadChanges) notifyVyPanel();
  }
}

function attachVyPanelStorageSync(): void {
  if (stopVyPanelStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryVyLeftOpen = readVyLeftSidebarOpen();
  memoryVyRightOpen = readVyRightPanelOpen();
  memoryVyPinnedByOrg = readVyPinnedMap();
  const onStorage = (event: StorageEvent) => {
    if (
      event.key !== VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY &&
      event.key !== VY_RIGHT_PANEL_OPEN_STORAGE_KEY &&
      event.key !== VY_PINNED_THREADS_STORAGE_KEY &&
      event.key !== null
    ) {
      return;
    }
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    vyPanelWriteFailed = false;
    const prevLeft = memoryVyLeftOpen;
    const prevRight = memoryVyRightOpen;
    const prevPinned = memoryVyPinnedByOrg;
    const nextLeft =
      event.key === VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY
        ? parseOpenPreference(event.newValue, true)
        : readVyLeftSidebarOpen();
    const nextRight =
      event.key === VY_RIGHT_PANEL_OPEN_STORAGE_KEY
        ? parseOpenPreference(event.newValue, true)
        : readVyRightPanelOpen();
    const nextPinned =
      event.key === VY_PINNED_THREADS_STORAGE_KEY ? parsePinnedMap(event.newValue) : readVyPinnedMap();
    if (event.key === VY_PINNED_THREADS_STORAGE_KEY) {
      cachedPinnedRaw = event.newValue;
    }
    const changed =
      prevLeft !== nextLeft || prevRight !== nextRight || !isSamePinnedMap(prevPinned, nextPinned);
    if (changed) {
      memoryVyLeftOpen = nextLeft;
      memoryVyRightOpen = nextRight;
      memoryVyPinnedByOrg = nextPinned;
      notifyVyPanel();
    }
  };
  window.addEventListener('storage', onStorage);
  stopVyPanelStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopVyPanelStorageListener = null;
  };
}

function subscribeVyPanelCache(listener: () => void): () => void {
  vyPanelListeners.add(listener);
  attachVyPanelStorageSync();
  return () => {
    vyPanelListeners.delete(listener);
    if (vyPanelListeners.size === 0) stopVyPanelStorageListener?.();
  };
}

function readVyLeftSidebarOpenSnapshot(): boolean {
  return readVyLeftSidebarOpen();
}

function readVyRightPanelOpenSnapshot(): boolean {
  return readVyRightPanelOpen();
}

function updateVyLeftSidebarOpen(next: boolean | ((prev: boolean) => boolean)): void {
  void setVyLeftSidebarOpen(next);
}

function updateVyRightPanelOpen(next: boolean | ((prev: boolean) => boolean)): void {
  void setVyRightPanelOpen(next);
}

export function useVyLeftSidebarOpen(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const open = useSyncExternalStore(subscribeVyPanelCache, readVyLeftSidebarOpenSnapshot, () => true);
  return [open, updateVyLeftSidebarOpen] as const;
}

export function useVyRightPanelOpen(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const open = useSyncExternalStore(subscribeVyPanelCache, readVyRightPanelOpenSnapshot, () => true);
  return [open, updateVyRightPanelOpen] as const;
}

export function useVyPinnedThreadIds(orgId: string): readonly string[] {
  const getSnapshot = useCallback(() => readVyPinnedThreadIds(orgId), [orgId]);
  return useSyncExternalStore(subscribeVyPanelCache, getSnapshot, () => EMPTY_STRING_LIST);
}
