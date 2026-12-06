// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Projects navigation preferences (Wave 14B Slice 1, #6946, DESIGN.md §3.8):
// Switches live between Tabbed Navigation (default 1-line project header with feature tabs)
// and Accordion Sidebar Navigation (project feature links nested under each project in the sidebar).
import { useCallback, useSyncExternalStore } from 'react';

export type ProjectNavMode = 'tabbed' | 'accordion';

export const PROJECT_NAV_MODE_STORAGE_KEY = 'ludy:projects:nav-mode';
export const PROJECTS_SIDEBAR_EXPANDED_KEY = 'ludy:projects:sidebar-expanded';
const PREFS_EVENT = 'ludy:projects-nav-prefs';

function emitPrefsChange(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(PREFS_EVENT));
}

function subscribePrefs(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === PROJECT_NAV_MODE_STORAGE_KEY ||
      event.key === PROJECTS_SIDEBAR_EXPANDED_KEY
    ) {
      onStoreChange();
    }
  };
  window.addEventListener(PREFS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PREFS_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function getProjectNavMode(): ProjectNavMode {
  if (typeof window === 'undefined') return 'tabbed';
  try {
    const raw = window.localStorage.getItem(PROJECT_NAV_MODE_STORAGE_KEY);
    return raw === 'accordion' ? 'accordion' : 'tabbed';
  } catch {
    return 'tabbed';
  }
}

export function setProjectNavMode(mode: ProjectNavMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PROJECT_NAV_MODE_STORAGE_KEY, mode);
  } catch {
    // Private browsing or storage quota disabled: keep in-memory fallback silent.
  }
  emitPrefsChange();
}

export function useProjectNavMode(): readonly [ProjectNavMode, (mode: ProjectNavMode) => void] {
  const mode = useSyncExternalStore(subscribePrefs, getProjectNavMode, () => 'tabbed' as const);
  const update = useCallback((next: ProjectNavMode) => {
    setProjectNavMode(next);
  }, []);
  return [mode, update] as const;
}

export function getProjectsSidebarExpanded(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(PROJECTS_SIDEBAR_EXPANDED_KEY);
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function setProjectsSidebarExpanded(expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PROJECTS_SIDEBAR_EXPANDED_KEY, expanded ? 'true' : 'false');
  } catch {
    // Ignore storage failures.
  }
  emitPrefsChange();
}

export function useProjectsSidebarExpanded(): readonly [boolean, (expanded: boolean) => void] {
  const expanded = useSyncExternalStore(subscribePrefs, getProjectsSidebarExpanded, () => true);
  const update = useCallback((next: boolean) => {
    setProjectsSidebarExpanded(next);
  }, []);
  return [expanded, update] as const;
}

// Opt-in full-bleed workspace routes (DESIGN.md §3.8, Wave 14B #6946):
// Only project detail pages drop the `max-w-6xl` cap today (prepared for `/my-work` and `/notes` in Wave 14C/14D).
export function isFullBleedWorkspacePath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, '');
  return /^\/o\/[^/]+\/projects\/[^/]+$/.test(clean);
}

export const PROJECT_VIEW_SELECT_EVENT = 'ludy:projects:view-select';

export interface ProjectViewSelectDetail {
  projectId: string;
  view: string;
}

const pendingProjectViews = new Map<string, string>();

export function setPendingProjectView(projectId: string, view: string): void {
  pendingProjectViews.set(projectId, view);
}

export function consumePendingProjectView(projectId: string): string | undefined {
  const view = pendingProjectViews.get(projectId);
  if (view !== undefined) pendingProjectViews.delete(projectId);
  return view;
}

export function notifyProjectViewSelect(projectId: string, view: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<ProjectViewSelectDetail>(PROJECT_VIEW_SELECT_EVENT, {
      detail: { projectId, view },
    }),
  );
}

// Extract the active project ID from `/o/<slug>/projects/<id>` paths.
export function activeProjectIdFromPath(pathname: string): string | null {
  const clean = pathname.replace(/\/+$/, '');
  const match = /^\/o\/[^/]+\/projects\/([^/]+)$/.exec(clean);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
