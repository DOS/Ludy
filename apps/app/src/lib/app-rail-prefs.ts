// SPDX-License-Identifier: AGPL-3.0-only
// Desktop appRail collapse state (#4519) and per-org app order (#13236): persisted per device in
// localStorage, SSR-safe, storage-error-safe, synced across tabs, and guarded for the `[` focus shortcut.
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { appOfModule, modulesOfApp } from '@ludy/kernel-contract';
import { APP_ORDER, hasAlwaysOnItem, type AppId } from './apps.ts';

export const APP_RAIL_COLLAPSED_STORAGE_KEY = 'ludy-app-rail-collapsed';
export const APP_RAIL_WIDTH_STORAGE_KEY = 'ludy-app-rail-width';
export const APP_RAIL_ORDER_STORAGE_PREFIX = 'ludy-app-rail-order:';
export const APP_RAIL_HIDDEN_STORAGE_PREFIX = 'ludy-app-rail-hidden:';
export const APP_RAIL_V2_MIGRATED_STORAGE_PREFIX = 'ludy-app-rail-v2-migrated:';
export const APP_RAIL_B1_PRESET_STORAGE_PREFIX = 'ludy-app-rail-b1-preset:';
export const APP_RAIL_PENDING_PINS_STORAGE_PREFIX = 'ludy-app-rail-pending-pins:';
const LEGACY_TEAMWORK_APP_ID = 'teamwork';
const APP_RAIL_PINS_PREFIX_FOR_MIGRATION = 'ludy-app-rail-pins-v1:';

export const DEFAULT_COLLABORATION_APP_IDS: readonly AppId[] = Object.freeze([
  'messenger',
  'mail',
  'calendar',
  'meetings',
  'work',
  'notes',
]);

export const BUSINESS_SUITE_APP_IDS: readonly AppId[] = Object.freeze([
  'finance',
  'crm',
  'marketing',
  'hr',
  'sign',
  'analytics',
]);

const SOLO_EXCLUDED_MODULE_IDS = ['social', 'crm', 'ads', 'email', 'hr', 'sign'] as const;

export interface AppRailPresetContext {
  /** Active org member role when verified (`owner`, `admin`, `member`, `viewer`). */
  readonly role?: string | undefined;
  /** Currently enabled module IDs for the active org (used to detect `solo` preset). */
  readonly installedModules?: readonly string[] | undefined;
  /** Optional suite app IDs to consider; defaults to all BUSINESS_SUITE_APP_IDS so later-enabled suites stay in Hub. */
  readonly installedSuiteIds?: readonly AppId[] | undefined;
}

export const PROMOTED_COLLABORATION_APP_IDS: readonly AppId[] = Object.freeze([
  'mail',
  'calendar',
  'meetings',
  'work',
  'notes',
]);

const LEGACY_PIN_PATH_BY_PROMOTED_APP: Readonly<Record<string, AppId>> = Object.freeze({
  '/$slug/mail': 'mail',
  '/$slug/calendar': 'calendar',
  '/$slug/meetings': 'meetings',
  '/$slug/tasks': 'work',
  '/$slug/notes': 'notes',
});

export const APP_RAIL_COMPACT_WIDTH = 76;
export const APP_RAIL_SNAP_THRESHOLD = 116;
export const APP_RAIL_EXPANDED_MIN_WIDTH = 168;
export const APP_RAIL_EXPANDED_DEFAULT_WIDTH = 200;
export const APP_RAIL_EXPANDED_MAX_WIDTH = 224;

export type AppRailOrderStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> &
  Partial<Pick<Storage, 'key'>> & {
    readonly length?: number;
  };

const VALID_APP_IDS: ReadonlySet<string> = new Set(APP_ORDER);
const BUSINESS_SUITE_APP_ID_SET: ReadonlySet<AppId> = new Set(BUSINESS_SUITE_APP_IDS);
const EMPTY_APP_ORDER: readonly AppId[] = Object.freeze([]);

const listeners = new Set<() => void>();
let memoryCollapsed = true;
let storageWriteFailed = false;
let stopStorageListener: (() => void) | null = null;

function localStorageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseStoredCollapsed(value: string | null): boolean {
  if (value === null) return true; // Default is collapsed
  return value === '1' || value === 'true';
}

export function readAppRailCollapsed(): boolean {
  if (storageWriteFailed) return memoryCollapsed;
  const store = localStorageOrNull();
  if (!store) return memoryCollapsed;
  try {
    const raw = store.getItem(APP_RAIL_COLLAPSED_STORAGE_KEY);
    return parseStoredCollapsed(raw);
  } catch {
    return memoryCollapsed;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function setAppRailCollapsed(next: boolean | ((prev: boolean) => boolean)): void {
  const resolved = typeof next === 'function' ? next(readAppRailCollapsed()) : next;
  memoryCollapsed = resolved;
  const store = localStorageOrNull();
  if (store) {
    try {
      if (resolved) store.setItem(APP_RAIL_COLLAPSED_STORAGE_KEY, '1');
      else store.setItem(APP_RAIL_COLLAPSED_STORAGE_KEY, '0');
      storageWriteFailed = false;
    } catch {
      // Storage unavailable (private mode or blocked quota): keep in memory for this session
      // without letting readAppRailCollapsed overwrite it with stale localStorage.getItem values.
      storageWriteFailed = true;
    }
  }
  notify();
}

export function resetAppRailCollapsed(): void {
  const prev = memoryCollapsed;
  memoryCollapsed = true;
  storageWriteFailed = false;
  const store = localStorageOrNull();
  if (store) {
    try {
      store.removeItem(APP_RAIL_COLLAPSED_STORAGE_KEY);
    } catch {
      // Ignore blocked storage during logout/user-switch cleanup.
    }
  }
  if (prev !== true) notify();
}

function attachStorageSync(): void {
  if (stopStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryCollapsed = readAppRailCollapsed();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== APP_RAIL_COLLAPSED_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    storageWriteFailed = false;
    const prev = memoryCollapsed;
    const next = event.key === APP_RAIL_COLLAPSED_STORAGE_KEY ? parseStoredCollapsed(event.newValue) : readAppRailCollapsed();
    if (next !== prev) {
      memoryCollapsed = next;
      notify();
    }
  };
  window.addEventListener('storage', onStorage);
  stopStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopStorageListener = null;
  };
}

function subscribeAppRailCollapsed(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageSync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopStorageListener?.();
  };
}

export function useAppRailCollapsed(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const collapsed = useSyncExternalStore(subscribeAppRailCollapsed, readAppRailCollapsed, () => true);
  return [collapsed, setAppRailCollapsed] as const;
}

const widthListeners = new Set<() => void>();
let memoryWidth = APP_RAIL_EXPANDED_DEFAULT_WIDTH;
let widthStorageWriteFailed = false;
let stopWidthStorageListener: (() => void) | null = null;

export function clampAppRailExpandedWidth(width: number): number {
  if (!Number.isFinite(width)) return APP_RAIL_EXPANDED_DEFAULT_WIDTH;
  return Math.max(APP_RAIL_EXPANDED_MIN_WIDTH, Math.min(APP_RAIL_EXPANDED_MAX_WIDTH, Math.round(width)));
}

export function resolveAppRailDragSnap(pointerWidth: number): { collapsed: boolean; width: number } {
  if (!Number.isFinite(pointerWidth) || pointerWidth < APP_RAIL_SNAP_THRESHOLD) {
    return { collapsed: true, width: APP_RAIL_COMPACT_WIDTH };
  }
  return { collapsed: false, width: clampAppRailExpandedWidth(pointerWidth) };
}

function parseStoredWidth(value: string | null): number {
  if (value === null) return APP_RAIL_EXPANDED_DEFAULT_WIDTH;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return APP_RAIL_EXPANDED_DEFAULT_WIDTH;
  return clampAppRailExpandedWidth(parsed);
}

export function readAppRailWidth(): number {
  if (widthStorageWriteFailed) return memoryWidth;
  const store = localStorageOrNull();
  if (!store) return memoryWidth;
  try {
    return parseStoredWidth(store.getItem(APP_RAIL_WIDTH_STORAGE_KEY));
  } catch {
    return memoryWidth;
  }
}

function notifyWidth(): void {
  for (const listener of widthListeners) listener();
}

export function setAppRailWidth(next: number | ((prev: number) => number)): void {
  const current = readAppRailWidth();
  const resolved = clampAppRailExpandedWidth(typeof next === 'function' ? next(current) : next);
  memoryWidth = resolved;
  const store = localStorageOrNull();
  if (store) {
    try {
      store.setItem(APP_RAIL_WIDTH_STORAGE_KEY, String(resolved));
      widthStorageWriteFailed = false;
    } catch {
      widthStorageWriteFailed = true;
    }
  }
  notifyWidth();
}

export function resetAppRailWidth(): void {
  const prev = memoryWidth;
  memoryWidth = APP_RAIL_EXPANDED_DEFAULT_WIDTH;
  widthStorageWriteFailed = false;
  const store = localStorageOrNull();
  if (store) {
    try {
      store.removeItem(APP_RAIL_WIDTH_STORAGE_KEY);
    } catch {
      // Ignore blocked storage during logout/user-switch cleanup.
    }
  }
  if (prev !== APP_RAIL_EXPANDED_DEFAULT_WIDTH) notifyWidth();
}

function attachWidthStorageSync(): void {
  if (stopWidthStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryWidth = readAppRailWidth();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== APP_RAIL_WIDTH_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    widthStorageWriteFailed = false;
    const prev = memoryWidth;
    const next = event.key === APP_RAIL_WIDTH_STORAGE_KEY ? parseStoredWidth(event.newValue) : readAppRailWidth();
    if (next !== prev) {
      memoryWidth = next;
      notifyWidth();
    }
  };
  window.addEventListener('storage', onStorage);
  stopWidthStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopWidthStorageListener = null;
  };
}

function subscribeAppRailWidth(listener: () => void): () => void {
  widthListeners.add(listener);
  attachWidthStorageSync();
  return () => {
    widthListeners.delete(listener);
    if (widthListeners.size === 0) stopWidthStorageListener?.();
  };
}

export function useAppRailWidth(): readonly [number, (next: number | ((prev: number) => number)) => void] {
  const width = useSyncExternalStore(
    subscribeAppRailWidth,
    readAppRailWidth,
    () => APP_RAIL_EXPANDED_DEFAULT_WIDTH,
  );
  return [width, setAppRailWidth] as const;
}

const memoryOrderByKey = new Map<string, readonly AppId[]>();
const orderWriteFailedKeys = new Set<string>();
const orderSnapshotCache = new Map<string, { raw: string; ids: readonly AppId[] }>();
const orderListenersByKey = new Map<string, Set<() => void>>();
let stopOrderStorageListener: (() => void) | null = null;

function isKnownAppId(value: unknown): value is AppId {
  return typeof value === 'string' && VALID_APP_IDS.has(value);
}

function normalizeAppOrder(raw: unknown): readonly AppId[] {
  if (!Array.isArray(raw)) return EMPTY_APP_ORDER;
  const seen = new Set<AppId>();
  const out: AppId[] = [];
  for (const item of raw) {
    if (!isKnownAppId(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length === 0 ? EMPTY_APP_ORDER : Object.freeze(out);
}

function parseStoredOrder(raw: string | null): readonly AppId[] {
  if (raw === null) return EMPTY_APP_ORDER;
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeAppOrder(parsed);
  } catch {
    return EMPTY_APP_ORDER;
  }
}

function isSameAppIdList(a: readonly AppId[], b: readonly AppId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function appRailOrderStorageKey(orgKey: string | null | undefined): string | null {
  const trimmed = typeof orgKey === 'string' ? orgKey.trim() : '';
  if (!trimmed) return null;
  return `${APP_RAIL_ORDER_STORAGE_PREFIX}${encodeURIComponent(trimmed)}`;
}

export function appRailV2MigratedStorageKey(orgKey: string | null | undefined): string | null {
  const trimmed = typeof orgKey === 'string' ? orgKey.trim() : '';
  if (!trimmed) return null;
  return `${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}${encodeURIComponent(trimmed)}`;
}

const v2MigratedMemoryKeys = new Set<string>();
const b1PresetMemoryKeys = new Set<string>();
const memoryPendingPinsByKey = new Map<string, readonly AppId[]>();
const pendingPinsWriteFailedKeys = new Set<string>();

export function appRailB1PresetStorageKey(orgKey: string | null | undefined): string | null {
  const trimmed = typeof orgKey === 'string' ? orgKey.trim() : '';
  if (!trimmed) return null;
  return `${APP_RAIL_B1_PRESET_STORAGE_PREFIX}${encodeURIComponent(trimmed)}`;
}

export function appRailPendingPinsStorageKey(orgKey: string | null | undefined): string | null {
  const trimmed = typeof orgKey === 'string' ? orgKey.trim() : '';
  if (!trimmed) return null;
  return `${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}${encodeURIComponent(trimmed)}`;
}

function readPendingAppRailPins(
  pendingKey: string,
  store: AppRailOrderStorageLike | null,
  useBrowserStore: boolean,
): readonly AppId[] {
  if (useBrowserStore && pendingPinsWriteFailedKeys.has(pendingKey)) {
    return memoryPendingPinsByKey.get(pendingKey) ?? EMPTY_APP_ORDER;
  }
  if (!store) return EMPTY_APP_ORDER;
  try {
    const raw = store.getItem(pendingKey);
    if (raw === null) return EMPTY_APP_ORDER;
    return parseStoredOrder(raw);
  } catch {
    return useBrowserStore ? (memoryPendingPinsByKey.get(pendingKey) ?? EMPTY_APP_ORDER) : EMPTY_APP_ORDER;
  }
}

function writePendingAppRailPins(
  pendingKey: string,
  ids: readonly AppId[],
  store: AppRailOrderStorageLike | null,
  useBrowserStore: boolean,
): void {
  const normalized = normalizeAppOrder(ids);
  if (useBrowserStore) {
    if (normalized.length === 0) memoryPendingPinsByKey.delete(pendingKey);
    else memoryPendingPinsByKey.set(pendingKey, normalized);
  }
  if (!store) return;
  try {
    if (normalized.length === 0) store.removeItem(pendingKey);
    else store.setItem(pendingKey, JSON.stringify(normalized));
    if (useBrowserStore) pendingPinsWriteFailedKeys.delete(pendingKey);
  } catch {
    if (useBrowserStore) pendingPinsWriteFailedKeys.add(pendingKey);
  }
}

function removePendingAppRailPin(orgKey: string | null | undefined, appId: AppId): void {
  const pendingKey = appRailPendingPinsStorageKey(orgKey);
  if (!pendingKey) return;
  const store = localStorageOrNull();
  const current = readPendingAppRailPins(pendingKey, store, true);
  if (!current.includes(appId)) return;
  writePendingAppRailPins(pendingKey, current.filter((id) => id !== appId), store, true);
}

/**
 * Clears pending explicit rail pin(s) queued before Model B1 preset seeding for one organization
 * when `orgKey` is passed, or across every organization when omitted (logout/user-switch cleanup).
 */
export function resetAppRailPendingPins(
  orgKey?: string | null,
  storage?: AppRailOrderStorageLike | null,
): void {
  const useBrowserStore = storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : storage;

  if (orgKey !== undefined) {
    const key = appRailPendingPinsStorageKey(orgKey);
    if (!key) return;
    if (useBrowserStore) {
      memoryPendingPinsByKey.delete(key);
      pendingPinsWriteFailedKeys.delete(key);
    }
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during cleanup.
      }
    }
    return;
  }

  const keysToRemove = new Set<string>(useBrowserStore ? memoryPendingPinsByKey.keys() : []);
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const candidate = store.key(i);
        if (typeof candidate === 'string' && candidate.startsWith(APP_RAIL_PENDING_PINS_STORAGE_PREFIX)) {
          keysToRemove.add(candidate);
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  if (useBrowserStore) {
    memoryPendingPinsByKey.clear();
    pendingPinsWriteFailedKeys.clear();
  }
  if (store) {
    for (const candidate of keysToRemove) {
      try {
        store.removeItem(candidate);
      } catch {
        // Ignore individual removal errors during cleanup.
      }
    }
  }
}

/**
 * Infers the `solo` org kind from enabled modules (ADR-0053): `finance` on while all team
 * suites (`social`, `crm`, `ads`, `email`, `hr`, `sign`) are off.
 */
export function isSoloOrgPreset(installedModules?: readonly string[] | undefined): boolean {
  if (!installedModules || installedModules.length === 0) return false;
  if (!installedModules.includes('finance')) return false;
  return SOLO_EXCLUDED_MODULE_IDS.every((modId) => !installedModules.includes(modId));
}

/**
 * Computes the Model B1 default hidden Business Suite IDs for a fresh org/user (#13691).
 * Daily collaboration apps and `ai` are never hidden. `solo` orgs and `team` `owner`/`admin`
 * members auto-pin `finance`; `member` and `viewer` roles start with the lean 7-icon daily rail.
 */
export function computeDefaultHiddenSuites(context: AppRailPresetContext = {}): AppId[] {
  const suiteSet = new Set<AppId>(BUSINESS_SUITE_APP_IDS);
  const candidates: AppId[] = context.installedSuiteIds
    ? context.installedSuiteIds.filter((id) => suiteSet.has(id))
    : [...BUSINESS_SUITE_APP_IDS];
  const autoPinFinance =
    isSoloOrgPreset(context.installedModules) ||
    context.role === 'owner' ||
    context.role === 'admin';
  const pinned = new Set<AppId>(autoPinFinance ? ['finance'] : []);
  const seen = new Set<AppId>();
  const hidden: AppId[] = [];
  for (const id of candidates) {
    if (seen.has(id) || pinned.has(id)) continue;
    seen.add(id);
    hidden.push(id);
  }
  return hidden;
}

function hasAnyStoredLegacyPinsForOrg(store: AppRailOrderStorageLike, encodedOrgKey: string): boolean {
  const suffix = `:${encodedOrgKey}`;
  if (typeof store.length !== 'number' || typeof store.key !== 'function') return false;
  for (let i = 0; i < store.length; i += 1) {
    try {
      const candidate = store.key(i);
      if (
        typeof candidate === 'string' &&
        candidate.startsWith(APP_RAIL_PINS_PREFIX_FOR_MIGRATION) &&
        candidate.endsWith(suffix)
      ) {
        const raw = store.getItem(candidate);
        if (!raw) continue;
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const items = (parsed as Record<string, unknown>)['items'];
          if (Array.isArray(items) && items.length > 0) return true;
        }
      }
    } catch {
      // Ignore individual storage or parse errors.
    }
  }
  return false;
}

/**
 * Seeds Model B1 default hidden Business Suites once per org per device for genuinely fresh
 * users/orgs (including Slice 1 fresh users who only have the v2 migration marker).
 * Existing users with any saved `order`, `hidden`, or legacy/server pins are never modified.
 */
export function ensureAppRailB1Preset(
  orgKey: string | null | undefined,
  context: AppRailPresetContext,
  options?: {
    storage?: AppRailOrderStorageLike | null;
    hasLegacyPins?: boolean | undefined;
    notify?: boolean | undefined;
  },
): boolean {
  const presetKey = appRailB1PresetStorageKey(orgKey);
  const orderKey = appRailOrderStorageKey(orgKey);
  const hiddenKey = appRailHiddenStorageKey(orgKey);
  if (!presetKey || !orderKey || !hiddenKey) return false;
  const useBrowserStore = options?.storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : (options.storage ?? null);
  if (!store) return false;
  if (useBrowserStore && b1PresetMemoryKeys.has(presetKey)) return false;
  try {
    if (store.getItem(presetKey) === '1') {
      if (useBrowserStore) b1PresetMemoryKeys.add(presetKey);
      return false;
    }
  } catch {
    return false;
  }

  let hasExistingOrder = false;
  let hasExistingHidden = false;
  try {
    hasExistingOrder = store.getItem(orderKey) !== null;
    hasExistingHidden = store.getItem(hiddenKey) !== null;
  } catch {
    return false;
  }
  const encodedOrg = encodeURIComponent(orgKey!.trim());
  const hasExistingPins =
    options?.hasLegacyPins !== undefined
      ? options.hasLegacyPins
      : hasAnyStoredLegacyPinsForOrg(store, encodedOrg);

  const shouldSkipSeeding = hasExistingOrder || hasExistingHidden || hasExistingPins;
  const pendingKey = appRailPendingPinsStorageKey(orgKey);
  let appliedPreset = false;
  let hiddenWriteFailed = false;
  if (!shouldSkipSeeding) {
    const pendingPins = pendingKey ? readPendingAppRailPins(pendingKey, store, useBrowserStore) : EMPTY_APP_ORDER;
    const pendingSet = new Set<AppId>(pendingPins);
    const defaultHidden = computeDefaultHiddenSuites(context).filter((id) => !pendingSet.has(id));
    try {
      if (defaultHidden.length > 0) {
        const serialized = JSON.stringify(defaultHidden);
        store.setItem(hiddenKey, serialized);
        if (useBrowserStore) {
          hiddenSnapshotCache.set(hiddenKey, { raw: serialized, ids: Object.freeze(defaultHidden) });
          memoryHiddenByKey.set(hiddenKey, Object.freeze(defaultHidden));
          hiddenWriteFailedKeys.delete(hiddenKey);
        }
        appliedPreset = true;
      }
    } catch {
      hiddenWriteFailed = true;
      if (useBrowserStore && defaultHidden.length > 0) {
        hiddenWriteFailedKeys.add(hiddenKey);
        memoryHiddenByKey.set(hiddenKey, Object.freeze(defaultHidden));
        appliedPreset = true;
      }
    }
  }

  if (useBrowserStore) b1PresetMemoryKeys.add(presetKey);
  if (!hiddenWriteFailed) {
    try {
      store.setItem(presetKey, '1');
      resetAppRailPendingPins(orgKey, options?.storage);
    } catch {
      // Keep marker in memory for this session if storage writes are blocked.
    }
  }

  if (useBrowserStore && options?.notify && appliedPreset) {
    notifyHiddenKeyListeners(hiddenKey);
  }
  return appliedPreset;
}

/**
 * Restores an org's AppRail hidden suites to the Model B1 default preset and marks the preset
 * applied so reloading preserves the reset state (#13691).
 */
export function resetAppRailToPreset(
  orgKey: string | null | undefined,
  context: AppRailPresetContext,
  options?: {
    storage?: AppRailOrderStorageLike | null;
    notify?: boolean | undefined;
  },
): readonly AppId[] {
  const presetKey = appRailB1PresetStorageKey(orgKey);
  const hiddenKey = appRailHiddenStorageKey(orgKey);
  if (!presetKey || !hiddenKey) return EMPTY_APP_ORDER;
  const useBrowserStore = options?.storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : (options.storage ?? null);
  const defaultHidden = Object.freeze(computeDefaultHiddenSuites(context));
  resetAppRailPendingPins(orgKey, options?.storage);
  if (useBrowserStore) {
    b1PresetMemoryKeys.add(presetKey);
    if (defaultHidden.length === 0) {
      memoryHiddenByKey.delete(hiddenKey);
      hiddenSnapshotCache.delete(hiddenKey);
    } else {
      memoryHiddenByKey.set(hiddenKey, defaultHidden);
    }
  }
  if (store) {
    try {
      if (defaultHidden.length === 0) {
        store.removeItem(hiddenKey);
        if (useBrowserStore) hiddenSnapshotCache.delete(hiddenKey);
      } else {
        const serialized = JSON.stringify(defaultHidden);
        store.setItem(hiddenKey, serialized);
        if (useBrowserStore) hiddenSnapshotCache.set(hiddenKey, { raw: serialized, ids: defaultHidden });
      }
      store.setItem(presetKey, '1');
      if (useBrowserStore) hiddenWriteFailedKeys.delete(hiddenKey);
    } catch {
      if (useBrowserStore) hiddenWriteFailedKeys.add(hiddenKey);
    }
  }
  if (useBrowserStore && options?.notify !== false) {
    notifyHiddenKeyListeners(hiddenKey);
  }
  return defaultHidden;
}

/**
 * Clears Model B1 preset marker(s) for one organization when `orgKey` is passed, or across
 * every organization when omitted (used during logout and user-switch cache cleanup).
 */
export function resetAppRailB1Preset(
  orgKey?: string | null,
  storage?: AppRailOrderStorageLike | null,
): void {
  const useBrowserStore = storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : storage;

  if (orgKey !== undefined) {
    const key = appRailB1PresetStorageKey(orgKey);
    if (!key) return;
    resetAppRailPendingPins(orgKey, storage);
    if (useBrowserStore) b1PresetMemoryKeys.delete(key);
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during cleanup.
      }
    }
    return;
  }

  resetAppRailPendingPins(undefined, storage);
  const keysToRemove = new Set<string>(useBrowserStore ? b1PresetMemoryKeys : []);
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const candidate = store.key(i);
        if (typeof candidate === 'string' && candidate.startsWith(APP_RAIL_B1_PRESET_STORAGE_PREFIX)) {
          keysToRemove.add(candidate);
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  if (useBrowserStore) b1PresetMemoryKeys.clear();
  if (store) {
    for (const candidate of keysToRemove) {
      try {
        store.removeItem(candidate);
      } catch {
        // Ignore individual removal errors during cleanup.
      }
    }
  }
}

function readRawStringArray(store: AppRailOrderStorageLike, key: string): string[] | null {
  try {
    const raw = store.getItem(key);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return null;
  }
}

function readLegacyPinnedPromotedApps(
  store: AppRailOrderStorageLike,
  encodedOrgKey: string,
  explicitPinnedPaths?: readonly string[],
): Set<AppId> {
  const pinnedApps = new Set<AppId>();
  const collect = (paths: readonly string[]) => {
    for (const p of paths) {
      if (Object.hasOwn(LEGACY_PIN_PATH_BY_PROMOTED_APP, p)) {
        const appId = LEGACY_PIN_PATH_BY_PROMOTED_APP[p];
        if (appId) pinnedApps.add(appId);
      }
    }
  };
  if (explicitPinnedPaths) {
    collect(explicitPinnedPaths);
    return pinnedApps;
  }
  const suffix = `:${encodedOrgKey}`;
  if (typeof store.length === 'number' && typeof store.key === 'function') {
    for (let i = 0; i < store.length; i += 1) {
      try {
        const candidate = store.key(i);
        if (
          typeof candidate === 'string' &&
          candidate.startsWith(APP_RAIL_PINS_PREFIX_FOR_MIGRATION) &&
          candidate.endsWith(suffix)
        ) {
          const raw = store.getItem(candidate);
          if (!raw) continue;
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const items = (parsed as Record<string, unknown>)['items'];
            if (Array.isArray(items)) {
              collect(items.filter((item): item is string => typeof item === 'string'));
            }
          }
        }
      } catch {
        // Ignore individual storage or JSON parse errors during migration.
      }
    }
  }
  return pinnedApps;
}

function expandLegacyAppList(
  rawList: readonly string[],
  excludeWhenExpanding: ReadonlySet<AppId> = new Set(),
): AppId[] {
  const seen = new Set<AppId>();
  const out: AppId[] = [];
  const push = (id: AppId) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const item of rawList) {
    if (item === LEGACY_TEAMWORK_APP_ID) {
      for (const promoted of PROMOTED_COLLABORATION_APP_IDS) {
        if (!excludeWhenExpanding.has(promoted)) push(promoted);
      }
    } else if (isKnownAppId(item)) {
      push(item);
    }
  }
  return out;
}

/**
 * One-time, non-destructive migration expanding legacy `'teamwork'` in per-org `order` and
 * `hidden` localStorage entries into the five standalone collaboration apps (`mail`, `calendar`,
 * `meetings`, `work`, `notes`) in place (#13691).
 *
 * `app-rail-prefs` is keyed by org slug while `app-rail-pins` is keyed by org ID, so when
 * `rawHidden` contains `'teamwork'` and the caller has not yet provided `legacyPinnedPaths`
 * from the verified `{ orgId, userId }` scope, this function still expands `order` immediately
 * (so reordering never drops `'teamwork'`) but holds both `hidden` expansion and the migration
 * marker until the real pin scope is passed.
 */
export function migrateAppRailPrefsV2(
  orgKey: string | null | undefined,
  options?: {
    storage?: AppRailOrderStorageLike | null;
    legacyPinnedPaths?: readonly string[];
    notify?: boolean;
  },
): boolean {
  const markerKey = appRailV2MigratedStorageKey(orgKey);
  const orderKey = appRailOrderStorageKey(orgKey);
  const hiddenKey = appRailHiddenStorageKey(orgKey);
  if (!markerKey || !orderKey || !hiddenKey) return false;
  const useBrowserStore = options?.storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : (options.storage ?? null);
  if (!store) return false;
  if (useBrowserStore && v2MigratedMemoryKeys.has(markerKey)) return false;
  try {
    if (store.getItem(markerKey) === '1') {
      if (useBrowserStore) v2MigratedMemoryKeys.add(markerKey);
      return false;
    }
  } catch {
    return false;
  }

  const trimmedOrg = orgKey!.trim();
  const encodedOrg = encodeURIComponent(trimmedOrg);
  const rawOrder = readRawStringArray(store, orderKey);
  const rawHidden = readRawStringArray(store, hiddenKey);
  let migratedOrder = false;
  let migratedHidden = false;

  if (rawOrder && rawOrder.includes(LEGACY_TEAMWORK_APP_ID)) {
    const expandedOrder = expandLegacyAppList(rawOrder);
    try {
      if (expandedOrder.length === 0) {
        store.removeItem(orderKey);
      } else {
        const serialized = JSON.stringify(expandedOrder);
        store.setItem(orderKey, serialized);
        if (useBrowserStore) {
          orderSnapshotCache.set(orderKey, { raw: serialized, ids: Object.freeze(expandedOrder) });
          memoryOrderByKey.set(orderKey, Object.freeze(expandedOrder));
        }
      }
      migratedOrder = true;
    } catch {
      if (useBrowserStore) {
        orderWriteFailedKeys.add(orderKey);
        memoryOrderByKey.set(orderKey, Object.freeze(expandedOrder));
      }
    }
  }

  const hasLegacyHiddenTeamwork = Boolean(rawHidden && rawHidden.includes(LEGACY_TEAMWORK_APP_ID));
  const waitingForOrgScopedPins = hasLegacyHiddenTeamwork && options?.legacyPinnedPaths === undefined;

  if (hasLegacyHiddenTeamwork && !waitingForOrgScopedPins) {
    const pinnedPromoted = readLegacyPinnedPromotedApps(store, encodedOrg, options?.legacyPinnedPaths);
    const expandedHidden = expandLegacyAppList(rawHidden!, pinnedPromoted);
    try {
      if (expandedHidden.length === 0) {
        store.removeItem(hiddenKey);
        if (useBrowserStore) {
          hiddenSnapshotCache.delete(hiddenKey);
          memoryHiddenByKey.delete(hiddenKey);
        }
      } else {
        const serialized = JSON.stringify(expandedHidden);
        store.setItem(hiddenKey, serialized);
        if (useBrowserStore) {
          hiddenSnapshotCache.set(hiddenKey, { raw: serialized, ids: Object.freeze(expandedHidden) });
          memoryHiddenByKey.set(hiddenKey, Object.freeze(expandedHidden));
        }
      }
      migratedHidden = true;
    } catch {
      if (useBrowserStore) {
        hiddenWriteFailedKeys.add(hiddenKey);
        memoryHiddenByKey.set(hiddenKey, Object.freeze(expandedHidden));
      }
    }
  }

  // Persist the v2 marker only on explicit migration calls (with legacyPinnedPaths) or when a
  // legacy value was actually migrated, so passive read-path calls during logout navigation
  // never rewrite ludy-app-rail-v2-migrated:* right after clearShellChromeCache() wipes it.
  const shouldPersistMarker =
    !waitingForOrgScopedPins &&
    (migratedOrder || migratedHidden || options?.legacyPinnedPaths !== undefined);
  if (shouldPersistMarker) {
    if (useBrowserStore) v2MigratedMemoryKeys.add(markerKey);
    try {
      store.setItem(markerKey, '1');
    } catch {
      // Keep marker in memory for this session if storage writes are blocked.
    }
  }

  if (useBrowserStore && options?.notify) {
    if (migratedOrder) notifyOrderKeyListeners(orderKey);
    if (migratedHidden) notifyHiddenKeyListeners(hiddenKey);
  }
  return migratedOrder || migratedHidden;
}

/**
 * Clears v2 rail migration marker(s) for one organization when `orgKey` is passed, or across
 * every organization when omitted (used during logout and user-switch cache cleanup).
 */
export function resetAppRailV2Migrated(
  orgKey?: string | null,
  storage?: AppRailOrderStorageLike | null,
): void {
  const useBrowserStore = storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : storage;

  if (orgKey !== undefined) {
    const key = appRailV2MigratedStorageKey(orgKey);
    if (!key) return;
    if (useBrowserStore) v2MigratedMemoryKeys.delete(key);
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during cleanup.
      }
    }
    return;
  }

  const keysToRemove = new Set<string>(useBrowserStore ? v2MigratedMemoryKeys : []);
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const candidate = store.key(i);
        if (typeof candidate === 'string' && candidate.startsWith(APP_RAIL_V2_MIGRATED_STORAGE_PREFIX)) {
          keysToRemove.add(candidate);
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  if (useBrowserStore) v2MigratedMemoryKeys.clear();
  if (store) {
    for (const candidate of keysToRemove) {
      try {
        store.removeItem(candidate);
      } catch {
        // Ignore individual removal errors during cleanup.
      }
    }
  }
}

/**
 * Merges a persisted app ID order with the org's currently installed apps:
 * preserves valid saved IDs in order, appends newly installed apps in default order,
 * and silently ignores uninstalled or unknown IDs.
 */
export function applyAppRailOrder<T extends { id: AppId }>(
  apps: readonly T[],
  savedOrder: readonly AppId[],
): T[] {
  if (savedOrder.length === 0 || apps.length <= 1) return [...apps];
  const byId = new Map<AppId, T>();
  for (const app of apps) {
    if (!byId.has(app.id)) byId.set(app.id, app);
  }
  const seen = new Set<AppId>();
  const ordered: T[] = [];
  for (const id of savedOrder) {
    if (seen.has(id)) continue;
    const match = byId.get(id);
    if (match) {
      seen.add(id);
      ordered.push(match);
    }
  }
  for (const app of apps) {
    if (!seen.has(app.id)) {
      seen.add(app.id);
      ordered.push(app);
    }
  }
  return ordered;
}

/**
 * Moves `sourceId` immediately before or after `targetId` within `currentIds`.
 * Returns a fresh array unchanged when either ID is missing or `sourceId === targetId`.
 */
export function reorderAppRailIds(
  currentIds: readonly AppId[],
  sourceId: AppId,
  targetId: AppId,
  position: 'before' | 'after' = 'before',
): AppId[] {
  if (sourceId === targetId) return [...currentIds];
  if (!currentIds.includes(sourceId) || !currentIds.includes(targetId)) return [...currentIds];
  const withoutSource = currentIds.filter((id) => id !== sourceId);
  const targetIndex = withoutSource.indexOf(targetId);
  if (targetIndex === -1) return [...currentIds];
  const insertAt = position === 'after' ? targetIndex + 1 : targetIndex;
  withoutSource.splice(insertAt, 0, sourceId);
  return withoutSource;
}

/**
 * Merges a newly reordered list of currently visible app IDs back into `savedOrder` so any
 * temporarily hidden apps (module off or role-restricted) keep their relative saved position.
 */
export function mergeVisibleAppRailOrder(
  savedOrder: readonly AppId[],
  nextVisibleIds: readonly AppId[],
): AppId[] {
  if (savedOrder.length === 0) return [...nextVisibleIds];
  const visibleSet = new Set<AppId>(nextVisibleIds);
  const merged: AppId[] = [];
  const emitted = new Set<AppId>();
  let visibleCursor = 0;

  for (const id of savedOrder) {
    if (visibleSet.has(id)) {
      const replacement = nextVisibleIds[visibleCursor];
      if (replacement !== undefined) {
        merged.push(replacement);
        emitted.add(replacement);
        visibleCursor += 1;
      }
    } else if (!emitted.has(id)) {
      merged.push(id);
      emitted.add(id);
    }
  }

  while (visibleCursor < nextVisibleIds.length) {
    const remaining = nextVisibleIds[visibleCursor]!;
    if (!emitted.has(remaining)) {
      merged.push(remaining);
      emitted.add(remaining);
    }
    visibleCursor += 1;
  }

  return merged;
}

/**
 * Steps a single app ID up or down by one slot within `currentIds`.
 */
export function moveAppRailId(
  currentIds: readonly AppId[],
  id: AppId,
  direction: 'up' | 'down',
): AppId[] {
  const index = currentIds.indexOf(id);
  if (index === -1) return [...currentIds];
  const nextIndex = direction === 'up' ? index - 1 : index + 1;
  if (nextIndex < 0 || nextIndex >= currentIds.length) return [...currentIds];
  const next = [...currentIds];
  next.splice(index, 1);
  next.splice(nextIndex, 0, id);
  return next;
}

function notifyOrderKeyListeners(key: string): void {
  const set = orderListenersByKey.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function notifyAllOrderListeners(): void {
  for (const set of orderListenersByKey.values()) {
    for (const listener of set) listener();
  }
}

export function readAppRailOrder(orgKey: string | null | undefined): readonly AppId[] {
  const key = appRailOrderStorageKey(orgKey);
  if (!key) return EMPTY_APP_ORDER;
  if (orderWriteFailedKeys.has(key)) return memoryOrderByKey.get(key) ?? EMPTY_APP_ORDER;
  const store = localStorageOrNull();
  if (!store) return memoryOrderByKey.get(key) ?? EMPTY_APP_ORDER;
  migrateAppRailPrefsV2(orgKey);
  try {
    const raw = store.getItem(key);
    if (raw === null) return EMPTY_APP_ORDER;
    const cached = orderSnapshotCache.get(key);
    if (cached && cached.raw === raw) return cached.ids;
    const ids = parseStoredOrder(raw);
    orderSnapshotCache.set(key, { raw, ids });
    return ids;
  } catch {
    return memoryOrderByKey.get(key) ?? EMPTY_APP_ORDER;
  }
}

export function setAppRailOrder(
  orgKey: string | null | undefined,
  ids: readonly AppId[],
): readonly AppId[] {
  const key = appRailOrderStorageKey(orgKey);
  if (!key) return EMPTY_APP_ORDER;
  migrateAppRailPrefsV2(orgKey);
  const normalized = normalizeAppOrder(ids);
  memoryOrderByKey.set(key, normalized);
  const store = localStorageOrNull();
  if (store) {
    try {
      if (normalized.length === 0) {
        store.removeItem(key);
        orderSnapshotCache.delete(key);
      } else {
        const serialized = JSON.stringify(normalized);
        store.setItem(key, serialized);
        orderSnapshotCache.set(key, { raw: serialized, ids: normalized });
      }
      orderWriteFailedKeys.delete(key);
    } catch {
      orderWriteFailedKeys.add(key);
    }
  }
  notifyOrderKeyListeners(key);
  return normalized;
}

/**
 * Resets custom AppRail order for one organization when `orgKey` is passed,
 * or clears all persisted AppRail orders across every organization when omitted
 * (used during logout and user-switch cache cleanup).
 */
export function resetAppRailOrder(
  orgKey?: string | null,
  storage?: AppRailOrderStorageLike | null,
): void {
  const useBrowserStore = storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : storage;

  // Fail closed when callers explicitly pass null or a blank orgKey (e.g. unverified tenancy):
  // only an omitted (undefined) orgKey clears all orgs during logout/user-switch cleanup.
  if (orgKey !== undefined) {
    const key = appRailOrderStorageKey(orgKey);
    if (!key) return;
    if (useBrowserStore) {
      memoryOrderByKey.delete(key);
      orderWriteFailedKeys.delete(key);
      orderSnapshotCache.delete(key);
    }
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during reset or logout cleanup.
      }
    }
    if (useBrowserStore) notifyOrderKeyListeners(key);
    return;
  }

  const keysToRemove = new Set<string>(useBrowserStore ? memoryOrderByKey.keys() : []);
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const candidate = store.key(i);
        if (typeof candidate === 'string' && candidate.startsWith(APP_RAIL_ORDER_STORAGE_PREFIX)) {
          keysToRemove.add(candidate);
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  resetAppRailV2Migrated(undefined, storage);
  if (useBrowserStore) {
    memoryOrderByKey.clear();
    orderWriteFailedKeys.clear();
    orderSnapshotCache.clear();
  }
  if (store) {
    for (const candidate of keysToRemove) {
      try {
        store.removeItem(candidate);
      } catch {
        // Ignore individual removal errors during cleanup.
      }
    }
  }
  if (useBrowserStore) notifyAllOrderListeners();
}

function attachOrderStorageSync(): void {
  if (stopOrderStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    if (event.key === null) {
      memoryOrderByKey.clear();
      orderWriteFailedKeys.clear();
      orderSnapshotCache.clear();
      v2MigratedMemoryKeys.clear();
      notifyAllOrderListeners();
      return;
    }
    if (event.key.startsWith(APP_RAIL_V2_MIGRATED_STORAGE_PREFIX)) {
      v2MigratedMemoryKeys.delete(event.key);
      return;
    }
    if (!event.key.startsWith(APP_RAIL_ORDER_STORAGE_PREFIX)) return;
    orderWriteFailedKeys.delete(event.key);
    memoryOrderByKey.delete(event.key);
    orderSnapshotCache.delete(event.key);
    notifyOrderKeyListeners(event.key);
  };
  window.addEventListener('storage', onStorage);
  stopOrderStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopOrderStorageListener = null;
  };
}

export function subscribeAppRailOrder(
  orgKey: string | null | undefined,
  listener: () => void,
): () => void {
  const key = appRailOrderStorageKey(orgKey);
  if (!key) return () => {};
  let set = orderListenersByKey.get(key);
  if (!set) {
    set = new Set();
    orderListenersByKey.set(key, set);
  }
  set.add(listener);
  attachOrderStorageSync();
  return () => {
    const currentSet = orderListenersByKey.get(key);
    currentSet?.delete(listener);
    if (currentSet && currentSet.size === 0) orderListenersByKey.delete(key);
    if (orderListenersByKey.size === 0) stopOrderStorageListener?.();
  };
}

export interface UseAppRailOrderResult<T extends { id: AppId }> {
  orderedApps: T[];
  hasCustomOrder: boolean;
  reorder: (sourceId: AppId, targetId: AppId, position?: 'before' | 'after') => AppId[];
  move: (id: AppId, direction: 'up' | 'down') => AppId[];
  reset: () => void;
}

export function useAppRailOrder<T extends { id: AppId }>(
  orgKey: string | null | undefined,
  apps: readonly T[],
  allApps?: readonly { id: AppId }[],
): UseAppRailOrderResult<T> {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAppRailOrder(orgKey, listener),
    [orgKey],
  );
  const getSnapshot = useCallback(() => {
    if (typeof window === 'undefined') return EMPTY_APP_ORDER;
    return readAppRailOrder(orgKey);
  }, [orgKey]);

  const savedOrder = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_APP_ORDER);
  const orderedApps = useMemo(() => applyAppRailOrder(apps, savedOrder), [apps, savedOrder]);
  const defaultIds = useMemo(() => apps.map((app) => app.id), [apps]);
  const allDefaultIds = useMemo(() => (allApps ?? apps).map((app) => app.id), [allApps, apps]);
  const orderedIds = useMemo(() => orderedApps.map((app) => app.id), [orderedApps]);
  const hasCustomOrder = useMemo(() => !isSameAppIdList(orderedIds, defaultIds), [orderedIds, defaultIds]);

  const commitIds = useCallback(
    (nextIds: AppId[]): AppId[] => {
      if (!appRailOrderStorageKey(orgKey)) return orderedIds;
      if (isSameAppIdList(nextIds, orderedIds)) return orderedIds;
      // Seed from full default app order on first reorder so unpinned apps keep their relative slot.
      const baseOrder: readonly AppId[] =
        savedOrder.length > 0
          ? [...savedOrder, ...allDefaultIds.filter((id) => !savedOrder.includes(id))]
          : allDefaultIds;
      const mergedIds = mergeVisibleAppRailOrder(baseOrder, nextIds);
      const hasHiddenSaved = mergedIds.length > nextIds.length;
      if (isSameAppIdList(mergedIds, allDefaultIds) || (!hasHiddenSaved && isSameAppIdList(nextIds, defaultIds))) {
        resetAppRailOrder(orgKey);
        return nextIds;
      }
      setAppRailOrder(orgKey, mergedIds);
      return nextIds;
    },
    [allDefaultIds, defaultIds, orderedIds, orgKey, savedOrder],
  );

  const reorder = useCallback(
    (sourceId: AppId, targetId: AppId, position: 'before' | 'after' = 'before'): AppId[] =>
      commitIds(reorderAppRailIds(orderedIds, sourceId, targetId, position)),
    [commitIds, orderedIds],
  );

  const move = useCallback(
    (id: AppId, direction: 'up' | 'down'): AppId[] => commitIds(moveAppRailId(orderedIds, id, direction)),
    [commitIds, orderedIds],
  );

  const reset = useCallback(() => {
    if (!appRailOrderStorageKey(orgKey)) return;
    resetAppRailOrder(orgKey);
  }, [orgKey]);

  return { orderedApps, hasCustomOrder, reorder, move, reset };
}

const memoryHiddenByKey = new Map<string, readonly AppId[]>();
const hiddenWriteFailedKeys = new Set<string>();
const hiddenSnapshotCache = new Map<string, { raw: string; ids: readonly AppId[] }>();
const hiddenListenersByKey = new Map<string, Set<() => void>>();
let stopHiddenStorageListener: (() => void) | null = null;

export function appRailHiddenStorageKey(orgKey: string | null | undefined): string | null {
  const trimmed = typeof orgKey === 'string' ? orgKey.trim() : '';
  if (!trimmed) return null;
  return `${APP_RAIL_HIDDEN_STORAGE_PREFIX}${encodeURIComponent(trimmed)}`;
}

function notifyHiddenKeyListeners(key: string): void {
  const set = hiddenListenersByKey.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function notifyAllHiddenListeners(): void {
  for (const set of hiddenListenersByKey.values()) {
    for (const listener of set) listener();
  }
}

export function readAppRailHidden(orgKey: string | null | undefined): readonly AppId[] {
  const key = appRailHiddenStorageKey(orgKey);
  if (!key) return EMPTY_APP_ORDER;
  if (hiddenWriteFailedKeys.has(key)) return memoryHiddenByKey.get(key) ?? EMPTY_APP_ORDER;
  const store = localStorageOrNull();
  if (!store) return memoryHiddenByKey.get(key) ?? EMPTY_APP_ORDER;
  migrateAppRailPrefsV2(orgKey);
  try {
    const raw = store.getItem(key);
    if (raw === null) return EMPTY_APP_ORDER;
    const cached = hiddenSnapshotCache.get(key);
    if (cached && cached.raw === raw) return cached.ids;
    const ids = parseStoredOrder(raw);
    hiddenSnapshotCache.set(key, { raw, ids });
    return ids;
  } catch {
    return memoryHiddenByKey.get(key) ?? EMPTY_APP_ORDER;
  }
}

export function setAppRailHidden(
  orgKey: string | null | undefined,
  ids: readonly AppId[],
): readonly AppId[] {
  const key = appRailHiddenStorageKey(orgKey);
  if (!key) return EMPTY_APP_ORDER;
  migrateAppRailPrefsV2(orgKey);
  const normalized = normalizeAppOrder(ids);
  memoryHiddenByKey.set(key, normalized);
  const store = localStorageOrNull();
  if (store) {
    try {
      const markerKey = appRailV2MigratedStorageKey(orgKey);
      const markerUnset = Boolean(markerKey && !v2MigratedMemoryKeys.has(markerKey) && store.getItem(markerKey) !== '1');
      const rawBefore = markerUnset ? readRawStringArray(store, key) : null;
      const preserveLegacyTeamwork = Boolean(rawBefore && rawBefore.includes(LEGACY_TEAMWORK_APP_ID));
      if (normalized.length === 0 && !preserveLegacyTeamwork) {
        store.removeItem(key);
        hiddenSnapshotCache.delete(key);
      } else {
        const persisted = preserveLegacyTeamwork ? [...normalized, LEGACY_TEAMWORK_APP_ID] : normalized;
        const serialized = JSON.stringify(persisted);
        store.setItem(key, serialized);
        hiddenSnapshotCache.set(key, { raw: serialized, ids: normalized });
      }
      hiddenWriteFailedKeys.delete(key);
    } catch {
      hiddenWriteFailedKeys.add(key);
    }
  }
  notifyHiddenKeyListeners(key);
  return normalized;
}

export function toggleAppRailHidden(
  orgKey: string | null | undefined,
  appId: AppId,
): readonly AppId[] {
  const key = appRailHiddenStorageKey(orgKey);
  if (!key || !isKnownAppId(appId)) return readAppRailHidden(orgKey);
  const current = readAppRailHidden(orgKey);
  const hiding = !current.includes(appId);
  const next = hiding
    ? [...current, appId]
    : current.filter((id) => id !== appId);
  if (hiding) removePendingAppRailPin(orgKey, appId);
  const result = setAppRailHidden(orgKey, next);
  if (!hiding && next.length === 0) queuePendingAppRailPinIfUnseeded(orgKey, appId);
  return result;
}

function queuePendingAppRailPinIfUnseeded(orgKey: string | null | undefined, appId: AppId): boolean {
  if (!BUSINESS_SUITE_APP_ID_SET.has(appId)) return false;
  const hiddenKey = appRailHiddenStorageKey(orgKey);
  const presetKey = appRailB1PresetStorageKey(orgKey);
  const orderKey = appRailOrderStorageKey(orgKey);
  const pendingKey = appRailPendingPinsStorageKey(orgKey);
  if (!hiddenKey || !presetKey || !orderKey || !pendingKey) return false;
  if (b1PresetMemoryKeys.has(presetKey) || orderWriteFailedKeys.has(orderKey) || hiddenWriteFailedKeys.has(hiddenKey)) {
    return false;
  }
  const store = localStorageOrNull();
  if (!store) return false;
  try {
    if (store.getItem(presetKey) === '1') {
      b1PresetMemoryKeys.add(presetKey);
      return false;
    }
    if (store.getItem(orderKey) !== null || store.getItem(hiddenKey) !== null) return false;
  } catch {
    return false;
  }
  const encodedOrg = encodeURIComponent(orgKey!.trim());
  if (hasAnyStoredLegacyPinsForOrg(store, encodedOrg)) return false;
  const pending = readPendingAppRailPins(pendingKey, store, true);
  if (pending.includes(appId)) return false;
  writePendingAppRailPins(pendingKey, [...pending, appId], store, true);
  return true;
}

/**
 * Pins one app back onto the rail by dropping it from the org's hidden list (#13914). If the org's Model B1 preset
 * has not been seeded yet (e.g. `navPrefs` is still loading or failed), remembers the explicit pin for a suite app
 * so `ensureAppRailB1Preset` does not hide it later (#13932). The saved order is untouched, so the app returns to
 * its saved slot, or its default one. Returns whether the app was unhidden or newly queued for preset seeding.
 */
export function pinAppRailApp(orgKey: string | null | undefined, appId: AppId): boolean {
  const hiddenKey = appRailHiddenStorageKey(orgKey);
  if (!hiddenKey || !isKnownAppId(appId)) return false;
  const current = readAppRailHidden(orgKey);
  if (current.includes(appId)) {
    const nextHidden = current.filter((id) => id !== appId);
    setAppRailHidden(orgKey, nextHidden);
    if (nextHidden.length > 0) removePendingAppRailPin(orgKey, appId);
    else queuePendingAppRailPinIfUnseeded(orgKey, appId);
    return true;
  }
  return queuePendingAppRailPinIfUnseeded(orgKey, appId);
}

/**
 * The app that turning `moduleId` on takes from off to on, or null when its app already runs (#13914): another of its
 * modules is effective, or it has a kernel screen no switch turns off (Work). `rows` is the org's list before the change.
 */
export function appTurnedOnByModule(
  moduleId: string,
  rows: readonly { readonly id: string; readonly effective: boolean }[],
): AppId | null {
  const appId = appOfModule(moduleId);
  if (appId === null || hasAlwaysOnItem(appId)) return null;
  const appModules: readonly string[] = modulesOfApp(appId);
  return rows.some((row) => row.effective && appModules.includes(row.id)) ? null : appId;
}

/**
 * Resets personal unpinned AppRail apps for one organization when `orgKey` is passed,
 * or clears all persisted hidden-app preferences across every organization when omitted
 * (used during logout and user-switch cache cleanup).
 */
export function resetAppRailHidden(
  orgKey?: string | null,
  storage?: AppRailOrderStorageLike | null,
): void {
  const useBrowserStore = storage === undefined;
  const store: AppRailOrderStorageLike | null = useBrowserStore ? localStorageOrNull() : storage;

  // Fail closed when callers explicitly pass null or a blank orgKey (e.g. unverified tenancy):
  // only an omitted (undefined) orgKey clears all orgs during logout/user-switch cleanup.
  if (orgKey !== undefined) {
    const key = appRailHiddenStorageKey(orgKey);
    if (!key) return;
    resetAppRailPendingPins(orgKey, storage);
    if (useBrowserStore) {
      memoryHiddenByKey.delete(key);
      hiddenWriteFailedKeys.delete(key);
      hiddenSnapshotCache.delete(key);
    }
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during reset or logout cleanup.
      }
    }
    if (useBrowserStore) notifyHiddenKeyListeners(key);
    return;
  }

  const keysToRemove = new Set<string>(useBrowserStore ? memoryHiddenByKey.keys() : []);
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      for (let i = 0; i < store.length; i += 1) {
        const candidate = store.key(i);
        if (typeof candidate === 'string' && candidate.startsWith(APP_RAIL_HIDDEN_STORAGE_PREFIX)) {
          keysToRemove.add(candidate);
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  resetAppRailV2Migrated(undefined, storage);
  resetAppRailB1Preset(undefined, storage);
  if (useBrowserStore) {
    memoryHiddenByKey.clear();
    hiddenWriteFailedKeys.clear();
    hiddenSnapshotCache.clear();
  }
  if (store) {
    for (const candidate of keysToRemove) {
      try {
        store.removeItem(candidate);
      } catch {
        // Ignore individual removal errors during cleanup.
      }
    }
  }
  if (useBrowserStore) notifyAllHiddenListeners();
}

function attachHiddenStorageSync(): void {
  if (stopHiddenStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    if (event.key === null) {
      memoryHiddenByKey.clear();
      hiddenWriteFailedKeys.clear();
      hiddenSnapshotCache.clear();
      v2MigratedMemoryKeys.clear();
      b1PresetMemoryKeys.clear();
      memoryPendingPinsByKey.clear();
      pendingPinsWriteFailedKeys.clear();
      notifyAllHiddenListeners();
      return;
    }
    if (event.key.startsWith(APP_RAIL_V2_MIGRATED_STORAGE_PREFIX)) {
      v2MigratedMemoryKeys.delete(event.key);
      return;
    }
    if (event.key.startsWith(APP_RAIL_B1_PRESET_STORAGE_PREFIX)) {
      b1PresetMemoryKeys.delete(event.key);
      return;
    }
    if (event.key.startsWith(APP_RAIL_PENDING_PINS_STORAGE_PREFIX)) {
      memoryPendingPinsByKey.delete(event.key);
      pendingPinsWriteFailedKeys.delete(event.key);
      return;
    }
    if (!event.key.startsWith(APP_RAIL_HIDDEN_STORAGE_PREFIX)) return;
    hiddenWriteFailedKeys.delete(event.key);
    memoryHiddenByKey.delete(event.key);
    hiddenSnapshotCache.delete(event.key);
    notifyHiddenKeyListeners(event.key);
  };
  window.addEventListener('storage', onStorage);
  stopHiddenStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopHiddenStorageListener = null;
  };
}

export function subscribeAppRailHidden(
  orgKey: string | null | undefined,
  listener: () => void,
): () => void {
  const key = appRailHiddenStorageKey(orgKey);
  if (!key) return () => {};
  let set = hiddenListenersByKey.get(key);
  if (!set) {
    set = new Set();
    hiddenListenersByKey.set(key, set);
  }
  set.add(listener);
  attachHiddenStorageSync();
  return () => {
    const currentSet = hiddenListenersByKey.get(key);
    currentSet?.delete(listener);
    if (currentSet && currentSet.size === 0) hiddenListenersByKey.delete(key);
    if (hiddenListenersByKey.size === 0) stopHiddenStorageListener?.();
  };
}

export interface UseAppRailHiddenResult {
  hiddenIds: readonly AppId[];
  hiddenSet: ReadonlySet<AppId>;
  hasHiddenApps: boolean;
  toggle: (appId: AppId) => readonly AppId[];
  setHidden: (ids: readonly AppId[]) => readonly AppId[];
  reset: () => void;
}

export function useAppRailHidden(orgKey: string | null | undefined): UseAppRailHiddenResult {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAppRailHidden(orgKey, listener),
    [orgKey],
  );
  const getSnapshot = useCallback(() => {
    if (typeof window === 'undefined') return EMPTY_APP_ORDER;
    return readAppRailHidden(orgKey);
  }, [orgKey]);

  const hiddenIds = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_APP_ORDER);
  const hiddenSet = useMemo(() => new Set<AppId>(hiddenIds), [hiddenIds]);
  const hasHiddenApps = hiddenIds.length > 0;

  const toggle = useCallback(
    (appId: AppId): readonly AppId[] => toggleAppRailHidden(orgKey, appId),
    [orgKey],
  );
  const setHidden = useCallback(
    (ids: readonly AppId[]): readonly AppId[] => setAppRailHidden(orgKey, ids),
    [orgKey],
  );
  const reset = useCallback(() => {
    if (!appRailHiddenStorageKey(orgKey)) return;
    resetAppRailHidden(orgKey);
  }, [orgKey]);

  return { hiddenIds, hiddenSet, hasHiddenApps, toggle, setHidden, reset };
}
