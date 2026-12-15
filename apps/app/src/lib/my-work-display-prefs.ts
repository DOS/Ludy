// SPDX-License-Identifier: AGPL-3.0-only
// Per-org Display & Grouping preferences for /$slug/my-work (Wave 16C Slice 2, #8047, #8045).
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

export interface MyWorkTableGridOptions {
  due: boolean;
  deadline: boolean;
  list: boolean;
  actions?: boolean | undefined;
  compactWidth?: boolean | undefined;
}

const WIDE_LG_GRID_BY_FLAGS: Readonly<Record<string, string>> = {
  '1111': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_9rem_8rem]',
  '1110': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_9rem]',
  '1101': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_8rem]',
  '1100': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem]',
  '1011': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_9rem_8rem]',
  '1010': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_9rem]',
  '1001': 'lg:grid-cols-[minmax(0,1fr)_8.5rem_8rem]',
  '1000': 'lg:grid-cols-[minmax(0,1fr)_8.5rem]',
  '0111': 'lg:grid-cols-[minmax(0,1fr)_7.5rem_9rem_8rem]',
  '0110': 'lg:grid-cols-[minmax(0,1fr)_7.5rem_9rem]',
  '0101': 'lg:grid-cols-[minmax(0,1fr)_7.5rem_8rem]',
  '0100': 'lg:grid-cols-[minmax(0,1fr)_7.5rem]',
  '0011': 'lg:grid-cols-[minmax(0,1fr)_9rem_8rem]',
  '0010': 'lg:grid-cols-[minmax(0,1fr)_9rem]',
  '0001': 'lg:grid-cols-[minmax(0,1fr)_8rem]',
  '0000': 'lg:grid-cols-[minmax(0,1fr)]',
};

const WIDE_XL_GRID_BY_FLAGS: Readonly<Record<string, string>> = {
  '1111': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_9rem_8rem]',
  '1110': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_9rem]',
  '1101': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_8rem]',
  '1100': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem]',
  '1011': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_9rem_8rem]',
  '1010': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_9rem]',
  '1001': 'xl:grid-cols-[minmax(0,1fr)_8.5rem_8rem]',
  '1000': 'xl:grid-cols-[minmax(0,1fr)_8.5rem]',
  '0111': 'xl:grid-cols-[minmax(0,1fr)_7.5rem_9rem_8rem]',
  '0110': 'xl:grid-cols-[minmax(0,1fr)_7.5rem_9rem]',
  '0101': 'xl:grid-cols-[minmax(0,1fr)_7.5rem_8rem]',
  '0100': 'xl:grid-cols-[minmax(0,1fr)_7.5rem]',
  '0011': 'xl:grid-cols-[minmax(0,1fr)_9rem_8rem]',
  '0010': 'xl:grid-cols-[minmax(0,1fr)_9rem]',
  '0001': 'xl:grid-cols-[minmax(0,1fr)_8rem]',
  '0000': 'xl:grid-cols-[minmax(0,1fr)]',
};

/** Responsive grid column tracks with static Tailwind literals for the shared borderless My Work table (#9018). */
export function myWorkTableGridClass({
  due,
  deadline,
  list,
  actions = false,
  compactWidth = false,
}: MyWorkTableGridOptions): string {
  const base = due
    ? 'grid grid-cols-[minmax(0,1fr)_auto] items-center'
    : 'grid grid-cols-[minmax(0,1fr)] items-center';
  const md = due
    ? actions
      ? 'md:grid-cols-[minmax(0,1fr)_8.5rem_8rem]'
      : 'md:grid-cols-[minmax(0,1fr)_8.5rem]'
    : actions
      ? 'md:grid-cols-[minmax(0,1fr)_8rem]'
      : 'md:grid-cols-[minmax(0,1fr)]';
  const flagKey = `${due ? '1' : '0'}${deadline ? '1' : '0'}${list ? '1' : '0'}${actions ? '1' : '0'}`;
  const wide = (compactWidth ? WIDE_XL_GRID_BY_FLAGS[flagKey] : WIDE_LG_GRID_BY_FLAGS[flagKey]) ?? '';

  return `${base} ${md} ${wide}`;
}
