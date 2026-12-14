// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Notes workspace preferences and sidebar navigation sync (Wave 14D Slice 1, #6953, DESIGN.md §3.8):
// Persists Focus Mode (hides Note List + Right Inspector), collapsible Right Inspector (defaults open on desktop),
// and nested Notes sidebar expansion. Every window listener/event/storage access is guarded for SSR and JSDOM stubs.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

export type NotesSidebarView = 'all' | 'daily' | 'meetings' | 'notebook';

export interface NotesNavSelection {
  view: NotesSidebarView;
  notebookId?: string | null | undefined;
}

export const NOTES_FOCUS_MODE_STORAGE_KEY = 'ludy:notes:focus-mode';
export const NOTES_INSPECTOR_OPEN_STORAGE_KEY = 'ludy:notes:inspector-open';
export const NOTES_SIDEBAR_EXPANDED_KEY = 'ludy:notes:sidebar-expanded';
const PREFS_EVENT = 'ludy:notes-nav-prefs';
export const NOTES_NAV_SELECT_EVENT = 'ludy:notes:nav-select';

const getServerFalse = () => false;
const getServerTrue = () => true;

function canUseStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.getItem === 'function' &&
    typeof window.localStorage.setItem === 'function'
  );
}

function emitPrefsChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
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
      event.key === NOTES_FOCUS_MODE_STORAGE_KEY ||
      event.key === NOTES_INSPECTOR_OPEN_STORAGE_KEY ||
      event.key === NOTES_SIDEBAR_EXPANDED_KEY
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

export function getNotesFocusMode(): boolean {
  if (!canUseStorage()) return false;
  try {
    return window.localStorage.getItem(NOTES_FOCUS_MODE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setNotesFocusMode(enabled: boolean): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(NOTES_FOCUS_MODE_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }
  emitPrefsChange();
}

export function useNotesFocusMode(): readonly [boolean, (enabled: boolean) => void] {
  const focusMode = useSyncExternalStore(subscribePrefs, getNotesFocusMode, getServerFalse);
  const update = useCallback((next: boolean) => {
    setNotesFocusMode(next);
  }, []);
  return [focusMode, update] as const;
}

export function getNotesInspectorOpen(): boolean {
  if (!canUseStorage()) return true;
  try {
    return window.localStorage.getItem(NOTES_INSPECTOR_OPEN_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setNotesInspectorOpen(open: boolean): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(NOTES_INSPECTOR_OPEN_STORAGE_KEY, open ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }
  emitPrefsChange();
}

export function useNotesInspectorOpen(): readonly [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribePrefs, getNotesInspectorOpen, getServerTrue);
  const update = useCallback((next: boolean) => {
    setNotesInspectorOpen(next);
  }, []);
  return [open, update] as const;
}

export function getNotesSidebarExpanded(): boolean {
  if (!canUseStorage()) return true;
  try {
    return window.localStorage.getItem(NOTES_SIDEBAR_EXPANDED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setNotesSidebarExpanded(expanded: boolean): void {
  if (canUseStorage()) {
    try {
      window.localStorage.setItem(NOTES_SIDEBAR_EXPANDED_KEY, expanded ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }
  emitPrefsChange();
}

export function useNotesSidebarExpanded(): readonly [boolean, (expanded: boolean) => void] {
  const expanded = useSyncExternalStore(subscribePrefs, getNotesSidebarExpanded, getServerTrue);
  const update = useCallback((next: boolean) => {
    setNotesSidebarExpanded(next);
  }, []);
  return [expanded, update] as const;
}

let pendingNotesNav: NotesNavSelection | null = null;

export function setPendingNotesNav(selection: NotesNavSelection): void {
  pendingNotesNav = selection;
}

export function clearPendingNotesNav(): void {
  pendingNotesNav = null;
}

export function peekPendingNotesNav(): NotesNavSelection | null {
  return pendingNotesNav;
}

export function notifyNotesNavSelect(selection: NotesNavSelection): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent<NotesNavSelection>(NOTES_NAV_SELECT_EVENT, { detail: selection }));
  }
}

export function parseNotesNavSearch(searchStr: string | undefined): NotesNavSelection | null {
  const raw =
    typeof searchStr === 'string' && searchStr.length > 0
      ? searchStr
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const notebookId = params.get('notebook');
  if (notebookId && notebookId !== 'unfiled') return { view: 'notebook', notebookId };
  const bucket = params.get('bucket');
  if (bucket === 'daily' || bucket === 'meetings') {
    return { view: bucket };
  }
  return null;
}

export function buildNotesHref(slug: string, selection: NotesNavSelection): string {
  const base = `/${encodeURIComponent(slug)}/notes`;
  if (selection.view === 'notebook' && selection.notebookId) {
    return `${base}?notebook=${encodeURIComponent(selection.notebookId)}`;
  }
  if (selection.view === 'daily' || selection.view === 'meetings') {
    return `${base}?bucket=${selection.view}`;
  }
  return base;
}

export function isNotesPath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, '');
  return /^(?:\/o)?\/[^/]+\/notes(?:\/.*)?$/.test(clean);
}

export function useActiveNotesNavSelection(pathname: string, searchStr: string | undefined): NotesNavSelection | null {
  const onNotes = isNotesPath(pathname);
  const [live, setLive] = useState<NotesNavSelection | null>(() => {
    if (!onNotes) return null;
    return peekPendingNotesNav() ?? parseNotesNavSearch(searchStr) ?? { view: 'all' };
  });

  useEffect(() => {
    if (!onNotes) {
      setLive(null);
      return;
    }
    setLive(peekPendingNotesNav() ?? parseNotesNavSearch(searchStr) ?? { view: 'all' });
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<NotesNavSelection>).detail;
      if (detail?.view) setLive(detail);
    };
    const onPopState = () => {
      setLive(
        parseNotesNavSearch(typeof window.location?.search === 'string' ? window.location.search : '') ?? { view: 'all' },
      );
    };
    window.addEventListener(NOTES_NAV_SELECT_EVENT, onSelect);
    window.addEventListener('popstate', onPopState);
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(NOTES_NAV_SELECT_EVENT, onSelect);
        window.removeEventListener('popstate', onPopState);
      }
    };
  }, [onNotes, searchStr]);

  return live;
}
