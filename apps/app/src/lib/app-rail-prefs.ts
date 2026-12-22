// SPDX-License-Identifier: AGPL-3.0-only
// Desktop appRail secondary-panel collapse state (#4519): persisted per device in localStorage,
// SSR-safe, storage-error-safe, synced across tabs, and guarded for the `[` focus shortcut.
import { useSyncExternalStore } from 'react';

export const APP_RAIL_COLLAPSED_STORAGE_KEY = 'ludy-app-rail-collapsed';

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
