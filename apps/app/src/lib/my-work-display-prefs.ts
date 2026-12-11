// SPDX-License-Identifier: AGPL-3.0-only
// Per-org Display & Grouping preferences for /o/$slug/my-work (Wave 16C Slice 2, #8047, #8045).
import type { MyWorkLayoutMode } from './my-work-prefs.ts';

export const MY_WORK_GROUP_BY_VALUES = ['due', 'priority', 'list', 'none'] as const;
export type MyWorkGroupBy = (typeof MY_WORK_GROUP_BY_VALUES)[number];

export const MY_WORK_SORT_BY_VALUES = ['manual', 'priority', 'due_date', 'deadline', 'title'] as const;
export type MyWorkSortBy = (typeof MY_WORK_SORT_BY_VALUES)[number];

export const MY_WORK_DISPLAY_PROPERTIES = [
  'due',
  'deadline',
  'list',
  'priority',
  'tags',
  'steps',
  'timeblock',
] as const;
export type MyWorkDisplayProperty = (typeof MY_WORK_DISPLAY_PROPERTIES)[number];

export type MyWorkDisplayProperties = Record<MyWorkDisplayProperty, boolean>;

export interface MyWorkDisplayPrefs {
  groupBy: MyWorkGroupBy;
  sortBy: MyWorkSortBy;
  showTeamTasks: boolean;
  showEmptyGroups: boolean;
  properties: MyWorkDisplayProperties;
}

export const DEFAULT_MY_WORK_DISPLAY_PREFS: MyWorkDisplayPrefs = {
  groupBy: 'due',
  sortBy: 'manual',
  showTeamTasks: true,
  showEmptyGroups: false,
  properties: {
    due: true,
    deadline: true,
    list: true,
    priority: true,
    tags: true,
    steps: true,
    timeblock: true,
  },
};

const STORAGE_KEY_PREFIX = 'ludy:my-work:display-prefs:';
const GROUP_BY_SET: ReadonlySet<string> = new Set(MY_WORK_GROUP_BY_VALUES);
const SORT_BY_SET: ReadonlySet<string> = new Set(MY_WORK_SORT_BY_VALUES);

function storageKeyFor(slug: string): string {
  const clean = slug.trim() || 'default';
  return `${STORAGE_KEY_PREFIX}${clean}`;
}

function resolveReadStorage(storage?: Pick<Storage, 'getItem'> | null): Pick<Storage, 'getItem'> | null {
  if (storage !== undefined) return storage;
  if (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.getItem === 'function'
  ) {
    return window.localStorage;
  }
  return null;
}

function resolveWriteStorage(storage?: Pick<Storage, 'setItem'> | null): Pick<Storage, 'setItem'> | null {
  if (storage !== undefined) return storage;
  if (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.setItem === 'function'
  ) {
    return window.localStorage;
  }
  return null;
}

function parseMyWorkDisplayPrefs(raw: string | null): MyWorkDisplayPrefs {
  if (!raw) return DEFAULT_MY_WORK_DISPLAY_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_MY_WORK_DISPLAY_PREFS;
    const rawProps =
      parsed.properties && typeof parsed.properties === 'object'
        ? (parsed.properties as Partial<Record<MyWorkDisplayProperty, unknown>>)
        : {};
    return {
      groupBy:
        typeof parsed.groupBy === 'string' && GROUP_BY_SET.has(parsed.groupBy)
          ? (parsed.groupBy as MyWorkGroupBy)
          : DEFAULT_MY_WORK_DISPLAY_PREFS.groupBy,
      sortBy:
        typeof parsed.sortBy === 'string' && SORT_BY_SET.has(parsed.sortBy)
          ? (parsed.sortBy as MyWorkSortBy)
          : DEFAULT_MY_WORK_DISPLAY_PREFS.sortBy,
      showTeamTasks:
        typeof parsed.showTeamTasks === 'boolean'
          ? parsed.showTeamTasks
          : DEFAULT_MY_WORK_DISPLAY_PREFS.showTeamTasks,
      showEmptyGroups:
        typeof parsed.showEmptyGroups === 'boolean'
          ? parsed.showEmptyGroups
          : DEFAULT_MY_WORK_DISPLAY_PREFS.showEmptyGroups,
      properties: {
        due: typeof rawProps.due === 'boolean' ? rawProps.due : true,
        deadline: typeof rawProps.deadline === 'boolean' ? rawProps.deadline : true,
        list: typeof rawProps.list === 'boolean' ? rawProps.list : true,
        priority: typeof rawProps.priority === 'boolean' ? rawProps.priority : true,
        tags: typeof rawProps.tags === 'boolean' ? rawProps.tags : true,
        steps: typeof rawProps.steps === 'boolean' ? rawProps.steps : true,
        timeblock: typeof rawProps.timeblock === 'boolean' ? rawProps.timeblock : true,
      },
    };
  } catch {
    return DEFAULT_MY_WORK_DISPLAY_PREFS;
  }
}

export function readMyWorkDisplayPrefs(
  slug: string,
  storage?: Pick<Storage, 'getItem'> | null,
): MyWorkDisplayPrefs {
  const store = resolveReadStorage(storage);
  if (!store) return DEFAULT_MY_WORK_DISPLAY_PREFS;
  try {
    return parseMyWorkDisplayPrefs(store.getItem(storageKeyFor(slug)));
  } catch {
    return DEFAULT_MY_WORK_DISPLAY_PREFS;
  }
}

export function writeMyWorkDisplayPrefs(
  slug: string,
  prefs: MyWorkDisplayPrefs,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const store = resolveWriteStorage(storage);
  if (!store) return;
  try {
    store.setItem(storageKeyFor(slug), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function countMyWorkDisplayCustomizations(
  prefs: MyWorkDisplayPrefs,
  opts?: {
    layoutMode?: MyWorkLayoutMode | undefined;
    splitCalendarOpen?: boolean | undefined;
  },
): number {
  let count = 0;
  if (prefs.groupBy !== DEFAULT_MY_WORK_DISPLAY_PREFS.groupBy) count += 1;
  if (prefs.sortBy !== DEFAULT_MY_WORK_DISPLAY_PREFS.sortBy) count += 1;
  if (prefs.showTeamTasks !== DEFAULT_MY_WORK_DISPLAY_PREFS.showTeamTasks) count += 1;
  if (prefs.showEmptyGroups !== DEFAULT_MY_WORK_DISPLAY_PREFS.showEmptyGroups) count += 1;
  for (const prop of MY_WORK_DISPLAY_PROPERTIES) {
    if (prefs.properties[prop] !== DEFAULT_MY_WORK_DISPLAY_PREFS.properties[prop]) {
      count += 1;
    }
  }
  if (opts?.layoutMode === 'list') count += 1;
  if (opts?.splitCalendarOpen === true) count += 1;
  return count;
}
