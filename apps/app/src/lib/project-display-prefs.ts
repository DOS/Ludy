// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Projects Display preferences and per-project collapsed Board/List state (Wave 14B Slice 2 #6947, Wave 16B Slice 2 #7976).
import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const PROJECT_GROUP_BY_VALUES = [
  'status',
  'priority',
  'assignee',
  'milestone',
  'issueType',
  'none',
] as const;

export type ProjectGroupBy = (typeof PROJECT_GROUP_BY_VALUES)[number];

export const PROJECT_SWIMLANE_BY_VALUES = [
  'none',
  'priority',
  'assignee',
  'milestone',
] as const;

export type ProjectSwimlaneBy = (typeof PROJECT_SWIMLANE_BY_VALUES)[number];

export const PROJECT_DISPLAY_DENSITIES = ['comfortable', 'compact'] as const;

export type ProjectDisplayDensity = (typeof PROJECT_DISPLAY_DENSITIES)[number];

export const PROJECT_DISPLAY_PROPERTIES = [
  'id',
  'priority',
  'milestone',
  'labels',
  'dueDate',
  'assignee',
  'issueType',
  'subIssues',
  'github',
  'estimates',
  'dependencies',
  'customFields',
] as const;

export type ProjectDisplayProperty = (typeof PROJECT_DISPLAY_PROPERTIES)[number];

export interface ProjectDisplayPrefs {
  groupBy: ProjectGroupBy;
  swimlaneBy: ProjectSwimlaneBy;
  density: ProjectDisplayDensity;
  showEmptyCols: boolean;
  showSubIssues: boolean;
  showCompleted: boolean;
  properties: Record<ProjectDisplayProperty, boolean>;
}

export const DEFAULT_PROJECT_DISPLAY_PREFS: ProjectDisplayPrefs = {
  groupBy: 'status',
  swimlaneBy: 'none',
  density: 'comfortable',
  showEmptyCols: true,
  showSubIssues: true,
  showCompleted: true,
  properties: {
    id: true,
    priority: true,
    milestone: true,
    labels: true,
    dueDate: true,
    assignee: true,
    issueType: true,
    subIssues: true,
    github: true,
    estimates: true,
    dependencies: true,
    customFields: true,
  },
};

export const PROJECT_DISPLAY_PREFS_STORAGE_KEY = 'ludy:projects:display-prefs';
export const PROJECT_COLLAPSED_COLS_STORAGE_KEY_PREFIX = 'ludy:projects:collapsed-cols:';
export const PROJECT_COLLAPSED_SWIMLANES_STORAGE_KEY_PREFIX = 'ludy:projects:collapsed-swimlanes:';
export const PROJECT_COLLAPSED_LIST_GROUPS_STORAGE_KEY_PREFIX = 'ludy:projects:collapsed-list-groups:';

const DISPLAY_PREFS_EVENT = 'ludy:projects-display-prefs';
const COLLAPSED_COLS_EVENT = 'ludy:projects-collapsed-cols';
const COLLAPSED_SWIMLANES_EVENT = 'ludy:projects-collapsed-swimlanes';
const COLLAPSED_LIST_GROUPS_EVENT = 'ludy:projects-collapsed-list-groups';

const EMPTY_STRING_LIST: readonly string[] = [];

const GROUP_BY_SET: ReadonlySet<string> = new Set(PROJECT_GROUP_BY_VALUES);
const SWIMLANE_BY_SET: ReadonlySet<string> = new Set(PROJECT_SWIMLANE_BY_VALUES);
const DENSITY_SET: ReadonlySet<string> = new Set(PROJECT_DISPLAY_DENSITIES);

let cachedPrefsRaw: string | null | undefined;
let cachedPrefsValue: ProjectDisplayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS;
let prefsStorageWriteFailed = false;

function emitWindowEvent(eventName: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(eventName));
}

function subscribeDisplayPrefs(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PROJECT_DISPLAY_PREFS_STORAGE_KEY) {
      onStoreChange();
    }
  };
  window.addEventListener(DISPLAY_PREFS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    window.removeEventListener(DISPLAY_PREFS_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function parseProjectDisplayPrefs(raw: string | null): ProjectDisplayPrefs {
  if (!raw) return DEFAULT_PROJECT_DISPLAY_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PROJECT_DISPLAY_PREFS;
    const rawProps =
      parsed.properties && typeof parsed.properties === 'object'
        ? (parsed.properties as Partial<Record<ProjectDisplayProperty, unknown>>)
        : {};
    const groupBy: ProjectGroupBy =
      typeof parsed.groupBy === 'string' && GROUP_BY_SET.has(parsed.groupBy)
        ? (parsed.groupBy as ProjectGroupBy)
        : DEFAULT_PROJECT_DISPLAY_PREFS.groupBy;
    const rawSwimlaneBy: ProjectSwimlaneBy =
      typeof parsed.swimlaneBy === 'string' && SWIMLANE_BY_SET.has(parsed.swimlaneBy)
        ? (parsed.swimlaneBy as ProjectSwimlaneBy)
        : DEFAULT_PROJECT_DISPLAY_PREFS.swimlaneBy;
    const swimlaneBy: ProjectSwimlaneBy =
      rawSwimlaneBy !== 'none' && rawSwimlaneBy === groupBy ? 'none' : rawSwimlaneBy;
    const density: ProjectDisplayDensity =
      typeof parsed.density === 'string' && DENSITY_SET.has(parsed.density)
        ? (parsed.density as ProjectDisplayDensity)
        : DEFAULT_PROJECT_DISPLAY_PREFS.density;
    return {
      groupBy,
      swimlaneBy,
      density,
      showEmptyCols: typeof parsed.showEmptyCols === 'boolean' ? parsed.showEmptyCols : true,
      showSubIssues: typeof parsed.showSubIssues === 'boolean' ? parsed.showSubIssues : true,
      showCompleted: typeof parsed.showCompleted === 'boolean' ? parsed.showCompleted : true,
      properties: {
        id: typeof rawProps.id === 'boolean' ? rawProps.id : true,
        priority: typeof rawProps.priority === 'boolean' ? rawProps.priority : true,
        milestone: typeof rawProps.milestone === 'boolean' ? rawProps.milestone : true,
        labels: typeof rawProps.labels === 'boolean' ? rawProps.labels : true,
        dueDate: typeof rawProps.dueDate === 'boolean' ? rawProps.dueDate : true,
        assignee: typeof rawProps.assignee === 'boolean' ? rawProps.assignee : true,
        issueType: typeof rawProps.issueType === 'boolean' ? rawProps.issueType : true,
        subIssues: typeof rawProps.subIssues === 'boolean' ? rawProps.subIssues : true,
        github: typeof rawProps.github === 'boolean' ? rawProps.github : true,
        estimates: typeof rawProps.estimates === 'boolean' ? rawProps.estimates : true,
        dependencies: typeof rawProps.dependencies === 'boolean' ? rawProps.dependencies : true,
        customFields: typeof rawProps.customFields === 'boolean' ? rawProps.customFields : true,
      },
    };
  } catch {
    return DEFAULT_PROJECT_DISPLAY_PREFS;
  }
}

export function getProjectDisplayPrefs(): ProjectDisplayPrefs {
  if (typeof window === 'undefined') return DEFAULT_PROJECT_DISPLAY_PREFS;
  if (prefsStorageWriteFailed) return cachedPrefsValue;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(PROJECT_DISPLAY_PREFS_STORAGE_KEY);
  } catch {
    return cachedPrefsValue;
  }
  if (raw === cachedPrefsRaw) return cachedPrefsValue;
  cachedPrefsRaw = raw;
  cachedPrefsValue = parseProjectDisplayPrefs(raw);
  return cachedPrefsValue;
}

export function setProjectDisplayPrefs(next: ProjectDisplayPrefs): void {
  if (typeof window === 'undefined') return;
  const serialized = JSON.stringify(next);
  try {
    window.localStorage.setItem(PROJECT_DISPLAY_PREFS_STORAGE_KEY, serialized);
    prefsStorageWriteFailed = false;
  } catch {
    // Private browsing or storage quota disabled: keep in-memory fallback active.
    prefsStorageWriteFailed = true;
  }
  cachedPrefsRaw = serialized;
  cachedPrefsValue = next;
  emitWindowEvent(DISPLAY_PREFS_EVENT);
}

export function resetProjectDisplayPrefs(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(PROJECT_DISPLAY_PREFS_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
  prefsStorageWriteFailed = false;
  cachedPrefsRaw = null;
  cachedPrefsValue = DEFAULT_PROJECT_DISPLAY_PREFS;
  emitWindowEvent(DISPLAY_PREFS_EVENT);
}

export function isDefaultProjectDisplayPrefs(prefs: ProjectDisplayPrefs): boolean {
  if (
    prefs.groupBy !== DEFAULT_PROJECT_DISPLAY_PREFS.groupBy ||
    prefs.swimlaneBy !== DEFAULT_PROJECT_DISPLAY_PREFS.swimlaneBy ||
    prefs.density !== DEFAULT_PROJECT_DISPLAY_PREFS.density ||
    !prefs.showEmptyCols ||
    !prefs.showSubIssues ||
    !prefs.showCompleted
  ) {
    return false;
  }
  return PROJECT_DISPLAY_PROPERTIES.every((prop) => prefs.properties[prop]);
}

export function hasNonDefaultDisplayPrefs(prefs: ProjectDisplayPrefs): boolean {
  return !isDefaultProjectDisplayPrefs(prefs);
}

export interface ProjectDisplayPrefsActions {
  setGroupBy: (groupBy: ProjectGroupBy) => void;
  setSwimlaneBy: (swimlaneBy: ProjectSwimlaneBy) => void;
  setDensity?: ((density: ProjectDisplayDensity) => void) | undefined;
  setShowEmptyCols: (show: boolean) => void;
  setShowSubIssues: (show: boolean) => void;
  setShowCompleted: (show: boolean) => void;
  toggleProperty: (prop: ProjectDisplayProperty) => void;
  reset: () => void;
}

export function useProjectDisplayPrefs(): readonly [ProjectDisplayPrefs, ProjectDisplayPrefsActions] {
  const prefs = useSyncExternalStore(
    subscribeDisplayPrefs,
    getProjectDisplayPrefs,
    () => DEFAULT_PROJECT_DISPLAY_PREFS,
  );

  const setGroupBy = useCallback((groupBy: ProjectGroupBy) => {
    const current = getProjectDisplayPrefs();
    const nextSwimlaneBy: ProjectSwimlaneBy =
      current.swimlaneBy !== 'none' && current.swimlaneBy === groupBy ? 'none' : current.swimlaneBy;
    setProjectDisplayPrefs({ ...current, groupBy, swimlaneBy: nextSwimlaneBy });
  }, []);

  const setSwimlaneBy = useCallback((swimlaneBy: ProjectSwimlaneBy) => {
    const current = getProjectDisplayPrefs();
    if (swimlaneBy !== 'none' && swimlaneBy === current.groupBy) return;
    setProjectDisplayPrefs({ ...current, swimlaneBy });
  }, []);

  const setDensity = useCallback((density: ProjectDisplayDensity) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, density });
  }, []);

  const setShowEmptyCols = useCallback((show: boolean) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, showEmptyCols: show });
  }, []);

  const setShowSubIssues = useCallback((show: boolean) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, showSubIssues: show });
  }, []);

  const setShowCompleted = useCallback((show: boolean) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, showCompleted: show });
  }, []);

  const toggleProperty = useCallback((prop: ProjectDisplayProperty) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({
      ...current,
      properties: {
        ...current.properties,
        [prop]: !current.properties[prop],
      },
    });
  }, []);

  const reset = useCallback(() => {
    resetProjectDisplayPrefs();
  }, []);

  const actions = useMemo<ProjectDisplayPrefsActions>(
    () => ({
      setGroupBy,
      setSwimlaneBy,
      setDensity,
      setShowEmptyCols,
      setShowSubIssues,
      setShowCompleted,
      toggleProperty,
      reset,
    }),
    [setGroupBy, setSwimlaneBy, setDensity, setShowEmptyCols, setShowSubIssues, setShowCompleted, toggleProperty, reset],
  );

  return [prefs, actions] as const;
}

interface CollapsedListStore {
  get: (projectId: string) => readonly string[];
  set: (projectId: string, keys: readonly string[]) => void;
  toggle: (projectId: string, key: string) => void;
  useStore: (projectId: string | undefined) => readonly [readonly string[], (key: string) => void];
}

function parseCollapsedList(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_STRING_LIST;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY_STRING_LIST;
    const valid = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    return valid.length > 0 ? Array.from(new Set(valid)) : EMPTY_STRING_LIST;
  } catch {
    return EMPTY_STRING_LIST;
  }
}

function createPerProjectCollapsedStore(keyPrefix: string, eventName: string): CollapsedListStore {
  const cache = new Map<string, { raw: string | null; value: readonly string[]; writeFailed?: boolean }>();

  const storageKeyOf = (projectId: string): string => `${keyPrefix}${projectId}`;

  const get = (projectId: string): readonly string[] => {
    if (typeof window === 'undefined' || !projectId) return EMPTY_STRING_LIST;
    const cached = cache.get(projectId);
    if (cached?.writeFailed) return cached.value;
    const key = storageKeyOf(projectId);
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      return cached?.value ?? EMPTY_STRING_LIST;
    }
    if (cached && cached.raw === raw) return cached.value;
    const parsed = parseCollapsedList(raw);
    cache.set(projectId, { raw, value: parsed });
    return parsed;
  };

  const set = (projectId: string, keys: readonly string[]): void => {
    if (typeof window === 'undefined' || !projectId) return;
    const unique = Array.from(new Set(keys.filter((k) => k.length > 0)));
    const storageKey = storageKeyOf(projectId);
    if (unique.length === 0) {
      let writeFailed = false;
      try {
        window.localStorage.removeItem(storageKey);
      } catch {
        writeFailed = true;
      }
      cache.set(projectId, { raw: null, value: EMPTY_STRING_LIST, writeFailed });
    } else {
      const serialized = JSON.stringify(unique);
      let writeFailed = false;
      try {
        window.localStorage.setItem(storageKey, serialized);
      } catch {
        writeFailed = true;
      }
      cache.set(projectId, { raw: serialized, value: unique, writeFailed });
    }
    emitWindowEvent(eventName);
  };

  const toggle = (projectId: string, itemKey: string): void => {
    if (!projectId || !itemKey) return;
    const current = get(projectId);
    const next = current.includes(itemKey) ? current.filter((k) => k !== itemKey) : [...current, itemKey];
    set(projectId, next);
  };

  const useStore = (projectId: string | undefined): readonly [readonly string[], (key: string) => void] => {
    const subscribe = useCallback(
      (onStoreChange: () => void) => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || !projectId) {
          return () => {};
        }
        const key = storageKeyOf(projectId);
        const onStorage = (event: StorageEvent) => {
          if (event.key === null || event.key === key) {
            onStoreChange();
          }
        };
        window.addEventListener(eventName, onStoreChange);
        window.addEventListener('storage', onStorage);
        return () => {
          if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
          window.removeEventListener(eventName, onStoreChange);
          window.removeEventListener('storage', onStorage);
        };
      },
      [projectId],
    );

    const getSnapshot = useCallback(() => (projectId ? get(projectId) : EMPTY_STRING_LIST), [projectId]);

    const collapsed = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_STRING_LIST);

    const onToggle = useCallback(
      (itemKey: string) => {
        if (!projectId) return;
        toggle(projectId, itemKey);
      },
      [projectId],
    );

    return [collapsed, onToggle] as const;
  };

  return { get, set, toggle, useStore };
}

const collapsedColsStore = createPerProjectCollapsedStore(
  PROJECT_COLLAPSED_COLS_STORAGE_KEY_PREFIX,
  COLLAPSED_COLS_EVENT,
);

const collapsedSwimlanesStore = createPerProjectCollapsedStore(
  PROJECT_COLLAPSED_SWIMLANES_STORAGE_KEY_PREFIX,
  COLLAPSED_SWIMLANES_EVENT,
);

const collapsedListGroupsStore = createPerProjectCollapsedStore(
  PROJECT_COLLAPSED_LIST_GROUPS_STORAGE_KEY_PREFIX,
  COLLAPSED_LIST_GROUPS_EVENT,
);

export const getCollapsedBoardColumns = collapsedColsStore.get;
export const useCollapsedBoardColumns = collapsedColsStore.useStore;

export const getCollapsedBoardSwimlanes = collapsedSwimlanesStore.get;
export const useCollapsedBoardSwimlanes = collapsedSwimlanesStore.useStore;

export const getCollapsedListGroups = collapsedListGroupsStore.get;
export const useCollapsedListGroups = collapsedListGroupsStore.useStore;
