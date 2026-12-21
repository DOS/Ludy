// SPDX-License-Identifier: AGPL-3.0-only
// Optimistic React Query cache helpers for My Work & Quick Add (#9215, Refs #9213).
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  createOptimisticTxStore,
  extractOrpcQueryInput,
  getCacheEpoch,
  isQueryWritable,
  type OptimisticTxHandle,
} from './cache-epoch.ts';
import {
  shiftTodoSchedule,
  todoDueInstant,
  todoStanding,
  type MyCalendar,
  type MyWork,
  type Todo,
  type TodoCreateInput,
  type TodoListView,
  type TodoPriority,
  type TodoSummary,
} from '@ludy/kernel-contract';

export type TodoTxHandle = OptimisticTxHandle;

interface TodoCacheKeys {
  myWorkKey: QueryKey;
  listKey: QueryKey;
  calendarGetKey?: QueryKey | undefined;
  getKey?: ((todoId: string) => QueryKey) | undefined;
}

const todoTxStore = createOptimisticTxStore();

export function isTodoOptimisticDirty(queryClient: QueryClient, todoId: string): boolean {
  return todoTxStore.isDirty(queryClient, todoId);
}

export function subscribeTodoOptimisticState(queryClient: QueryClient, listener: () => void): () => void {
  return todoTxStore.subscribeDirty(queryClient, listener);
}

export function enqueueTodoTx(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  options: {
    detailTodoIds?: readonly string[] | undefined;
    dirtyTodoIds?: readonly string[] | undefined;
    apply: () => void;
  },
): Promise<TodoTxHandle | null> {
  const exactKeys =
    keys.getKey && options.detailTodoIds && options.detailTodoIds.length > 0
      ? options.detailTodoIds.map((todoId) => keys.getKey!(todoId))
      : undefined;
  const extraRoots = keys.calendarGetKey ? [keys.calendarGetKey] : [];
  return todoTxStore.snapshotAndEnqueue(queryClient, {
    cancelKeys: [keys.myWorkKey, keys.listKey, ...extraRoots, ...(exactKeys ?? [])],
    rootKeys: [keys.myWorkKey, keys.listKey, ...extraRoots],
    exactKeys,
    dirtyKeys: options.dirtyTodoIds,
    apply: options.apply,
  });
}

export function updateTodoTx(
  queryClient: QueryClient,
  handle: TodoTxHandle | null | undefined,
  reconcile: () => void,
): void {
  todoTxStore.updateOp(queryClient, handle, reconcile);
}

export function rollbackTodoTx(
  queryClient: QueryClient,
  handle: TodoTxHandle | null | undefined,
): boolean {
  return todoTxStore.rollback(queryClient, handle);
}

export function settleTodoTx(
  queryClient: QueryClient,
  handle: TodoTxHandle | null | undefined,
  onAllSettled: () => void,
): void {
  todoTxStore.settle(queryClient, handle, onAllSettled);
}

function queryViewOfListKey(queryKey: QueryKey): TodoListView | null {
  const input = extractOrpcQueryInput(queryKey);
  const view = input?.view;
  if (view === 'open' || view === 'done' || view === 'trash') return view;
  return null;
}

function matchesTodoFilterInput(todo: TodoSummary, input: Record<string, unknown> | null): boolean {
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

export function collectTodoCalendarEventIds(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
): string[] {
  const ids = new Set<string>();
  if (typeof queryClient.getQueriesData === 'function') {
    for (const [, data] of queryClient.getQueriesData<MyWork>({ queryKey: keys.myWorkKey })) {
      const match = data?.todos.find((item) => item.id === todoId);
      if (match?.calendarEventId) ids.add(match.calendarEventId);
    }
    for (const [, data] of queryClient.getQueriesData<readonly TodoSummary[]>({ queryKey: keys.listKey })) {
      const match = Array.isArray(data) ? data.find((item) => item.id === todoId) : undefined;
      if (match?.calendarEventId) ids.add(match.calendarEventId);
    }
  }
  if (keys.getKey && typeof queryClient.getQueryData === 'function') {
    const detail = queryClient.getQueryData<Todo>(keys.getKey(todoId));
    if (detail?.calendarEventId) ids.add(detail.calendarEventId);
  }
  return [...ids];
}

function mergeCalendarEventIds(primary: readonly string[], extra?: readonly string[]): string[] {
  if (!extra || extra.length === 0) return [...primary];
  return [...new Set([...primary, ...extra])];
}

function removeCalendarTodoEventsByIds(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  eventIds: readonly string[],
): void {
  if (!keys.calendarGetKey || eventIds.length === 0) return;
  if (typeof queryClient.getQueriesData !== 'function' || typeof queryClient.setQueryData !== 'function') return;
  const idSet = new Set(eventIds);
  for (const [queryKey, data] of queryClient.getQueriesData<MyCalendar>({ queryKey: keys.calendarGetKey })) {
    if (!data || !Array.isArray(data.events) || !isQueryWritable(queryClient, queryKey)) continue;
    const nextEvents = data.events.filter((event) => !(event.kind === 'todo' && idSet.has(event.id)));
    if (nextEvents.length !== data.events.length) {
      queryClient.setQueryData<MyCalendar>(queryKey, { ...data, events: nextEvents });
    }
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

const OPTIMISTIC_TODO_PREFIX = 'optimistic-todo-';
const MAX_RECONCILED_TODO_ENTRIES = 200;
const reconciledTodoIds = new WeakMap<QueryClient, { epoch: number; map: Map<string, string> }>();
const reconciledTodoListeners = new WeakMap<QueryClient, Set<(tempId: string, realTodoId: string) => void>>();

function recordReconciledTodoId(queryClient: QueryClient, tempId: string, realTodoId: string): boolean {
  const epoch = getCacheEpoch(queryClient);
  let entry = reconciledTodoIds.get(queryClient);
  if (!entry || entry.epoch !== epoch) {
    entry = { epoch, map: new Map() };
    reconciledTodoIds.set(queryClient, entry);
  }
  if (entry.map.get(tempId) === realTodoId) return false;
  if (entry.map.size >= MAX_RECONCILED_TODO_ENTRIES) {
    const firstKey = entry.map.keys().next().value;
    if (firstKey !== undefined) entry.map.delete(firstKey);
  }
  entry.map.set(tempId, realTodoId);
  return true;
}

function notifyReconciledTodoListeners(queryClient: QueryClient, tempId: string, realTodoId: string): void {
  const listeners = reconciledTodoListeners.get(queryClient);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    listener(tempId, realTodoId);
  }
}

/** Subscribes to newly reconciled optimistic temp-to-server todo ID transitions in this QueryClient. */
export function subscribeReconciledTodoIds(
  queryClient: QueryClient,
  listener: (tempId: string, realTodoId: string) => void,
): () => void {
  if (!queryClient || typeof queryClient !== 'object') return () => undefined;
  let listeners = reconciledTodoListeners.get(queryClient);
  if (!listeners) {
    listeners = new Set();
    reconciledTodoListeners.set(queryClient, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = reconciledTodoListeners.get(queryClient);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) reconciledTodoListeners.delete(queryClient);
  };
}

/** Returns the reconciled server todoId for an optimistic temp ID in the current cache epoch, if settled. */
export function getReconciledTodoId(queryClient: QueryClient, tempId: string): string | null {
  const entry = reconciledTodoIds.get(queryClient);
  if (!entry || entry.epoch !== getCacheEpoch(queryClient)) return null;
  return entry.map.get(tempId) ?? null;
}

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
    if (!matchesTodoFilterInput(tempTodo, extractOrpcQueryInput(queryKey))) return data;
    if (data.todos.some((item) => item.id === tempTodo.id)) return data;
    return { ...data, todos: [tempTodo, ...data.todos] };
  });
  updateAllTodoListCaches(queryClient, keys, (items, view, queryKey) => {
    if (view !== 'open') return [...items];
    if (!matchesTodoFilterInput(tempTodo, extractOrpcQueryInput(queryKey))) return [...items];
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
  const newlyReconciled = recordReconciledTodoId(queryClient, tempId, realTodoId);
  const replace = (item: TodoSummary): TodoSummary =>
    item.id === tempId ? { ...item, id: realTodoId, revision } : item;
  updateAllMyWorkCaches(queryClient, keys, (data) => {
    const hasTemp = data.todos.some((item) => item.id === tempId);
    if (!hasTemp) return data;
    const hasReal = data.todos.some((item) => item.id === realTodoId);
    return {
      ...data,
      todos: hasReal ? data.todos.filter((item) => item.id !== tempId) : data.todos.map(replace),
    };
  });
  updateAllTodoListCaches(queryClient, keys, (items) => {
    const hasTemp = items.some((item) => item.id === tempId);
    if (!hasTemp) return [...items];
    const hasReal = items.some((item) => item.id === realTodoId);
    return hasReal ? items.filter((item) => item.id !== tempId) : items.map(replace);
  });
  if (newlyReconciled) {
    notifyReconciledTodoListeners(queryClient, tempId, realTodoId);
  }
}

export function applyOptimisticTodoComplete(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
  knownCalendarEventIds?: readonly string[],
): void {
  const existing = findTodoInCaches(queryClient, keys, todoId);
  const eventIds = mergeCalendarEventIds(
    collectTodoCalendarEventIds(queryClient, keys, todoId),
    knownCalendarEventIds,
  );
  removeCalendarTodoEventsByIds(queryClient, keys, eventIds);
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
      if (!matchesTodoFilterInput(doneTodo, extractOrpcQueryInput(queryKey))) {
        return items.filter((item) => item.id !== todoId);
      }
      return [doneTodo, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });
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
    if (!reopened || !matchesTodoFilterInput(reopened, extractOrpcQueryInput(queryKey))) {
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
    if (view === 'open' && reopened && matchesTodoFilterInput(reopened, extractOrpcQueryInput(queryKey))) {
      return [reopened, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });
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
    if (!restored || isDone || !matchesTodoFilterInput(restored, extractOrpcQueryInput(queryKey))) {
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
      matchesTodoFilterInput(restored, extractOrpcQueryInput(queryKey))
    ) {
      return [restored, ...items.filter((item) => item.id !== todoId)];
    }
    return [...items];
  });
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
}

export function applyOptimisticTodoUntimeblock(
  queryClient: QueryClient,
  keys: TodoCacheKeys,
  todoId: string,
  now = new Date(),
  knownCalendarEventIds?: readonly string[],
): void {
  const eventIds = mergeCalendarEventIds(
    collectTodoCalendarEventIds(queryClient, keys, todoId),
    knownCalendarEventIds,
  );
  removeCalendarTodoEventsByIds(queryClient, keys, eventIds);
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
  knownCalendarEventIds?: readonly string[],
): void {
  if (input.dueOn === null) {
    const eventIds = mergeCalendarEventIds(
      collectTodoCalendarEventIds(queryClient, keys, input.todoId),
      knownCalendarEventIds,
    );
    removeCalendarTodoEventsByIds(queryClient, keys, eventIds);
  }
  const nowIso = now.toISOString();
  const patch = <T extends TodoSummary>(item: T): T => {
    const nextDueOn = input.dueOn !== undefined ? input.dueOn : item.dueOn;
    const nextTimeZone = input.dueOn !== undefined && nextDueOn !== item.dueOn ? input.viewerTz : item.timeZone;
    const nextDueTime = nextDueOn ? item.dueTime : null;
    const nextDuration = nextDueOn ? item.durationMinutes : null;
    const nextCalendarEventId = nextDueOn ? item.calendarEventId : null;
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
      durationMinutes: nextDuration,
      calendarEventId: nextCalendarEventId,
      dueAt: nextDueAtDate?.toISOString() ?? null,
      deadlineDate: input.deadlineDate !== undefined ? input.deadlineDate : item.deadlineDate,
      timeZone: nextTimeZone,
      group: standing?.group ?? item.group,
      overdue: standing?.overdue ?? false,
      updatedAt: nowIso,
    };
  };

  updateAllMyWorkCaches(queryClient, keys, (data, queryKey) => {
    const filterInput = extractOrpcQueryInput(queryKey);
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
    const filterInput = extractOrpcQueryInput(queryKey);
    return items.flatMap((item) => {
      if (item.id !== input.todoId) return [item];
      const next = patch(item);
      return matchesTodoFilterInput(next, filterInput) ? [next] : [];
    });
  });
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
  if (todoTxStore.isDirty(queryClient, todoId)) {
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
