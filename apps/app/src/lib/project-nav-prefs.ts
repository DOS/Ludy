// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Projects navigation preferences (Wave 14B Slice 1, #6946, DESIGN.md §3.8):
// Switches live between Tabbed Navigation (default 1-line project header with feature tabs)
// and Accordion Sidebar Navigation (project feature links nested under each project in the sidebar).
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { isVyWorkspacePath } from './vy.ts';

export type ProjectNavMode = 'tabbed' | 'accordion';
export type ConfigurableProjectTab = 'automations';

export interface ProjectNavTabPrefs {
  readonly automations: boolean;
}

export const DEFAULT_PROJECT_NAV_TAB_PREFS: ProjectNavTabPrefs = {
  automations: true,
};

export const PROJECT_NAV_MODE_STORAGE_KEY = 'ludy:projects:nav-mode';
export const PROJECTS_SIDEBAR_EXPANDED_KEY = 'ludy:projects:sidebar-expanded';
export const PROJECT_NAV_TABS_STORAGE_KEY = 'ludy:projects:nav-tabs';
const PREFS_EVENT = 'ludy:projects-nav-prefs';

function hasLocalStorage(): boolean {
  return typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function';
}

function emitPrefsChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(PREFS_EVENT));
}

function subscribePrefs(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === PROJECT_NAV_MODE_STORAGE_KEY ||
      event.key === PROJECTS_SIDEBAR_EXPANDED_KEY ||
      event.key === PROJECT_NAV_TABS_STORAGE_KEY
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

export function getProjectNavTabPrefs(): ProjectNavTabPrefs {
  if (!hasLocalStorage()) return DEFAULT_PROJECT_NAV_TAB_PREFS;
  try {
    const raw = window.localStorage.getItem(PROJECT_NAV_TABS_STORAGE_KEY);
    if (!raw) return DEFAULT_PROJECT_NAV_TAB_PREFS;
    const parsed = JSON.parse(raw) as Partial<Record<ConfigurableProjectTab, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PROJECT_NAV_TAB_PREFS;
    return {
      automations: typeof parsed.automations === 'boolean' ? parsed.automations : DEFAULT_PROJECT_NAV_TAB_PREFS.automations,
    };
  } catch {
    return DEFAULT_PROJECT_NAV_TAB_PREFS;
  }
}

export function setProjectNavTabPref(tab: ConfigurableProjectTab, enabled: boolean): void {
  const current = getProjectNavTabPrefs();
  const next: ProjectNavTabPrefs = { ...current, [tab]: enabled };
  if (hasLocalStorage()) {
    try {
      window.localStorage.setItem(PROJECT_NAV_TABS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage failures.
    }
  }
  emitPrefsChange();
}

export function getProjectAutomationsTabEnabled(): boolean {
  return getProjectNavTabPrefs().automations;
}

export function setProjectAutomationsTabEnabled(enabled: boolean): void {
  setProjectNavTabPref('automations', enabled);
}

export function useProjectAutomationsTabEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(
    subscribePrefs,
    getProjectAutomationsTabEnabled,
    () => DEFAULT_PROJECT_NAV_TAB_PREFS.automations,
  );
  const update = useCallback((next: boolean) => {
    setProjectAutomationsTabEnabled(next);
  }, []);
  return [enabled, update] as const;
}

export type ShellWidthMode = 'full-bleed' | 'fluid' | 'readable';

const SOCIAL_FLUID_SUBROUTES = new Set([
  'inbox',
  'campaigns',
  'ideas',
  'notifications',
  'channels',
  'feeds',
  'listening',
  'landing-pages',
  'qr-studio',
  'snippets',
  'labels',
]);

// Narrow single-column forms, settings, and single-document editors (docs/plan/navigation-shell-v2.md §4.2, #13300).
function isReadableWorkspacePath(pathname: string): boolean {
  const clean = pathname.replace(/\/+$/, '');
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(clean);
  if (!match) return false;
  const rel = match[1]!.toLowerCase();
  if (
    rel === 'settings' ||
    rel.startsWith('settings/') ||
    rel === 'audit' ||
    rel === 'personal-data' ||
    rel === 'notifications' ||
    rel === 'guide' ||
    rel === 'intake' ||
    rel === 'contacts/import' ||
    rel === 'companies/import' ||
    rel === 'sign/verify' ||
    rel === 'sign/settings'
  ) {
    return true;
  }
  if (/^inbox\/[^/]+$/.test(rel)) return true;
  if (/^sign\/envelopes\/[^/]+$/.test(rel)) return true;
  if (/^meetings\/[^/]+$/.test(rel)) return true;
  if (/^tasks\/[^/]+$/.test(rel)) return true;
  if (rel === 'social/new' || rel === 'social/bio' || rel === 'social/import') return true;
  const socialSeg = /^social\/([^/]+)$/.exec(rel);
  if (socialSeg && !SOCIAL_FLUID_SUBROUTES.has(socialSeg[1]!)) return true;
  return false;
}

// Opt-in full-bleed workspace routes (DESIGN.md §3.8, Wave 14B #6946, Wave 14C #6950, Wave 14D #6953, #10328, #10565, #10566, #10657, #10658, #10659, #10720, #13238):
// Teamwork list/workspace routes (Team tasks list, My Work, Projects list + detail, Notes, Meetings list), Social Inbox, Messenger, Vy Workspace, Deals, Quotes, Sales Orders, Contacts (list + detail, excluding /contacts/import), Companies (list + detail, excluding /companies/import), and Bookings drop the shell padding/max-width cap.
export function isFullBleedWorkspacePath(pathname: string): boolean {
  if (isVyWorkspacePath(pathname)) return true;
  const clean = pathname.replace(/\/+$/, '');
  return (
    /^(?:\/o)?\/[^/]+\/tasks$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/projects(?:\/[^/]+)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/my-work(?:\/.*)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/notes(?:\/.*)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/meetings$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/social\/inbox$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/messenger(?:\/.*)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/deals(?:\/.*)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/quotes$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/orders$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/contacts(?:\/(?!import(?:\/|$))[^/]+)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/companies(?:\/(?!import(?:\/|$))[^/]+)?$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/bookings$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/calendar$/.test(clean) ||
    /^(?:\/o)?\/[^/]+\/mail(?:\/.*)?$/.test(clean)
  );
}

// Full-bleed workspace routes that manage their own vertical scroll panes from md: (768px) upward
// (#14471). Keeping [data-app-shell-scroller] overflow-hidden and overlaying the floating Vy dock
// on these routes prevents competing outer/inner vertical scrollbars on desktop windows.
// Note: /social/inbox only switches to self-scrolling panes at xl: (1280px), and /notes still
// relies on the shell scroller, so both stay on the shell scroller to preserve scrolling.
export function isSelfScrollingFullBleedPath(pathname: string): boolean {
  if (isVyWorkspacePath(pathname)) return true;
  const clean = (pathname.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
  return (
    /^(?:\/o)?\/[^/]+\/calendar$/i.test(clean) ||
    /^(?:\/o)?\/[^/]+\/messenger(?:\/.*)?$/i.test(clean) ||
    /^(?:\/o)?\/[^/]+\/mail(?:\/.*)?$/i.test(clean)
  );
}

// Three-tier workspace content width matrix (docs/plan/navigation-shell-v2.md §4.2, #13300):
// - 'full-bleed': edge-to-edge multi-pane canvases and self-padded workspace routes (`max-w-none px-0 py-0`).
// - 'readable': narrow forms, single-column settings, and single-document editors (`max-w-5xl`, with SettingsFrame `max-w-4xl`).
// - 'fluid' (default): all tables, lists, grids, boards, dashboards, and reports (`max-w-none px-4 py-4 md:px-6 md:py-4`).
export function resolveShellWidthMode(pathname: string): ShellWidthMode {
  if (isFullBleedWorkspacePath(pathname)) return 'full-bleed';
  if (isReadableWorkspacePath(pathname)) return 'readable';
  return 'fluid';
}

export const PROJECT_VIEW_SELECT_EVENT = 'ludy:projects:view-select';

export interface ProjectViewSelectDetail {
  projectId: string;
  view: string;
  channelId?: string | undefined;
  threadId?: string | undefined;
  messageId?: string | undefined;
}

let pendingProjectView: { projectId: string; view: string } | null = null;

export function setPendingProjectView(projectId: string, view: string): void {
  pendingProjectView = { projectId, view };
}

export function peekPendingProjectView(projectId: string): string | undefined {
  return pendingProjectView?.projectId === projectId ? pendingProjectView.view : undefined;
}

export function clearPendingProjectView(projectId: string): void {
  if (pendingProjectView?.projectId === projectId) {
    pendingProjectView = null;
  }
}

export function notifyProjectViewSelect(
  projectId: string,
  view: string,
  extra?: {
    channelId?: string | undefined;
    threadId?: string | undefined;
    messageId?: string | undefined;
  },
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<ProjectViewSelectDetail>(PROJECT_VIEW_SELECT_EVENT, {
      detail: {
        projectId,
        view,
        ...(extra?.channelId !== undefined ? { channelId: extra.channelId } : {}),
        ...(extra?.threadId !== undefined ? { threadId: extra.threadId } : {}),
        ...(extra?.messageId !== undefined ? { messageId: extra.messageId } : {}),
      },
    }),
  );
}

function readViewParam(searchStr: string | undefined): string | null {
  if (typeof searchStr === 'string' && searchStr.length > 0) {
    return new URLSearchParams(searchStr).get('view');
  }
  if (typeof window !== 'undefined') {
    return new URLSearchParams(window.location.search).get('view');
  }
  return null;
}

export function useActiveProjectView(
  activeProjectId: string | null,
  searchStr: string | undefined,
): string | null {
  const [liveView, setLiveView] = useState<string | null>(() => {
    if (!activeProjectId) return null;
    return peekPendingProjectView(activeProjectId) ?? readViewParam(searchStr);
  });

  useEffect(() => {
    if (!activeProjectId) {
      setLiveView(null);
      return;
    }
    setLiveView(peekPendingProjectView(activeProjectId) ?? readViewParam(searchStr));
    if (typeof window === 'undefined') return;
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<ProjectViewSelectDetail>).detail;
      if (detail?.projectId === activeProjectId) {
        setLiveView(detail.view);
      }
    };
    const onPopState = () => {
      setLiveView(new URLSearchParams(window.location.search).get('view'));
    };
    window.addEventListener(PROJECT_VIEW_SELECT_EVENT, onSelect);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener(PROJECT_VIEW_SELECT_EVENT, onSelect);
      window.removeEventListener('popstate', onPopState);
    };
  }, [activeProjectId, searchStr]);

  return liveView;
}

// Extract the active project ID from `/<slug>/projects/<id>` paths.
export function activeProjectIdFromPath(pathname: string): string | null {
  const clean = pathname.replace(/\/+$/, '');
  const match = /^(?:\/o)?\/[^/]+\/projects\/([^/]+)$/.exec(clean);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
