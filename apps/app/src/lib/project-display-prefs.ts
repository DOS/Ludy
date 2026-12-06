// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Projects Display preferences and per-project collapsed Kanban columns (Wave 14B Slice 2, #6947).
import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const PROJECT_DISPLAY_PROPERTIES = [
  'id',
  'priority',
  'milestone',
  'labels',
  'dueDate',
  'assignee',
] as const;

export type ProjectDisplayProperty = (typeof PROJECT_DISPLAY_PROPERTIES)[number];

export interface ProjectDisplayPrefs {
  showEmptyCols: boolean;
  showSubIssues: boolean;
  properties: Record<ProjectDisplayProperty, boolean>;
}

export const DEFAULT_PROJECT_DISPLAY_PREFS: ProjectDisplayPrefs = {
  showEmptyCols: true,
  showSubIssues: true,
  properties: {
    id: true,
    priority: true,
    milestone: true,
    labels: true,
    dueDate: true,
    assignee: true,
  },
};

export const PROJECT_DISPLAY_PREFS_STORAGE_KEY = 'ludy:projects:display-prefs';
export const PROJECT_COLLAPSED_COLS_STORAGE_KEY_PREFIX = 'ludy:projects:collapsed-cols:';
const DISPLAY_PREFS_EVENT = 'ludy:projects-display-prefs';
const COLLAPSED_COLS_EVENT = 'ludy:projects-collapsed-cols';

const EMPTY_COLLAPSED_COLS: readonly string[] = [];

let cachedPrefsRaw: string | null | undefined;
let cachedPrefsValue: ProjectDisplayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS;
let prefsStorageWriteFailed = false;

const collapsedColsCache = new Map<string, { raw: string | null; value: readonly string[]; writeFailed?: boolean }>();

function emitDisplayPrefsChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(DISPLAY_PREFS_EVENT));
}

function emitCollapsedColsChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(COLLAPSED_COLS_EVENT));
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

function parseProjectDisplayPrefs(raw: string | null): ProjectDisplayPrefs {
  if (!raw) return DEFAULT_PROJECT_DISPLAY_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectDisplayPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PROJECT_DISPLAY_PREFS;
    const rawProps =
      parsed.properties && typeof parsed.properties === 'object'
        ? (parsed.properties as Partial<Record<ProjectDisplayProperty, unknown>>)
        : {};
    return {
      showEmptyCols: typeof parsed.showEmptyCols === 'boolean' ? parsed.showEmptyCols : true,
      showSubIssues: typeof parsed.showSubIssues === 'boolean' ? parsed.showSubIssues : true,
      properties: {
        id: typeof rawProps.id === 'boolean' ? rawProps.id : true,
        priority: typeof rawProps.priority === 'boolean' ? rawProps.priority : true,
        milestone: typeof rawProps.milestone === 'boolean' ? rawProps.milestone : true,
        labels: typeof rawProps.labels === 'boolean' ? rawProps.labels : true,
        dueDate: typeof rawProps.dueDate === 'boolean' ? rawProps.dueDate : true,
        assignee: typeof rawProps.assignee === 'boolean' ? rawProps.assignee : true,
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
  emitDisplayPrefsChange();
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
  emitDisplayPrefsChange();
}

export function isDefaultProjectDisplayPrefs(prefs: ProjectDisplayPrefs): boolean {
  if (!prefs.showEmptyCols || !prefs.showSubIssues) return false;
  return PROJECT_DISPLAY_PROPERTIES.every((prop) => prefs.properties[prop]);
}

export interface ProjectDisplayPrefsActions {
  setShowEmptyCols: (show: boolean) => void;
  setShowSubIssues: (show: boolean) => void;
  toggleProperty: (prop: ProjectDisplayProperty) => void;
  reset: () => void;
}

export function useProjectDisplayPrefs(): readonly [ProjectDisplayPrefs, ProjectDisplayPrefsActions] {
  const prefs = useSyncExternalStore(
    subscribeDisplayPrefs,
    getProjectDisplayPrefs,
    () => DEFAULT_PROJECT_DISPLAY_PREFS,
  );

  const setShowEmptyCols = useCallback((show: boolean) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, showEmptyCols: show });
  }, []);

  const setShowSubIssues = useCallback((show: boolean) => {
    const current = getProjectDisplayPrefs();
    setProjectDisplayPrefs({ ...current, showSubIssues: show });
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
    () => ({ setShowEmptyCols, setShowSubIssues, toggleProperty, reset }),
    [setShowEmptyCols, setShowSubIssues, toggleProperty, reset],
  );

  return [prefs, actions] as const;
}

function collapsedColsKey(projectId: string): string {
  return `${PROJECT_COLLAPSED_COLS_STORAGE_KEY_PREFIX}${projectId}`;
}

function parseCollapsedCols(raw: string | null): readonly string[] {
  if (!raw) return EMPTY_COLLAPSED_COLS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY_COLLAPSED_COLS;
    const valid = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    return valid.length > 0 ? Array.from(new Set(valid)) : EMPTY_COLLAPSED_COLS;
  } catch {
    return EMPTY_COLLAPSED_COLS;
  }
}

export function getCollapsedBoardColumns(projectId: string): readonly string[] {
  if (typeof window === 'undefined' || !projectId) return EMPTY_COLLAPSED_COLS;
  const cached = collapsedColsCache.get(projectId);
  if (cached?.writeFailed) return cached.value;
  const key = collapsedColsKey(projectId);
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return cached?.value ?? EMPTY_COLLAPSED_COLS;
  }
  if (cached && cached.raw === raw) return cached.value;
  const parsed = parseCollapsedCols(raw);
  collapsedColsCache.set(projectId, { raw, value: parsed });
  return parsed;
}

export function setCollapsedBoardColumns(projectId: string, keys: readonly string[]): void {
  if (typeof window === 'undefined' || !projectId) return;
  const unique = Array.from(new Set(keys.filter((k) => k.length > 0)));
  const storageKey = collapsedColsKey(projectId);
  if (unique.length === 0) {
    let writeFailed = false;
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      writeFailed = true;
    }
    collapsedColsCache.set(projectId, { raw: null, value: EMPTY_COLLAPSED_COLS, writeFailed });
  } else {
    const serialized = JSON.stringify(unique);
    let writeFailed = false;
    try {
      window.localStorage.setItem(storageKey, serialized);
    } catch {
      writeFailed = true;
    }
    collapsedColsCache.set(projectId, { raw: serialized, value: unique, writeFailed });
  }
  emitCollapsedColsChange();
}

export function toggleCollapsedBoardColumn(projectId: string, columnKey: string): void {
  if (!projectId || !columnKey) return;
  const current = getCollapsedBoardColumns(projectId);
  const next = current.includes(columnKey)
    ? current.filter((k) => k !== columnKey)
    : [...current, columnKey];
  setCollapsedBoardColumns(projectId, next);
}

export function useCollapsedBoardColumns(
  projectId: string | undefined,
): readonly [readonly string[], (columnKey: string) => void] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || !projectId) {
        return () => {};
      }
      const key = collapsedColsKey(projectId);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) {
          onStoreChange();
        }
      };
      window.addEventListener(COLLAPSED_COLS_EVENT, onStoreChange);
      window.addEventListener('storage', onStorage);
      return () => {
        if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
        window.removeEventListener(COLLAPSED_COLS_EVENT, onStoreChange);
        window.removeEventListener('storage', onStorage);
      };
    },
    [projectId],
  );

  const getSnapshot = useCallback(
    () => (projectId ? getCollapsedBoardColumns(projectId) : EMPTY_COLLAPSED_COLS),
    [projectId],
  );

  const collapsed = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_COLLAPSED_COLS);

  const toggle = useCallback(
    (columnKey: string) => {
      if (!projectId) return;
      toggleCollapsedBoardColumn(projectId, columnKey);
    },
    [projectId],
  );

  return [collapsed, toggle] as const;
}
