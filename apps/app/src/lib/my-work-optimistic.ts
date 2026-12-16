// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic React Query cache helpers for My Work & Quick Add (#9215, Refs #9213).
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { getCacheEpoch } from './cache-epoch.ts';
import {
  shiftTodoSchedule,
  todoDueInstant,
  todoStanding,
  type MyWork,
  type Todo,
  type TodoCreateInput,
  type TodoListView,
  type TodoPriority,
  type TodoSummary,
} from '@ludy/kernel-contract';

export interface TodoCacheSnapshotEntry {
  queryKey: QueryKey;
  data: unknown;
}

export interface TodoCacheSnapshot {
  epoch: number;
  entries: readonly TodoCacheSnapshotEntry[];
}

export interface TodoCacheKeys {
  myWorkKey: QueryKey;
  listKey: QueryKey;
  getKey?: ((todoId: string) => QueryKey) | undefined;
}

const pendingTodoMutations = new WeakMap<object, { epoch: number; pending: number }>();
const optimisticDirtyTodoIds = new WeakMap<object, { epoch: number; counts: Map<string, number> }>();

export function beginOptimisticTodoMutation(queryClient: QueryClient, dirtyTodoIds: readonly string[] = []): number {
  const epoch = getCacheEpoch(queryClient);
  const state = pendingTodoMutations.get(queryClient);
  const nextCount = state && state.epoch === epoch ? state.pending + 1 : 1;
  pendingTodoMutations.set(queryClient, { epoch, pending: nextCount });
  if (dirtyTodoIds.length > 0) {
    let dirty = optimisticDirtyTodoIds.get(queryClient);
    if (!dirty || dirty.epoch !== epoch) {
      dirty = { epoch, counts: new Map() };
      optimisticDirtyTodoIds.set(queryClient, dirty);
    }
    for (const id of dirtyTodoIds) {
      dirty.counts.set(id, (dirty.counts.get(id) ?? 0) + 1);
    }
  }
  return epoch;
}

export function endOptimisticTodoMutation(
  queryClient: QueryClient,
  onAllSettled: () => void,
  expectedEpoch?: number,
  dirtyTodoIds: readonly string[] = [],
): void {
  const epoch = getCacheEpoch(queryClient);
  if (expectedEpoch !== undefined && expectedEpoch !== epoch) return;
  const dirty = optimisticDirtyTodoIds.get(queryClient);
  if (dirty && dirty.epoch === epoch) {
    for (const id of dirtyTodoIds) {
      const next = (dirty.counts.get(id) ?? 0) - 1;
      if (next <= 0) dirty.counts.delete(id);
      else dirty.counts.set(id, next);
    }
  }
  const state = pendingTodoMutations.get(queryClient);
  if (!state || state.epoch !== epoch) return;
  const next = Math.max(0, state.pending - 1);
  pendingTodoMutations.set(queryClient, { epoch, pending: next });
  if (next === 0) onAllSettled();
}

export function extractTodoQueryInput(queryKey: QueryKey): Record<string, unknown> | null {
  for (let i = queryKey.length - 1; i >= 0; i -= 1) {
    const part = queryKey[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const obj = part as Record<string, unknown>;
    if (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)) {
      return obj.input as Record<string, unknown>;
    }
    return obj;
  }
  return null;
}

function queryViewOfListKey(queryKey: QueryKey): TodoListView | null {
  const input = extractTodoQueryInput(queryKey);
  const view = input?.view;
  if (view === 'open' || view === 'done' || view === 'trash') return view;
  return null;
}

export function matchesTodoFilterInput(todo: TodoSummary, input: Record<string, unknown> | null): boolean {
  if (!input) return true;
  if (input.listId === 'inbox') {
    if (todo.listId !== null) return false;
  } else if (typeof input.listId === 'string' && input.listId) {
    if (todo.listId !== input.listId) return false;
  }
  if (typeof input.tag === 'string' && input.tag) {
    if (!todo.tags.includes(input.tag)) return false;
  }
  if (typeof input.priority === 'number') {
    if (todo.priority !== input.priority) return false;
  }
  return true;
}

function isQueryWritable(queryClient: QueryClient, queryKey: QueryKey): boolean {
  if (typeof queryClient.getQueryState !== 'function') return true;
  return queryClient.getQueryState(queryKey)?.status !== 'error';
}

export async function snapshotAndCancelTodoCaches(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  detailTodoIds: readonly string[] = [],
): Promise<TodoCacheSnapshot> {
  if (typeof queryClient.cancelQueries === 'function') {
    const cancels: Array<Promise<void>> = [
      queryClient.cancelQueries({ queryKey: keys.myWorkKey }),
      queryClient.cancelQueries({ queryKey: keys.listKey }),
    ];
    if (keys.getKey) {
      for (const todoId of detailTodoIds) {
        cancels.push(queryClient.cancelQueries({ queryKey: keys.getKey(todoId) }));
      }
    }
    await Promise.all(cancels);
  }

  const epoch = getCacheEpoch(queryClient);
  const entries: TodoCacheSnapshotEntry[] = [];
  if (typeof queryClient.getQueriesData === 'function') {
    for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: keys.myWorkKey })) {
      if (data !== undefined && isQueryWritable(queryClient, queryKey)) {
        entries.push({ queryKey, data });
      }
    }
    for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: keys.listKey })) {
      if (data !== undefined && isQueryWritable(queryClient, queryKey)) {
        entries.push({ queryKey, data });
      }
    }
  }
  if (keys.getKey && typeof queryClient.getQueryData === 'function') {
    for (const todoId of detailTodoIds) {
      const detailKey = keys.getKey(todoId);
      const data = queryClient.getQueryData(detailKey);
      if (data !== undefined && isQueryWritable(queryClient, detailKey)) {
        entries.push({ queryKey: detailKey, data });
      }
    }
  }
  return { epoch, entries };
}

export function rollbackTodoCaches(
  queryClient: QueryClient,
  snapshot: TodoCacheSnapshot | undefined,
): void {
  if (!snapshot || typeof queryClient.setQueryData !== 'function') return;
  if (getCacheEpoch(queryClient) !== snapshot.epoch) return;
  for (const snap of snapshot.entries) {
    queryClient.setQueryData(snap.queryKey, snap.data);
  }
}

export function findTodoInCaches(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
): TodoSummary | null {
  if (typeof queryClient.getQueriesData === 'function') {
    for (const [, data] of queryClient.getQueriesData<MyWork>({ queryKey: keys.myWorkKey })) {
      const found = data?.todos.find((item) => item.id === todoId);
      if (found) return found;
    }
    for (const [, data] of queryClient.getQueriesData<readonly TodoSummary[]>({ queryKey: keys.listKey })) {
      const found = Array.isArray(data) ? data.find((item) => item.id === todoId) : undefined;
      if (found) return found;
    }
  }
  if (keys.getKey && typeof queryClient.getQueryData === 'function') {
    const detail = queryClient.getQueryData<Todo>(keys.getKey(todoId));
    if (detail) return detail;
  }
  return null;
}

function updateAllMyWorkCaches(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  updater: (data: MyWork, queryKey: QueryKey) => MyWork,
): void {
  if (typeof queryClient.getQueriesData !== 'function' || typeof queryClient.setQueryData !== 'function') return;
  for (const [queryKey, data] of queryClient.getQueriesData<MyWork>({ queryKey: keys.myWorkKey })) {
    if (!data || !isQueryWritable(queryClient, queryKey)) continue;
    queryClient.setQueryData<MyWork>(queryKey, updater(data, queryKey));
  }
}

function updateAllTodoListCaches(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  updater: (items: readonly TodoSummary[], view: TodoListView | null, queryKey: QueryKey) => TodoSummary[],
): void {
  if (typeof queryClient.getQueriesData !== 'function' || typeof queryClient.setQueryData !== 'function') return;
  for (const [queryKey, data] of queryClient.getQueriesData<readonly TodoSummary[]>({ queryKey: keys.listKey })) {
    if (!Array.isArray(data) || !isQueryWritable(queryClient, queryKey)) continue;
    queryClient.setQueryData<TodoSummary[]>(queryKey, updater(data, queryViewOfListKey(queryKey), queryKey));
  }
}

function updateTodoDetailCache(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  updater: (detail: Todo) => Todo,
): void {
  if (!keys.getKey || typeof queryClient.getQueryData !== 'function' || typeof queryClient.setQueryData !== 'function') {
    return;
  }
  const key = keys.getKey(todoId);
  const prev = queryClient.getQueryData<Todo>(key);
  if (prev && isQueryWritable(queryClient, key)) {
    queryClient.setQueryData<Todo>(key, updater(prev));
  }
}

export const OPTIMISTIC_TODO_PREFIX = 'optimistic-todo-';

export function isOptimisticTodoId(id: string): boolean {
  return id.startsWith(OPTIMISTIC_TODO_PREFIX);
}

export function makeOptimisticTodoId(): string {
  const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${OPTIMISTIC_TODO_PREFIX}${suffix}`;
}

export function buildOptimisticTodoFromCreate(
  payload: TodoCreateInput,
  optimisticId: string,
  fallbackTimeZone: string,
  now = new Date(),
): TodoSummary {
  const timeZone = payload.timeZone ?? fallbackTimeZone;
  const dueOn = payload.dueOn ?? null;
  const dueTime = dueOn && payload.dueTime ? payload.dueTime : null;
  const dueAtDate = dueOn && dueTime ? todoDueInstant(dueOn, dueTime, timeZone) : null;
  const standing = todoStanding({ dueOn, dueAt: dueAtDate, timeZone }, now);
  const nowIso = now.toISOString();
  const recurrence = payload.recurrence
    ? {
        freq: payload.recurrence.freq,
        interval: payload.recurrence.interval ?? 1,
        ...(payload.recurrence.byWeekday !== undefined ? { byWeekday: payload.recurrence.byWeekday } : {}),
        ...(payload.recurrence.byMonthDay !== undefined ? { byMonthDay: payload.recurrence.byMonthDay } : {}),
      }
    : null;

  return {
    id: optimisticId,
    title: payload.title,
    status: 'open',
    priority: payload.priority ?? 4,
    tags: payload.tags ? [...payload.tags] : [],
    listId: payload.listId ?? null,
    sectionId: payload.sectionId ?? null,
    dueOn,
    dueAt: dueAtDate?.toISOString() ?? null,
    dueTime,
    deadlineDate: payload.deadlineDate ?? null,
    durationMinutes: null,
    calendarEventId: null,
    timeZone,
    remindAt: null,
    group: standing.group,
    overdue: standing.overdue,
    steps: { done: 0, total: payload.checklist?.length ?? 0 },
    sourceNoteId: payload.sourceNoteId ?? null,
    sourceNote: null,
    taskId: null,
    recurrence,
    seriesId: null,
    tainted: false,
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    doneAt: null,
    deletedAt: null,
  };
}

export function applyOptimisticTodoCreate(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  tempTodo: TodoSummary,
): void {
  updateAllMyWorkCaches(queryClient, keys, (data, queryKey) => {
    if (!matchesTodoFilterInput(tempTodo, extractTodoQueryInput(queryKey))) return data;
    if (data.todos.some((item) => item.id === tempTodo.id)) return data;
    return { ...data, todos: [tempTodo, ...data.todos] };
  });
  updateAllTodoListCaches(queryClient, keys, (items, view, queryKey) => {
    if (view !== 'open') return [...items];
    if (!matchesTodoFilterInput(tempTodo, extractTodoQueryInput(queryKey))) return [...items];
    if (items.some((item) => item.id === tempTodo.id)) return [...items];
    return [tempTodo, ...items];
  });
}

export function reconcileOptimisticTodoId(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  tempId: string,
  realTodoId: string,
  revision: number,
  expectedEpoch?: number,
): void {
  if (expectedEpoch !== undefined && getCacheEpoch(queryClient) !== expectedEpoch) return;
  const replace = (item: TodoSummary): TodoSummary =>
    item.id === tempId ? { ...item, id: realTodoId, revision } : item;
  updateAllMyWorkCaches(queryClient, keys, (data) =>
    data.todos.some((item) => item.id === tempId)
      ? { ...data, todos: data.todos.map(replace) }
      : data,
  );
  updateAllTodoListCaches(queryClient, keys, (items) =>
    items.some((item) => item.id === tempId) ? items.map(replace) : [...items],
  );
}

export function applyOptimisticTodoComplete(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
): void {
  const existing = findTodoInCaches(queryClient, keys, todoId);
  const nowIso = now.toISOString();

  updateAllMyWorkCaches(queryClient, keys, (data) => ({
    ...data,
    todos: data.todos.filter((item) => item.id !== todoId),
  }));

  updateAllTodoListCaches(queryClient, keys, (items, view, queryKey) => {
    if (view === 'open') {
      return items.filter((item) => item.id !== todoId);
    }
    if (view === 'done' && existing) {
      const doneTodo: TodoSummary = {
        ...existing,
        status: 'done',
        group: null,
        overdue: false,
        doneAt: nowIso,
        updatedAt: nowIso,
      };
      if (!matchesTodoFilterInput(doneTodo, extractTodoQueryInput(queryKey))) {
        return items.filter((item) => item.id !== todoId);
      }
      return [doneTodo, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });

  updateTodoDetailCache(queryClient, keys, todoId, (detail) => ({
    ...detail,
    status: 'done',
    group: null,
    overdue: false,
    doneAt: nowIso,
    updatedAt: nowIso,
  }));
}

export function applyOptimisticTodoReopen(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
  fallbackTodo?: TodoSummary | null,
): void {
  const existing = findTodoInCaches(queryClient, keys, todoId) ?? fallbackTodo ?? null;
  const nowIso = now.toISOString();
  const standing = existing
    ? todoStanding(
        {
          dueOn: existing.dueOn,
          dueAt: existing.dueAt ? new Date(existing.dueAt) : null,
          timeZone: existing.timeZone,
        },
        now,
      )
    : null;
  const reopened: TodoSummary | null = existing && standing
    ? {
        ...existing,
        status: 'open',
        doneAt: null,
        group: standing.group,
        overdue: standing.overdue,
        updatedAt: nowIso,
      }
    : null;

  updateAllMyWorkCaches(queryClient, keys, (data, queryKey) => {
    if (!reopened || !matchesTodoFilterInput(reopened, extractTodoQueryInput(queryKey))) {
      return data;
    }
    if (data.todos.some((item) => item.id === todoId)) {
      return { ...data, todos: data.todos.map((item) => (item.id === todoId ? reopened : item)) };
    }
    return { ...data, todos: [reopened, ...data.todos] };
  });

  updateAllTodoListCaches(queryClient, keys, (items, view, queryKey) => {
    if (view === 'done') {
      return items.filter((item) => item.id !== todoId);
    }
    if (view === 'open' && reopened && matchesTodoFilterInput(reopened, extractTodoQueryInput(queryKey))) {
      return [reopened, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });

  if (standing) {
    updateTodoDetailCache(queryClient, keys, todoId, (detail) => ({
      ...detail,
      status: 'open',
      doneAt: null,
      group: standing.group,
      overdue: standing.overdue,
      updatedAt: nowIso,
    }));
  }
}

export function applyOptimisticTodoRestore(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
): void {
  const existing = findTodoInCaches(queryClient, keys, todoId);
  const nowIso = now.toISOString();
  const isDone = existing?.status === 'done';
  const standing = existing && !isDone
    ? todoStanding(
        {
          dueOn: existing.dueOn,
          dueAt: existing.dueAt ? new Date(existing.dueAt) : null,
          timeZone: existing.timeZone,
        },
        now,
      )
    : null;
  const restored: TodoSummary | null = existing
    ? {
        ...existing,
        deletedAt: null,
        group: isDone ? null : (standing?.group ?? existing.group),
        overdue: isDone ? false : (standing?.overdue ?? existing.overdue),
        updatedAt: nowIso,
      }
    : null;

  updateAllMyWorkCaches(queryClient, keys, (data, queryKey) => {
    if (!restored || isDone || !matchesTodoFilterInput(restored, extractTodoQueryInput(queryKey))) {
      return data;
    }
    if (data.todos.some((item) => item.id === todoId)) return data;
    return { ...data, todos: [restored, ...data.todos] };
  });

  updateAllTodoListCaches(queryClient, keys, (items, view, queryKey) => {
    if (view === 'trash') {
      return items.filter((item) => item.id !== todoId);
    }
    if (
      restored &&
      ((isDone && view === 'done') || (!isDone && view === 'open')) &&
      matchesTodoFilterInput(restored, extractTodoQueryInput(queryKey))
    ) {
      return [restored, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });

  updateTodoDetailCache(queryClient, keys, todoId, (detail) => ({
    ...detail,
    deletedAt: null,
    group: isDone ? null : (standing?.group ?? detail.group),
    overdue: isDone ? false : (standing?.overdue ?? detail.overdue),
    updatedAt: nowIso,
  }));
}

function reorderTodoArray(
  items: readonly TodoSummary[],
  todoId: string,
  place: 'before' | 'after',
  anchorId: string,
): TodoSummary[] {
  const moved = items.find((item) => item.id === todoId);
  if (!moved || !items.some((item) => item.id === anchorId) || todoId === anchorId) {
    return [...items];
  }
  const withoutMoved = items.filter((item) => item.id !== todoId);
  const anchorIdx = withoutMoved.findIndex((item) => item.id === anchorId);
  if (anchorIdx < 0) return [...items];
  const insertAt = place === 'before' ? anchorIdx : anchorIdx + 1;
  return [...withoutMoved.slice(0, insertAt), moved, ...withoutMoved.slice(insertAt)];
}

export function applyOptimisticTodoReorder(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  input: { todoId: string; place: 'before' | 'after'; anchorId: string },
): void {
  updateAllMyWorkCaches(queryClient, keys, (data) => ({
    ...data,
    todos: reorderTodoArray(data.todos, input.todoId, input.place, input.anchorId),
  }));
  updateAllTodoListCaches(queryClient, keys, (items, view) =>
    view === 'open' ? reorderTodoArray(items, input.todoId, input.place, input.anchorId) : [...items],
  );
}

function rescheduleTodoSummary(item: TodoSummary, nextDueOn: string, now: Date): TodoSummary {
  const shifted = shiftTodoSchedule(
    {
      dueOn: item.dueOn,
      dueAt: item.dueAt ? new Date(item.dueAt) : null,
      dueTime: item.dueTime,
      timeZone: item.timeZone,
      remindAt: item.remindAt ? new Date(item.remindAt) : null,
    },
    nextDueOn,
  );
  const standing = item.status === 'open'
    ? todoStanding({ dueOn: shifted.dueOn, dueAt: shifted.dueAt, timeZone: item.timeZone }, now)
    : null;
  return {
    ...item,
    dueOn: shifted.dueOn,
    dueAt: shifted.dueAt?.toISOString() ?? null,
    dueTime: shifted.dueTime,
    remindAt: shifted.remindAt?.toISOString() ?? null,
    group: standing?.group ?? item.group,
    overdue: standing?.overdue ?? false,
    updatedAt: now.toISOString(),
  };
}

export function applyOptimisticTodoReschedule(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoIds: readonly string[],
  dueOn: string,
  now = new Date(),
): void {
  const targetIds = new Set(todoIds);
  const mapList = (items: readonly TodoSummary[]): TodoSummary[] =>
    items.map((item) => (targetIds.has(item.id) ? rescheduleTodoSummary(item, dueOn, now) : item));

  updateAllMyWorkCaches(queryClient, keys, (data) => ({
    ...data,
    todos: mapList(data.todos),
  }));
  updateAllTodoListCaches(queryClient, keys, (items) => mapList(items));
  for (const todoId of targetIds) {
    updateTodoDetailCache(queryClient, keys, todoId, (detail) => ({
      ...detail,
      ...rescheduleTodoSummary(detail, dueOn, now),
    }));
  }
}

export function applyOptimisticTodoTimeblock(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  input: { todoId: string; dueOn: string; dueTime: string; durationMinutes: number; viewerTz: string },
  now = new Date(),
): void {
  const dueAtDate = todoDueInstant(input.dueOn, input.dueTime, input.viewerTz);
  const standing = todoStanding({ dueOn: input.dueOn, dueAt: dueAtDate, timeZone: input.viewerTz }, now);
  const nowIso = now.toISOString();
  const patch = <T extends TodoSummary>(item: T): T => ({
    ...item,
    dueOn: input.dueOn,
    dueTime: input.dueTime,
    dueAt: dueAtDate.toISOString(),
    durationMinutes: input.durationMinutes,
    timeZone: input.viewerTz,
    calendarEventId: item.calendarEventId ?? `optimistic-cal-${input.todoId}`,
    group: item.status === 'open' ? standing.group : item.group,
    overdue: item.status === 'open' ? standing.overdue : false,
    updatedAt: nowIso,
  });

  updateAllMyWorkCaches(queryClient, keys, (data) => ({
    ...data,
    todos: data.todos.map((item) => (item.id === input.todoId ? patch(item) : item)),
  }));
  updateAllTodoListCaches(queryClient, keys, (items) =>
    items.map((item) => (item.id === input.todoId ? patch(item) : item)),
  );
  updateTodoDetailCache(queryClient, keys, input.todoId, patch);
}

export function applyOptimisticTodoUntimeblock(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
): void {
  const nowIso = now.toISOString();
  const patch = <T extends TodoSummary>(item: T): T => {
    const standing = item.status === 'open'
      ? todoStanding({ dueOn: item.dueOn, dueAt: null, timeZone: item.timeZone }, now)
      : null;
    return {
      ...item,
      dueTime: null,
      dueAt: null,
      durationMinutes: null,
      calendarEventId: null,
      group: standing?.group ?? item.group,
      overdue: standing?.overdue ?? false,
      updatedAt: nowIso,
    };
  };

  updateAllMyWorkCaches(queryClient, keys, (data) => ({
    ...data,
    todos: data.todos.map((item) => (item.id === todoId ? patch(item) : item)),
  }));
  updateAllTodoListCaches(queryClient, keys, (items) =>
    items.map((item) => (item.id === todoId ? patch(item) : item)),
  );
  updateTodoDetailCache(queryClient, keys, todoId, patch);
}

export function applyOptimisticTodoQuickUpdate(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  input: {
    todoId: string;
    priority?: TodoPriority | undefined;
    dueOn?: string | null | undefined;
    deadlineDate?: string | null | undefined;
    listId?: string | null | undefined;
    viewerTz: string;
  },
  now = new Date(),
): void {
  const nowIso = now.toISOString();
  const patch = <T extends TodoSummary>(item: T): T => {
    const nextDueOn = input.dueOn !== undefined ? input.dueOn : item.dueOn;
    const nextTimeZone = input.dueOn !== undefined && nextDueOn !== item.dueOn ? input.viewerTz : item.timeZone;
    const nextDueTime = nextDueOn ? item.dueTime : null;
    const nextDueAtDate = nextDueOn && nextDueTime ? todoDueInstant(nextDueOn, nextDueTime, nextTimeZone) : null;
    const nextListId = input.listId !== undefined ? input.listId : item.listId;
    const standing = item.status === 'open'
      ? todoStanding({ dueOn: nextDueOn, dueAt: nextDueAtDate, timeZone: nextTimeZone }, now)
      : null;
    return {
      ...item,
      priority: input.priority !== undefined ? input.priority : item.priority,
      listId: nextListId,
      sectionId: nextListId !== item.listId ? null : item.sectionId,
      dueOn: nextDueOn,
      dueTime: nextDueTime,
      dueAt: nextDueAtDate?.toISOString() ?? null,
      deadlineDate: input.deadlineDate !== undefined ? input.deadlineDate : item.deadlineDate,
      timeZone: nextTimeZone,
      group: standing?.group ?? item.group,
      overdue: standing?.overdue ?? false,
      updatedAt: nowIso,
    };
  };

  updateAllMyWorkCaches(queryClient, keys, (data, queryKey) => {
    const filterInput = extractTodoQueryInput(queryKey);
    return {
      ...data,
      todos: data.todos.flatMap((item) => {
        if (item.id !== input.todoId) return [item];
        const next = patch(item);
        return matchesTodoFilterInput(next, filterInput) ? [next] : [];
      }),
    };
  });
  updateAllTodoListCaches(queryClient, keys, (items, _view, queryKey) => {
    const filterInput = extractTodoQueryInput(queryKey);
    return items.flatMap((item) => {
      if (item.id !== input.todoId) return [item];
      const next = patch(item);
      return matchesTodoFilterInput(next, filterInput) ? [next] : [];
    });
  });
  updateTodoDetailCache(queryClient, keys, input.todoId, patch);
}

/**
 * Returns cached `todos.get` full fields when present and not older than the list summary revision,
 * allowing `quickUpdate` to skip the extra `todos.get` round-trip safely.
 */
export function readFreshCachedTodoForQuickUpdate(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
): Todo | null {
  if (!keys.getKey || typeof queryClient.getQueryData !== 'function') return null;
  const epoch = getCacheEpoch(queryClient);
  const dirty = optimisticDirtyTodoIds.get(queryClient);
  if (dirty && dirty.epoch === epoch && (dirty.counts.get(todoId) ?? 0) > 0) {
    return null;
  }
  const detailKey = keys.getKey(todoId);
  if (typeof queryClient.getQueryState === 'function' && queryClient.getQueryState(detailKey)?.isInvalidated) {
    return null;
  }
  const cachedDetail = queryClient.getQueryData<Todo>(detailKey);
  if (!cachedDetail) return null;
  if (typeof queryClient.getQueriesData === 'function') {
    for (const [, data] of queryClient.getQueriesData<MyWork>({ queryKey: keys.myWorkKey })) {
      const summary = data?.todos.find((item) => item.id === todoId);
      if (summary && summary.revision > cachedDetail.revision) return null;
    }
    for (const [, data] of queryClient.getQueriesData<readonly TodoSummary[]>({ queryKey: keys.listKey })) {
      const summary = Array.isArray(data) ? data.find((item) => item.id === todoId) : undefined;
      if (summary && summary.revision > cachedDetail.revision) return null;
    }
  }
  return {
    ...cachedDetail,
    tags: [...cachedDetail.tags],
    checklist: cachedDetail.checklist.map((step) => ({ ...step })),
    links: [...cachedDetail.links],
  };
}
