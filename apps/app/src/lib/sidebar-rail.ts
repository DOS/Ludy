// SPDX-License-Identifier: AGPL-3.0-only
// Desktop sidebar secondary-panel collapse state (#4519): persisted per device in localStorage,
// SSR-safe, storage-error-safe, synced across tabs, and guarded for the `[` focus shortcut.
import { useSyncExternalStore } from 'react';
import { isSettingsPath, type AppId, type InstalledApp } from './apps.ts';
import { parseOrgPathname } from './org-path.ts';
import { isEditableTarget } from './quick-add.ts';
import { isVyWorkspacePath } from './vy.ts';

export { isVyWorkspacePath };

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'ludy-sidebar-collapsed';
export const MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY = 'ludy-messenger-sidebar-collapsed';

/**
 * Unified default desktop sub-sidebar width (224px / Tailwind `w-56`) shared by the shell secondary
 * sidebar (Work, Settings, Finance, CRM, Marketing, HR, eSign) and Messenger's channel
 * sidebar so switching apps produces zero horizontal layout jump (#11740, #12674, #13691, #14472).
 */
export const DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH = 224;
export const DESKTOP_SUB_SIDEBAR_WIDTH_CLASS = 'w-56';
export const DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS = 'lg:w-56';

const listeners = new Set<() => void>();
let memoryCollapsed = false;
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
  return value === '1' || value === 'true';
}

export function readSidebarCollapsed(): boolean {
  if (storageWriteFailed) return memoryCollapsed;
  const store = localStorageOrNull();
  if (!store) return memoryCollapsed;
  try {
    const raw = store.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    const parsed = parseStoredCollapsed(raw);
    memoryCollapsed = parsed;
    return parsed;
  } catch {
    return memoryCollapsed;
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function setSidebarCollapsed(next: boolean | ((prev: boolean) => boolean)): void {
  const resolved = typeof next === 'function' ? next(readSidebarCollapsed()) : next;
  memoryCollapsed = resolved;
  const store = localStorageOrNull();
  if (store) {
    try {
      if (resolved) store.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
      else store.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
      storageWriteFailed = false;
    } catch {
      // Storage unavailable (private mode or blocked quota): keep in memory for this session
      // without letting readSidebarCollapsed overwrite it with stale localStorage.getItem values.
      storageWriteFailed = true;
    }
  }
  notify();
}

export function resetSidebarCollapsed(): void {
  const prev = memoryCollapsed;
  memoryCollapsed = false;
  storageWriteFailed = false;
  const store = localStorageOrNull();
  if (store) {
    try {
      store.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    } catch {
      // Ignore blocked storage during logout/user-switch cleanup.
    }
  }
  if (prev !== false) notify();
}

function attachStorageSync(): void {
  if (stopStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryCollapsed = readSidebarCollapsed();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SIDEBAR_COLLAPSED_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    storageWriteFailed = false;
    const prev = memoryCollapsed;
    const next = event.key === SIDEBAR_COLLAPSED_STORAGE_KEY ? parseStoredCollapsed(event.newValue) : readSidebarCollapsed();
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

export function subscribeSidebarCollapsed(listener: () => void): () => void {
  listeners.add(listener);
  attachStorageSync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopStorageListener?.();
  };
}

export function useSidebarCollapsed(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const collapsed = useSyncExternalStore(subscribeSidebarCollapsed, readSidebarCollapsed, () => false);
  return [collapsed, setSidebarCollapsed] as const;
}

const messengerListeners = new Set<() => void>();
let memoryMessengerCollapsed = false;
let messengerStorageWriteFailed = false;
let stopMessengerStorageListener: (() => void) | null = null;

export function readMessengerSidebarCollapsed(): boolean {
  if (messengerStorageWriteFailed) return memoryMessengerCollapsed;
  const store = localStorageOrNull();
  if (!store) return memoryMessengerCollapsed;
  try {
    const parsed = parseStoredCollapsed(store.getItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY));
    memoryMessengerCollapsed = parsed;
    return parsed;
  } catch {
    return memoryMessengerCollapsed;
  }
}

function notifyMessenger(): void {
  for (const listener of messengerListeners) listener();
}

export function setMessengerSidebarCollapsed(next: boolean | ((prev: boolean) => boolean)): void {
  const resolved = typeof next === 'function' ? next(readMessengerSidebarCollapsed()) : next;
  memoryMessengerCollapsed = resolved;
  const store = localStorageOrNull();
  if (store) {
    try {
      if (resolved) store.setItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
      else store.removeItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY);
      messengerStorageWriteFailed = false;
    } catch {
      messengerStorageWriteFailed = true;
    }
  }
  notifyMessenger();
}

export function resetMessengerSidebarCollapsed(): void {
  const prev = memoryMessengerCollapsed;
  memoryMessengerCollapsed = false;
  messengerStorageWriteFailed = false;
  const store = localStorageOrNull();
  if (store) {
    try {
      store.removeItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY);
    } catch {
      // Ignore blocked storage during logout/user-switch cleanup.
    }
  }
  if (prev !== false) notifyMessenger();
}

function attachMessengerStorageSync(): void {
  if (stopMessengerStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  memoryMessengerCollapsed = readMessengerSidebarCollapsed();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    messengerStorageWriteFailed = false;
    const prev = memoryMessengerCollapsed;
    const next =
      event.key === MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY
        ? parseStoredCollapsed(event.newValue)
        : readMessengerSidebarCollapsed();
    if (next !== prev) {
      memoryMessengerCollapsed = next;
      notifyMessenger();
    }
  };
  window.addEventListener('storage', onStorage);
  stopMessengerStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopMessengerStorageListener = null;
  };
}

export function subscribeMessengerSidebarCollapsed(listener: () => void): () => void {
  messengerListeners.add(listener);
  attachMessengerStorageSync();
  return () => {
    messengerListeners.delete(listener);
    if (messengerListeners.size === 0) stopMessengerStorageListener?.();
  };
}

export function useMessengerSidebarCollapsed(): readonly [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const collapsed = useSyncExternalStore(subscribeMessengerSidebarCollapsed, readMessengerSidebarCollapsed, () => false);
  return [collapsed, setMessengerSidebarCollapsed] as const;
}

/** Whether the current route is Ludy Messenger / Chat (`/$slug/messenger`). */
export function isMessengerPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  if (!parsed) return false;
  return parsed.screen === 'messenger' || parsed.screen.startsWith('messenger/');
}

const RAIL_ONLY_SCREENS = new Set(['messenger', 'vy', 'analytics', 'mail', 'calendar', 'meetings', 'notes']);

/** Whether the current route is the Customer Inbox (`/$slug/social/inbox`). */
export function isSocialInboxPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  if (!parsed) return false;
  return parsed.screen === 'social/inbox' || parsed.screen.startsWith('social/inbox/');
}

/** Whether the current route is Ludy Mail (`/$slug/mail`). */
export function isMailPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  if (!parsed) return false;
  return parsed.screen === 'mail' || parsed.screen.startsWith('mail/');
}

/** Whether the current route owns a secondary sidebar menu (an installed App with sub-navigation, or Settings). */
export function hasSecondaryNav(app: AppId | null, apps: readonly InstalledApp[], pathname: string): boolean {
  if (
    app === 'messenger' ||
    app === 'analytics' ||
    app === 'mail' ||
    app === 'calendar' ||
    app === 'meetings' ||
    app === 'notes' ||
    isVyWorkspacePath(pathname)
  ) return false;
  const firstSegment = parseOrgPathname(pathname)?.segments[0]?.toLowerCase();
  if (firstSegment && RAIL_ONLY_SCREENS.has(firstSegment)) return false;
  if (isSettingsPath(pathname)) return true;
  if (app === null) return false;
  const installed = apps.find((a) => a.id === app);
  if (!installed) return false;
  // Non-manager members in HRM only see the single Employee Portal item; suppress the redundant 1-item desktop sidebar (#13301).
  if (app === 'hr') {
    const visibleItemCount = installed.groups.reduce((sum, group) => sum + group.items.length, 0);
    if (visibleItemCount <= 1) return false;
  }
  return true;
}

export interface SidebarToggleKeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat?: boolean | undefined;
  defaultPrevented?: boolean | undefined;
  isComposing?: boolean | undefined;
  target?: EventTarget | null | undefined;
}

/**
 * True when pressing `[` should toggle the desktop secondary sidebar menu:
 * only on App or Settings routes, on desktop width, with no modal open, no Ctrl/Meta/Alt modifiers,
 * and never while focus or event target is inside an input, textarea, select, or contenteditable field.
 */
export function isSidebarToggleShortcut(
  event: SidebarToggleKeyLike,
  opts: {
    hasSecondary: boolean;
    modalOpen?: boolean | undefined;
    isDesktop?: boolean | undefined;
    activeElement?: unknown;
  },
): boolean {
  if (!opts.hasSecondary || opts.modalOpen || opts.isDesktop === false) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return false;
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.key !== '[') return false;
  if (isEditableTarget(opts.activeElement) || isEditableTarget(event.target)) return false;
  return true;
}
