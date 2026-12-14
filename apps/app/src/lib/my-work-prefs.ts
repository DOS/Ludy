// SPDX-License-Identifier: AGPL-3.0-only
// Per-user My Work workspace preferences and sidebar navigation sync (Wave 14C Slice 2, #6950, DESIGN.md §3.8):
// Persists Table (default) vs List layout mode, Split-View Calendar toggle, and nested sidebar expansion.
// Every window listener/event/storage access is guarded for SSR and minimal JSDOM test stubs.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

export type MyWorkLayoutMode = 'table' | 'list';
export type MyWorkSidebarBucket = 'all' | 'inbox' | 'today' | 'upcoming' | 'list';

export interface MyWorkNavSelection {
  bucket: MyWorkSidebarBucket;
  listId?: string | null | undefined;
}

export const MY_WORK_LAYOUT_STORAGE_KEY = 'ludy:my-work:layout-mode';
export const MY_WORK_SPLIT_CALENDAR_STORAGE_KEY = 'ludy:my-work:split-calendar';
export const MY_WORK_SIDEBAR_EXPANDED_KEY = 'ludy:my-work:sidebar-expanded';
const PREFS_EVENT = 'ludy:my-work-prefs';
export const MY_WORK_NAV_SELECT_EVENT = 'ludy:my-work:nav-select';

function canUseStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.getItem === 'function' &&
    typeof window.localStorage.setItem === 'function'
  );
}

function emitPrefsChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(PREFS_EVENT));
  }
}

function subscribePrefs(onStoreChange: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.removeEventListener !== 'function'
  ) {
    return () => {};
  }
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === MY_WORK_LAYOUT_STORAGE_KEY ||
      event.key === MY_WORK_SPLIT_CALENDAR_STORAGE_KEY ||
      event.key === MY_WORK_SIDEBAR_EXPANDED_KEY
    ) {
      onStoreChange();
    }
  };
  window.addEventListener(PREFS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener(PREFS_EVENT, onStoreChange);
      window.removeEventListener('storage', onStorage);
    }
  };
}

export function getMyWorkLayoutMode(): MyWorkLayoutMode {
  if (!canUseStorage()) return 'table';
  try {
    const raw = window.localStorage.getItem(MY_WORK_LAYOUT_STORAGE_KEY);
    return raw === 'list' ? 'list' : 'table';
  } catch {
    return 'table';
  }
}

export function setMyWorkLayoutMode(mode: MyWorkLayoutMode): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(MY_WORK_LAYOUT_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }
  emitPrefsChange();
}

export function useMyWorkLayoutMode(): readonly [MyWorkLayoutMode, (mode: MyWorkLayoutMode) => void] {
  const mode = useSyncExternalStore(subscribePrefs, getMyWorkLayoutMode, () => 'table' as const);
  const update = useCallback((next: MyWorkLayoutMode) => {
    setMyWorkLayoutMode(next);
  }, []);
  return [mode, update] as const;
}

export function getMyWorkSplitCalendar(): boolean {
  if (!canUseStorage()) return false;
  try {
    return window.localStorage.getItem(MY_WORK_SPLIT_CALENDAR_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setMyWorkSplitCalendar(open: boolean): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(MY_WORK_SPLIT_CALENDAR_STORAGE_KEY, open ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }
  emitPrefsChange();
}

export function useMyWorkSplitCalendar(): readonly [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribePrefs, getMyWorkSplitCalendar, () => false);
  const update = useCallback((next: boolean) => {
    setMyWorkSplitCalendar(next);
  }, []);
  return [open, update] as const;
}

export function getMyWorkSidebarExpanded(): boolean {
  if (!canUseStorage()) return true;
  try {
    return window.localStorage.getItem(MY_WORK_SIDEBAR_EXPANDED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setMyWorkSidebarExpanded(expanded: boolean): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(MY_WORK_SIDEBAR_EXPANDED_KEY, expanded ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }
  emitPrefsChange();
}

export function useMyWorkSidebarExpanded(): readonly [boolean, (expanded: boolean) => void] {
  const expanded = useSyncExternalStore(subscribePrefs, getMyWorkSidebarExpanded, () => true);
  const update = useCallback((next: boolean) => {
    setMyWorkSidebarExpanded(next);
  }, []);
  return [expanded, update] as const;
}

let pendingMyWorkNav: MyWorkNavSelection | null = null;

export function setPendingMyWorkNav(selection: MyWorkNavSelection): void {
  pendingMyWorkNav = selection;
}

export function clearPendingMyWorkNav(): void {
  pendingMyWorkNav = null;
}

export function peekPendingMyWorkNav(): MyWorkNavSelection | null {
  return pendingMyWorkNav;
}

export function notifyMyWorkNavSelect(selection: MyWorkNavSelection): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent<MyWorkNavSelection>(MY_WORK_NAV_SELECT_EVENT, { detail: selection }));
  }
}

export function parseMyWorkSearch(searchStr: string | undefined): MyWorkNavSelection | null {
  const raw =
    typeof searchStr === 'string' && searchStr.length > 0
      ? searchStr
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const listId = params.get('list');
  if (listId) return { bucket: 'list', listId };
  const bucket = params.get('bucket');
  if (bucket === 'inbox' || bucket === 'today' || bucket === 'upcoming' || bucket === 'all') {
    return { bucket };
  }
  return null;
}

export function buildMyWorkHref(slug: string, selection: MyWorkNavSelection): string {
  const base = `/${encodeURIComponent(slug)}/my-work`;
  if (selection.bucket === 'list' && selection.listId) {
    return `${base}?list=${encodeURIComponent(selection.listId)}`;
  }
  if (selection.bucket === 'inbox' || selection.bucket === 'today' || selection.bucket === 'upcoming') {
    return `${base}?bucket=${selection.bucket}`;
  }
  return base;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoCalendarDay(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || !ISO_DAY_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

export interface MyWorkCalendarSearch {
  openCalendar: boolean;
  day: string | null;
}

/** Parses `?view=calendar` and optional `&day=YYYY-MM-DD` deep-link parameters for My Work Timebox (#8659). */
export function parseMyWorkCalendarSearch(searchStr: string | undefined): MyWorkCalendarSearch {
  const raw =
    typeof searchStr === 'string' && searchStr.length > 0
      ? searchStr
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  if (!raw) return { openCalendar: false, day: null };
  const params = new URLSearchParams(raw);
  const openCalendar = params.get('view') === 'calendar';
  const rawDay = params.get('day');
  return {
    openCalendar,
    day: isValidIsoCalendarDay(rawDay) ? rawDay : null,
  };
}

/** Builds a My Work Timebox Calendar deep-link anchored to `day` when valid (`YYYY-MM-DD`). */
export function buildMyWorkCalendarHref(slug: string, day?: string | null): string {
  const base = `/${encodeURIComponent(slug)}/my-work?view=calendar`;
  if (isValidIsoCalendarDay(day)) {
    return `${base}&day=${encodeURIComponent(day)}`;
  }
  return base;
}

export function isMyWorkPath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, '');
  return /^(?:\/o)?\/[^/]+\/my-work(?:\/.*)?$/.test(clean);
}

export function useActiveMyWorkNavSelection(pathname: string, searchStr: string | undefined): MyWorkNavSelection | null {
  const onMyWork = isMyWorkPath(pathname);
  const [live, setLive] = useState<MyWorkNavSelection | null>(() => {
    if (!onMyWork) return null;
    return peekPendingMyWorkNav() ?? parseMyWorkSearch(searchStr);
  });

  useEffect(() => {
    if (!onMyWork) {
      setLive(null);
      return;
    }
    setLive(peekPendingMyWorkNav() ?? parseMyWorkSearch(searchStr));
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<MyWorkNavSelection>).detail;
      if (detail?.bucket) setLive(detail);
    };
    const onPopState = () => {
      setLive(parseMyWorkSearch(typeof window.location?.search === 'string' ? window.location.search : ''));
    };
    window.addEventListener(MY_WORK_NAV_SELECT_EVENT, onSelect);
    window.addEventListener('popstate', onPopState);
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(MY_WORK_NAV_SELECT_EVENT, onSelect);
        window.removeEventListener('popstate', onPopState);
      }
    };
  }, [onMyWork, searchStr]);

  return live;
}
