// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Project Spreadsheet (Table) view (Wave 19C Slice 2, #8919, Refs #8915):
// column registry, per-project localStorage visibility prefs, decimal.js-safe sorting & rollups,
// row grouping, and non-trapping keyboard grid navigation.
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectTaskCard,
  type ProjectTaskCustomFieldValue,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Decimal, money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import type { TaskStatus } from './agents.ts';
import {
  filterVisibleProjectTasks,
  groupTasksByField,
  type TaskGroupBucket,
  type TaskGroupingContext,
} from './project-board-grouping.ts';
import type { ProjectGroupBy } from './project-display-prefs.ts';
import { resolveBoardColumnId } from './projects.ts';
import { taskTitleText } from './task-title.ts';

export const SPREADSHEET_BUILTIN_COLUMNS = [
  'key',
  'title',
  'status',
  'priority',
  'issueType',
  'assignee',
  'due',
  'milestone',
  'cycle',
  'points',
  'labels',
] as const;

export type SpreadsheetBuiltinColumnId = (typeof SPREADSHEET_BUILTIN_COLUMNS)[number];
export type SpreadsheetCustomColumnId = `cf:${string}`;
export type SpreadsheetColumnId = SpreadsheetBuiltinColumnId | SpreadsheetCustomColumnId;

export interface SpreadsheetColumnDef {
  id: SpreadsheetColumnId;
  kind: 'builtin' | 'custom';
  builtinId?: SpreadsheetBuiltinColumnId | undefined;
  customField?: ProjectCustomField | undefined;
  defaultVisible: boolean;
  locked?: boolean | undefined;
  sortable: boolean;
  numeric?: boolean | undefined;
}

const DEFAULT_VISIBLE_BUILTINS: ReadonlySet<SpreadsheetBuiltinColumnId> = new Set([
  'title',
  'status',
  'priority',
  'assignee',
  'due',
  'milestone',
]);

export function customFieldColumnId(fieldId: string): SpreadsheetCustomColumnId {
  return `cf:${fieldId}`;
}

export function customFieldIdFromColumnId(columnId: SpreadsheetColumnId): string | null {
  return columnId.startsWith('cf:') ? columnId.slice(3) : null;
}

export const SPREADSHEET_BUILTIN_COLUMN_LABEL_KEYS: Record<
  SpreadsheetBuiltinColumnId,
  `spreadsheet.columns.${SpreadsheetBuiltinColumnId}`
> = {
  key: 'spreadsheet.columns.key',
  title: 'spreadsheet.columns.title',
  status: 'spreadsheet.columns.status',
  priority: 'spreadsheet.columns.priority',
  issueType: 'spreadsheet.columns.issueType',
  assignee: 'spreadsheet.columns.assignee',
  due: 'spreadsheet.columns.due',
  milestone: 'spreadsheet.columns.milestone',
  cycle: 'spreadsheet.columns.cycle',
  points: 'spreadsheet.columns.points',
  labels: 'spreadsheet.columns.labels',
};

export function buildSpreadsheetColumns(
  customFields: readonly ProjectCustomField[] = [],
): SpreadsheetColumnDef[] {
  const builtins: SpreadsheetColumnDef[] = SPREADSHEET_BUILTIN_COLUMNS.map((id) => ({
    id,
    kind: 'builtin',
    builtinId: id,
    defaultVisible: DEFAULT_VISIBLE_BUILTINS.has(id),
    locked: id === 'title',
    sortable: true,
    numeric: id === 'points',
  }));

  const activeCustom: SpreadsheetColumnDef[] = customFields
    .filter((field) => field.archivedAt === null)
    .map((field) => ({
      id: customFieldColumnId(field.id),
      kind: 'custom',
      customField: field,
      defaultVisible: true,
      sortable: true,
      numeric: field.fieldType === 'number' || field.fieldType === 'money',
    }));

  return [...builtins, ...activeCustom];
}

// Per-project column visibility overrides persisted in localStorage.
export const SPREADSHEET_COLS_STORAGE_KEY_PREFIX = 'ludy:projects:spreadsheet-cols:';
const SPREADSHEET_COLS_EVENT = 'ludy:projects-spreadsheet-cols';

export type SpreadsheetColumnVisibilityMap = Readonly<Record<string, boolean>>;

const EMPTY_VISIBILITY: SpreadsheetColumnVisibilityMap = Object.freeze({});
const visibilityCache = new Map<
  string,
  { raw: string | null; value: SpreadsheetColumnVisibilityMap; writeFailed?: boolean }
>();

function emitVisibilityEvent(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(SPREADSHEET_COLS_EVENT));
}

function visibilityStorageKey(projectId: string): string {
  return `${SPREADSHEET_COLS_STORAGE_KEY_PREFIX}${projectId}`;
}

export function parseSpreadsheetColumnVisibility(raw: string | null): SpreadsheetColumnVisibilityMap {
  if (!raw) return EMPTY_VISIBILITY;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_VISIBILITY;
    const result: Record<string, boolean> = {};
    let count = 0;
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof val === 'boolean' && key.length > 0 && key !== 'title') {
        result[key] = val;
        count += 1;
      }
    }
    return count > 0 ? result : EMPTY_VISIBILITY;
  } catch {
    return EMPTY_VISIBILITY;
  }
}

export function getSpreadsheetColumnVisibility(projectId: string): SpreadsheetColumnVisibilityMap {
  if (typeof window === 'undefined' || !projectId) return EMPTY_VISIBILITY;
  const cached = visibilityCache.get(projectId);
  if (cached?.writeFailed) return cached.value;
  const key = visibilityStorageKey(projectId);
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return cached?.value ?? EMPTY_VISIBILITY;
  }
  if (cached && cached.raw === raw) return cached.value;
  const parsed = parseSpreadsheetColumnVisibility(raw);
  visibilityCache.set(projectId, { raw, value: parsed });
  return parsed;
}

export function setSpreadsheetColumnVisibility(
  projectId: string,
  next: SpreadsheetColumnVisibilityMap,
): void {
  if (typeof window === 'undefined' || !projectId) return;
  const cleaned: Record<string, boolean> = {};
  for (const [colId, visible] of Object.entries(next)) {
    if (colId !== 'title' && typeof visible === 'boolean') {
      cleaned[colId] = visible;
    }
  }
  const storageKey = visibilityStorageKey(projectId);
  const keys = Object.keys(cleaned);
  if (keys.length === 0) {
    let writeFailed = false;
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      writeFailed = true;
    }
    visibilityCache.set(projectId, { raw: null, value: EMPTY_VISIBILITY, writeFailed });
  } else {
    const serialized = JSON.stringify(cleaned);
    let writeFailed = false;
    try {
      window.localStorage.setItem(storageKey, serialized);
    } catch {
      writeFailed = true;
    }
    visibilityCache.set(projectId, { raw: serialized, value: cleaned, writeFailed });
  }
  emitVisibilityEvent();
}

export function resetSpreadsheetColumnVisibility(projectId: string): void {
  if (typeof window === 'undefined' || !projectId) return;
  const storageKey = visibilityStorageKey(projectId);
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage removal errors.
  }
  visibilityCache.set(projectId, { raw: null, value: EMPTY_VISIBILITY, writeFailed: false });
  emitVisibilityEvent();
}

export function isSpreadsheetColumnVisible(
  column: SpreadsheetColumnDef,
  overrides: SpreadsheetColumnVisibilityMap,
): boolean {
  if (column.locked) return true;
  const override = overrides[column.id];
  return typeof override === 'boolean' ? override : column.defaultVisible;
}

export function resolveVisibleSpreadsheetColumns(
  columns: readonly SpreadsheetColumnDef[],
  overrides: SpreadsheetColumnVisibilityMap,
): SpreadsheetColumnDef[] {
  return columns.filter((col) => isSpreadsheetColumnVisible(col, overrides));
}

export function hasCustomSpreadsheetColumnVisibility(
  columns: readonly SpreadsheetColumnDef[],
  overrides: SpreadsheetColumnVisibilityMap,
): boolean {
  return columns.some((col) => {
    if (col.locked) return false;
    return isSpreadsheetColumnVisible(col, overrides) !== col.defaultVisible;
  });
}

export interface SpreadsheetColumnPrefsActions {
  setVisible: (columnId: SpreadsheetColumnId, visible: boolean) => void;
  toggle: (column: SpreadsheetColumnDef) => void;
  reset: () => void;
}

export function useSpreadsheetColumnPrefs(
  projectId: string | undefined,
): readonly [SpreadsheetColumnVisibilityMap, SpreadsheetColumnPrefsActions] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || !projectId) {
        return () => {};
      }
      const key = visibilityStorageKey(projectId);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) {
          onStoreChange();
        }
      };
      window.addEventListener(SPREADSHEET_COLS_EVENT, onStoreChange);
      window.addEventListener('storage', onStorage);
      return () => {
        if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
        window.removeEventListener(SPREADSHEET_COLS_EVENT, onStoreChange);
        window.removeEventListener('storage', onStorage);
      };
    },
    [projectId],
  );

  const getSnapshot = useCallback(
    () => (projectId ? getSpreadsheetColumnVisibility(projectId) : EMPTY_VISIBILITY),
    [projectId],
  );

  const visibility = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_VISIBILITY);

  const setVisible = useCallback(
    (columnId: SpreadsheetColumnId, visible: boolean) => {
      if (!projectId || columnId === 'title') return;
      const current = getSpreadsheetColumnVisibility(projectId);
      setSpreadsheetColumnVisibility(projectId, { ...current, [columnId]: visible });
    },
    [projectId],
  );

  const toggle = useCallback(
    (column: SpreadsheetColumnDef) => {
      if (!projectId || column.locked) return;
      const current = getSpreadsheetColumnVisibility(projectId);
      const currentlyVisible = isSpreadsheetColumnVisible(column, current);
      setSpreadsheetColumnVisibility(projectId, { ...current, [column.id]: !currentlyVisible });
    },
    [projectId],
  );

  const reset = useCallback(() => {
    if (!projectId) return;
    resetSpreadsheetColumnVisibility(projectId);
  }, [projectId]);

  const actions = useMemo<SpreadsheetColumnPrefsActions>(
    () => ({ setVisible, toggle, reset }),
    [setVisible, toggle, reset],
  );

  return [visibility, actions] as const;
}

// Client-side sorting (strictly using decimal.js via @ludy/l10n-vn for money & number fields).
export type SpreadsheetSortDirection = 'asc' | 'desc';

export interface SpreadsheetSortState {
  columnId: SpreadsheetColumnId;
  direction: SpreadsheetSortDirection;
}

export function toggleSpreadsheetSort(
  current: SpreadsheetSortState | null,
  columnId: SpreadsheetColumnId,
): SpreadsheetSortState | null {
  if (!current || current.columnId !== columnId) {
    return { columnId, direction: 'asc' };
  }
  if (current.direction === 'asc') {
    return { columnId, direction: 'desc' };
  }
  return null;
}

const CANONICAL_STATUS_RANK: Record<TaskStatus, number> = {
  todo: 0,
  in_progress: 1,
  waiting: 2,
  in_review: 3,
  done: 4,
  cancelled: 5,
};

const PRIORITY_RANK: Record<ProjectTaskPriority, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};

export interface SpreadsheetSortContext {
  columns?: readonly ProjectColumn[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  assigneeLabelBySeatId?: ReadonlyMap<string, string> | undefined;
  cycleNameById?: ReadonlyMap<string, string> | undefined;
}

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
}

function compareTaskKeys(a: string, b: string): number {
  const ma = /^([A-Za-z0-9_]+)-(\d+)$/.exec(a.trim());
  const mb = /^([A-Za-z0-9_]+)-(\d+)$/.exec(b.trim());
  if (ma && mb) {
    const prefixCmp = compareStrings(ma[1]!, mb[1]!);
    if (prefixCmp !== 0) return prefixCmp;
    // Compare integer key suffixes with Decimal to handle arbitrarily long keys cleanly.
    return money(ma[2]!).comparedTo(money(mb[2]!));
  }
  return compareStrings(a, b);
}

function parseValidDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return money(trimmed);
  } catch {
    return null;
  }
}

function customFieldValueForTask(
  task: ProjectTaskCard,
  fieldId: string,
): ProjectTaskCustomFieldValue | undefined {
  return task.customFields?.find((v) => v.fieldId === fieldId);
}

function compareNullable<T>(
  a: T | null,
  b: T | null,
  dir: number,
  cmp: (left: T, right: T) => number,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return cmp(a, b) * dir;
}

export function sortSpreadsheetTasks(
  tasks: readonly ProjectTaskCard[],
  sort: SpreadsheetSortState | null,
  ctx: SpreadsheetSortContext = {},
): ProjectTaskCard[] {
  if (!sort) return [...tasks];
  const dir = sort.direction === 'asc' ? 1 : -1;
  const columnRankById = new Map<string, number>();
  if (ctx.columns) {
    ctx.columns.forEach((col, idx) => columnRankById.set(col.id, idx));
  }
  const fieldId = customFieldIdFromColumnId(sort.columnId);
  const customField = fieldId ? ctx.customFields?.find((f) => f.id === fieldId) : undefined;
  const optionLabelByKey = new Map((customField?.options ?? []).map((o) => [o.key, o.label]));

  return [...tasks].sort((a, b) => {
    let diff = 0;

    if (fieldId && customField) {
      const va = customFieldValueForTask(a, fieldId);
      const vb = customFieldValueForTask(b, fieldId);

      switch (customField.fieldType) {
        case 'money':
        case 'number': {
          const da = parseValidDecimal(va?.numericValue);
          const db = parseValidDecimal(vb?.numericValue);
          diff = compareNullable(da, db, dir, (left, right) => {
            const amtCmp = left.comparedTo(right);
            if (amtCmp !== 0) return amtCmp;
            if (customField.fieldType === 'money') {
              const ca = va?.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY;
              const cb = vb?.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY;
              return compareStrings(ca, cb);
            }
            return 0;
          });
          break;
        }
        case 'date': {
          const sa = va?.dateValue?.trim() || null;
          const sb = vb?.dateValue?.trim() || null;
          diff = compareNullable(sa, sb, dir, (left, right) => left.localeCompare(right));
          break;
        }
        case 'checkbox': {
          const ba = va?.boolValue === null || va?.boolValue === undefined ? null : va.boolValue ? 1 : 0;
          const bb = vb?.boolValue === null || vb?.boolValue === undefined ? null : vb.boolValue ? 1 : 0;
          diff = compareNullable(ba, bb, dir, (left, right) => left - right);
          break;
        }
        case 'select':
        case 'multi_select': {
          const ka = va?.optionKeys ?? [];
          const kb = vb?.optionKeys ?? [];
          const sa = ka.length > 0 ? ka.map((k) => optionLabelByKey.get(k) ?? k).join(', ') : null;
          const sb = kb.length > 0 ? kb.map((k) => optionLabelByKey.get(k) ?? k).join(', ') : null;
          diff = compareNullable(sa, sb, dir, compareStrings);
          break;
        }
        case 'text':
        case 'url': {
          const sa = va?.textValue?.trim() || null;
          const sb = vb?.textValue?.trim() || null;
          diff = compareNullable(sa, sb, dir, compareStrings);
          break;
        }
      }
    } else {
      switch (sort.columnId) {
        case 'key': {
          const ka = a.taskKey?.trim() || null;
          const kb = b.taskKey?.trim() || null;
          diff = compareNullable(ka, kb, dir, compareTaskKeys);
          break;
        }
        case 'title': {
          diff = compareStrings(taskTitleText(a), taskTitleText(b)) * dir;
          break;
        }
        case 'status': {
          const rankOf = (task: ProjectTaskCard): number => {
            if (ctx.columns && ctx.columns.length > 0) {
              const colId = resolveBoardColumnId(ctx.columns, task);
              if (colId !== null) {
                const colRank = columnRankById.get(colId);
                if (colRank !== undefined) return colRank;
              }
              return ctx.columns.length + CANONICAL_STATUS_RANK[task.status];
            }
            return CANONICAL_STATUS_RANK[task.status];
          };
          diff = (rankOf(a) - rankOf(b)) * dir;
          break;
        }
        case 'priority': {
          const pa = PRIORITY_RANK[a.priority ?? 'none'];
          const pb = PRIORITY_RANK[b.priority ?? 'none'];
          diff = (pa - pb) * dir;
          break;
        }
        case 'issueType': {
          diff = compareStrings(a.issueType ?? 'task', b.issueType ?? 'task') * dir;
          break;
        }
        case 'assignee': {
          const sa = a.assigneePositionId
            ? (ctx.assigneeLabelBySeatId?.get(a.assigneePositionId) ?? a.assigneePositionId)
            : null;
          const sb = b.assigneePositionId
            ? (ctx.assigneeLabelBySeatId?.get(b.assigneePositionId) ?? b.assigneePositionId)
            : null;
          diff = compareNullable(sa, sb, dir, compareStrings);
          break;
        }
        case 'due': {
          const da = a.due ? Date.parse(a.due) : Number.NaN;
          const db = b.due ? Date.parse(b.due) : Number.NaN;
          diff = compareNullable(
            Number.isNaN(da) ? null : da,
            Number.isNaN(db) ? null : db,
            dir,
            (left, right) => left - right,
          );
          break;
        }
        case 'milestone': {
          const ma = a.milestoneName?.trim() || null;
          const mb = b.milestoneName?.trim() || null;
          diff = compareNullable(ma, mb, dir, compareStrings);
          break;
        }
        case 'cycle': {
          const ca = a.cycleId ? (ctx.cycleNameById?.get(a.cycleId) ?? a.cycleId) : null;
          const cb = b.cycleId ? (ctx.cycleNameById?.get(b.cycleId) ?? b.cycleId) : null;
          diff = compareNullable(ca, cb, dir, compareStrings);
          break;
        }
        case 'points': {
          const pa = a.storyPoints ?? null;
          const pb = b.storyPoints ?? null;
          diff = compareNullable(pa, pb, dir, (left, right) => left - right);
          break;
        }
        case 'labels': {
          const la =
            a.labels && a.labels.length > 0
              ? [...a.labels]
                  .map((l) => l.name)
                  .sort(compareStrings)
                  .join(', ')
              : null;
          const lb =
            b.labels && b.labels.length > 0
              ? [...b.labels]
                  .map((l) => l.name)
                  .sort(compareStrings)
                  .join(', ')
              : null;
          diff = compareNullable(la, lb, dir, compareStrings);
          break;
        }
        default:
          diff = 0;
      }
    }

    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

// Footer rollups using decimal.js via @ludy/l10n-vn (never JS Number arithmetic for money/decimals).
export interface SpreadsheetCurrencyRollup {
  currencyCode: string;
  count: number;
  sum: string;
  avg: string;
}

export type SpreadsheetCustomFieldRollup =
  | {
      kind: 'number';
      fieldId: string;
      count: number;
      sum: string;
      avg: string;
    }
  | {
      kind: 'money';
      fieldId: string;
      count: number;
      byCurrency: SpreadsheetCurrencyRollup[];
    };

export interface SpreadsheetRollups {
  taskCount: number;
  totalPoints: number;
  pointsTaskCount: number;
  customFields: Record<string, SpreadsheetCustomFieldRollup>;
}

export function computeSpreadsheetRollups(
  tasks: readonly ProjectTaskCard[],
  customFields: readonly ProjectCustomField[] = [],
): SpreadsheetRollups {
  let totalPoints = 0;
  let pointsTaskCount = 0;
  for (const task of tasks) {
    if (task.storyPoints !== null && task.storyPoints !== undefined) {
      totalPoints += task.storyPoints;
      pointsTaskCount += 1;
    }
  }

  const customFieldRollups: Record<string, SpreadsheetCustomFieldRollup> = {};
  const numericFields = customFields.filter(
    (f) => f.archivedAt === null && (f.fieldType === 'number' || f.fieldType === 'money'),
  );

  for (const field of numericFields) {
    if (field.fieldType === 'number') {
      let acc = new Decimal(0);
      let count = 0;
      for (const task of tasks) {
        const val = customFieldValueForTask(task, field.id);
        const dec = parseValidDecimal(val?.numericValue);
        if (dec !== null) {
          acc = acc.plus(dec);
          count += 1;
        }
      }
      if (count > 0) {
        const avg = acc.div(count);
        customFieldRollups[field.id] = {
          kind: 'number',
          fieldId: field.id,
          count,
          sum: toMoney(acc),
          avg: toMoney(avg),
        };
      }
      continue;
    }

    // Money field: aggregate strictly per currency using Decimal.
    const perCurrency = new Map<string, { sum: DecimalValue; count: number }>();
    let totalCount = 0;
    for (const task of tasks) {
      const val = customFieldValueForTask(task, field.id);
      const dec = parseValidDecimal(val?.numericValue);
      if (dec === null) continue;
      const currency = (val?.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY).toUpperCase();
      const bucket = perCurrency.get(currency);
      if (bucket) {
        bucket.sum = bucket.sum.plus(dec);
        bucket.count += 1;
      } else {
        perCurrency.set(currency, { sum: dec, count: 1 });
      }
      totalCount += 1;
    }
    if (totalCount > 0) {
      const byCurrency: SpreadsheetCurrencyRollup[] = [...perCurrency.entries()]
        .sort(([left], [right]) => {
          if (left === PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY && right !== left) return -1;
          if (right === PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY && left !== right) return 1;
          return left.localeCompare(right);
        })
        .map(([currencyCode, agg]) => ({
          currencyCode,
          count: agg.count,
          sum: toMoney(agg.sum),
          avg: toMoney(agg.sum.div(agg.count)),
        }));
      customFieldRollups[field.id] = {
        kind: 'money',
        fieldId: field.id,
        count: totalCount,
        byCurrency,
      };
    }
  }

  return {
    taskCount: tasks.length,
    totalPoints,
    pointsTaskCount,
    customFields: customFieldRollups,
  };
}

// Grouping helper reusing project-board-grouping.ts + applying active spreadsheet sort within groups.
export interface BuildSpreadsheetGroupsOptions {
  groupBy: ProjectGroupBy;
  showCompleted: boolean;
  includeCancelled: boolean;
  showSubIssues: boolean;
  showEmptyCols: boolean;
  groupingContext: Omit<TaskGroupingContext, 'includeCancelled' | 'showEmptyCols' | 'showCompleted'>;
  sort: SpreadsheetSortState | null;
  sortContext?: SpreadsheetSortContext | undefined;
}

export function buildSpreadsheetGroups(
  tasks: readonly ProjectTaskCard[],
  opts: BuildSpreadsheetGroupsOptions,
): { visibleTasks: ProjectTaskCard[]; groups: TaskGroupBucket[] } {
  const visibleTasks = filterVisibleProjectTasks(tasks, {
    showCompleted: opts.showCompleted,
    includeCancelled: opts.includeCancelled,
    showSubIssues: opts.showSubIssues,
  });

  const sortedAll = sortSpreadsheetTasks(visibleTasks, opts.sort, opts.sortContext);

  const groups = groupTasksByField(sortedAll, opts.groupBy, {
    ...opts.groupingContext,
    includeCancelled: opts.includeCancelled,
    showEmptyCols: opts.showEmptyCols,
    showCompleted: opts.showCompleted,
  });

  return { visibleTasks: sortedAll, groups };
}

// Non-trapping keyboard grid navigation helpers.
export interface SpreadsheetGridCoord {
  row: number;
  col: number;
}

export interface SpreadsheetGridBounds {
  rows: number;
  cols: number;
}

export function resolveSpreadsheetGridMove(
  current: SpreadsheetGridCoord,
  key: string,
  bounds: SpreadsheetGridBounds,
): SpreadsheetGridCoord | null {
  if (bounds.rows <= 0 || bounds.cols <= 0) return null;
  switch (key) {
    case 'ArrowUp':
      return { row: Math.max(0, current.row - 1), col: Math.min(current.col, bounds.cols - 1) };
    case 'ArrowDown':
      return { row: Math.min(bounds.rows - 1, current.row + 1), col: Math.min(current.col, bounds.cols - 1) };
    case 'ArrowLeft':
      return { row: Math.min(current.row, bounds.rows - 1), col: Math.max(0, current.col - 1) };
    case 'ArrowRight':
      return { row: Math.min(current.row, bounds.rows - 1), col: Math.min(bounds.cols - 1, current.col + 1) };
    default:
      return null;
  }
}

const NAV_BLOCKED_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const NAV_BLOCKED_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"], [data-slot="dialog-content"]';

export interface SpreadsheetKeyTargetLike {
  tagName?: string | undefined;
  isContentEditable?: boolean | undefined;
  getAttribute?: ((name: string) => string | null) | undefined;
  closest?: ((selector: string) => unknown) | undefined;
}

export function isSpreadsheetCellNavBlocked(target: EventTarget | SpreadsheetKeyTargetLike | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as SpreadsheetKeyTargetLike;
  const tag = el.tagName?.toUpperCase();
  if (tag && NAV_BLOCKED_TAGS.has(tag)) return true;
  if (el.isContentEditable === true) return true;
  const ce = el.getAttribute?.('contenteditable');
  if (ce !== undefined && ce !== null && ce.toLowerCase() !== 'false') return true;
  if (el.closest?.('[contenteditable=""], [contenteditable="true"]')) return true;
  if (el.closest?.(NAV_BLOCKED_OVERLAY_SELECTOR)) return true;
  return false;
}
