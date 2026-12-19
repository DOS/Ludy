// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, date/grouping helpers, validation, deep-link resolution, and RPC wrappers
// for mobile Teamwork My Work & Offline Quick Capture (issue #10091).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { TeamworkDeepLinkRoute } from '../../push/deep-link.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type {
  CachedMyWorkSnapshot,
  CachedMyWorkTask,
  CachedMyWorkTodo,
  CachedTodoDueGroup,
  CachedTodoPriority,
} from './cache.ts';
import {
  MAX_OFFLINE_CAPTURE_BODY_LEN,
  MAX_OFFLINE_NOTE_TITLE_LEN,
  MAX_OFFLINE_TODO_TITLE_LEN,
  type OfflineCaptureKind,
  type QueuedTeamworkCaptureItem,
} from './offline-queue.ts';

export type MyWorkApiResult = Awaited<ReturnType<LudyClient['notes']['todos']['myWork']>>;
export type MyWorkTodoCompleteResult = Awaited<ReturnType<LudyClient['notes']['todos']['complete']>>;
export type MyWorkTodoRescheduleResult = Awaited<ReturnType<LudyClient['notes']['todos']['reschedule']>>;

export type TeamworkSubTab = 'my-work' | 'quick-capture';
export type MyWorkSectionKey = CachedTodoDueGroup;

export const DEFAULT_TEAMWORK_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const PRIMARY_MY_WORK_GROUPS: readonly MyWorkSectionKey[] = ['overdue', 'today', 'next7'];
export const SECONDARY_MY_WORK_GROUPS: readonly MyWorkSectionKey[] = ['later', 'none'];

export type TeamworkErrorKind =
  | 'offline'
  | 'auth'
  | 'mfa'
  | 'module-disabled'
  | 'forbidden'
  | 'conflict'
  | 'not-found'
  | 'generic';

export type TeamworkActionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export interface MyWorkSectionBucket {
  key: MyWorkSectionKey;
  todos: CachedMyWorkTodo[];
  pendingTodos: QueuedTeamworkCaptureItem[];
  tasks: CachedMyWorkTask[];
  totalCount: number;
}

export interface GroupedMyWork {
  overdue: MyWorkSectionBucket;
  today: MyWorkSectionBucket;
  next7: MyWorkSectionBucket;
  later: MyWorkSectionBucket;
  none: MyWorkSectionBucket;
  totalOpenCount: number;
}

export interface QuickCaptureValidationResult {
  ok: true;
  kind: OfflineCaptureKind;
  title: string;
  body: string;
  dueOn: string | null;
  priority: CachedTodoPriority;
}

export interface QuickCaptureValidationError {
  ok: false;
  reason: 'empty_title' | 'title_too_long' | 'body_too_long' | 'control_chars';
  max?: number;
}

export interface ResolvedTeamworkDeepLink {
  subTab: TeamworkSubTab;
  projectId: string | null;
  noteId: string | null;
  showNotesBanner: boolean;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function canUseTeamwork(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export function resolveDeviceTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.trim().length > 0 && tz.length <= 80) {
      // Verify the runtime accepts the IANA zone without throwing.
      new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(0));
      return tz;
    }
  } catch {
    // Fall back to Vietnam default time zone.
  }
  return DEFAULT_TEAMWORK_TIME_ZONE;
}

export function todayIsoInTimeZone(timeZone: string, nowMs = Date.now()): string {
  const safeTz = timeZone.trim() || DEFAULT_TEAMWORK_TIME_ZONE;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback below.
  }
  const dt = new Date(nowMs);
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function addLocalDays(ymd: string, days: number): string {
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return ymd;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day + days));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function nextMondayFrom(todayIso: string): string {
  const match = YMD_RE.exec(todayIso.trim());
  if (!match) return todayIso;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const sunday0 = dt.getUTCDay();
  const offset = sunday0 === 0 ? 1 : 8 - sunday0;
  return addLocalDays(todayIso, offset);
}

export function computeQuickRescheduleDates(todayIso: string): {
  today: string;
  tomorrow: string;
  nextMonday: string;
} {
  return {
    today: todayIso,
    tomorrow: addLocalDays(todayIso, 1),
    nextMonday: nextMondayFrom(todayIso),
  };
}

export function computeDueGroup(dueOn: string | null, todayIso: string): MyWorkSectionKey {
  if (!dueOn) return 'none';
  const normalized = dueOn.trim().slice(0, 10);
  if (!YMD_RE.test(normalized)) return 'none';
  if (normalized < todayIso) return 'overdue';
  if (normalized === todayIso) return 'today';
  return normalized <= addLocalDays(todayIso, 7) ? 'next7' : 'later';
}

export function toCachedMyWorkSnapshot(params: {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  savedAt: number;
  data: MyWorkApiResult;
}): Omit<CachedMyWorkSnapshot, 'v'> {
  return {
    serverUrl: params.serverUrl,
    orgId: params.orgId,
    orgSlug: params.orgSlug,
    userId: params.userId,
    timeZone: params.timeZone,
    savedAt: params.savedAt,
    todos: params.data.todos.map((todo) => ({
      id: todo.id,
      title: todo.title,
      priority: todo.priority,
      tags: [...todo.tags],
      dueOn: todo.dueOn,
      dueTime: todo.dueTime,
      timeZone: todo.timeZone,
      group: todo.group,
      overdue: todo.overdue,
      stepsDone: todo.steps.done,
      stepsTotal: todo.steps.total,
      hasRecurrence: todo.recurrence !== null,
      tainted: todo.tainted,
      revision: todo.revision,
    })),
    tasks: params.data.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      due: task.due,
      group: task.group,
      overdue: task.overdue,
      tainted: task.tainted,
      stepsDone: task.steps?.done ?? 0,
      stepsTotal: task.steps?.total ?? 0,
      projectId: task.project?.id ?? null,
      projectName: task.project?.name ?? null,
    })),
    tasksTruncated: params.data.tasksTruncated,
    projectsAvailable: params.data.projectsAvailable,
    noSeatHint: params.data.noSeatHint,
  };
}

function emptyBucket(key: MyWorkSectionKey): MyWorkSectionBucket {
  return { key, todos: [], pendingTodos: [], tasks: [], totalCount: 0 };
}

export function groupMyWorkItems(params: {
  todos: readonly CachedMyWorkTodo[];
  tasks: readonly CachedMyWorkTask[];
  pendingCaptures?: readonly QueuedTeamworkCaptureItem[];
  todayIso: string;
  timeZone?: string;
  projectIdFilter?: string | null;
}): GroupedMyWork {
  const {
    todos,
    tasks,
    pendingCaptures = [],
    todayIso,
    timeZone = DEFAULT_TEAMWORK_TIME_ZONE,
    projectIdFilter = null,
  } = params;
  const buckets: Record<MyWorkSectionKey, MyWorkSectionBucket> = {
    overdue: emptyBucket('overdue'),
    today: emptyBucket('today'),
    next7: emptyBucket('next7'),
    later: emptyBucket('later'),
    none: emptyBucket('none'),
  };

  if (!projectIdFilter) {
    for (const todo of todos) {
      const group = todo.dueOn ? computeDueGroup(todo.dueOn, todayIso) : (todo.group ?? 'none');
      const resolvedTodo: CachedMyWorkTodo =
        todo.dueOn !== null
          ? {
              ...todo,
              group,
              overdue: group === 'overdue' || (group === 'today' && todo.overdue),
            }
          : todo;
      buckets[group].todos.push(resolvedTodo);
    }

    for (const queued of pendingCaptures) {
      if (queued.kind !== 'todo') continue;
      const group = computeDueGroup(queued.dueOn, todayIso);
      buckets[group].pendingTodos.push(queued);
    }
  }

  for (const task of tasks) {
    if (projectIdFilter && task.projectId !== projectIdFilter) continue;
    let taskDueYmd: string | null = null;
    if (task.due) {
      const trimmed = task.due.trim();
      if (YMD_RE.test(trimmed)) {
        taskDueYmd = trimmed;
      } else {
        const parsedMs = Date.parse(trimmed);
        taskDueYmd = Number.isFinite(parsedMs) ? todayIsoInTimeZone(timeZone, parsedMs) : trimmed.slice(0, 10);
      }
    }
    const group = taskDueYmd ? computeDueGroup(taskDueYmd, todayIso) : task.group;
    const resolvedTask: CachedMyWorkTask =
      taskDueYmd !== null
        ? {
            ...task,
            group,
            overdue: group === 'overdue' || (group === 'today' && task.overdue),
          }
        : task;
    buckets[group].tasks.push(resolvedTask);
  }

  let totalOpenCount = 0;
  for (const key of ['overdue', 'today', 'next7', 'later', 'none'] as const) {
    const b = buckets[key];
    b.totalCount = b.todos.length + b.pendingTodos.length + b.tasks.length;
    totalOpenCount += b.totalCount;
  }

  return {
    overdue: buckets.overdue,
    today: buckets.today,
    next7: buckets.next7,
    later: buckets.later,
    none: buckets.none,
    totalOpenCount,
  };
}

export function applyTodoCompletedToSnapshot(
  snapshot: CachedMyWorkSnapshot,
  todoId: string,
): CachedMyWorkSnapshot {
  return {
    ...snapshot,
    todos: snapshot.todos.filter((t) => t.id !== todoId),
  };
}

export function applyTodoRescheduledToSnapshot(
  snapshot: CachedMyWorkSnapshot,
  todoId: string,
  dueOn: string,
  todayIso: string,
): CachedMyWorkSnapshot {
  const nextGroup = computeDueGroup(dueOn, todayIso);
  return {
    ...snapshot,
    todos: snapshot.todos.map((t) =>
      t.id === todoId
        ? {
            ...t,
            dueOn,
            group: nextGroup,
            overdue: nextGroup === 'overdue',
            revision: t.revision + 1,
          }
        : t,
    ),
  };
}

function hasDisallowedControlChar(raw: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateQuickCaptureDraft(input: {
  kind: OfflineCaptureKind;
  title: string;
  body: string;
  dueOn: string | null;
  priority: CachedTodoPriority;
}): QuickCaptureValidationResult | QuickCaptureValidationError {
  const maxTitle = input.kind === 'note' ? MAX_OFFLINE_NOTE_TITLE_LEN : MAX_OFFLINE_TODO_TITLE_LEN;
  if (hasDisallowedControlChar(input.title, false) || hasDisallowedControlChar(input.body, true)) {
    return { ok: false, reason: 'control_chars' };
  }
  const title = input.title.trim();
  if (title.length === 0) {
    return { ok: false, reason: 'empty_title' };
  }
  if (title.length > maxTitle) {
    return { ok: false, reason: 'title_too_long', max: maxTitle };
  }
  const body = input.body.replace(/\r\n?/g, '\n');
  if (body.length > MAX_OFFLINE_CAPTURE_BODY_LEN) {
    return { ok: false, reason: 'body_too_long', max: MAX_OFFLINE_CAPTURE_BODY_LEN };
  }
  const dueOn =
    input.kind === 'todo' && input.dueOn && YMD_RE.test(input.dueOn.trim()) ? input.dueOn.trim() : null;
  return {
    ok: true,
    kind: input.kind,
    title,
    body,
    dueOn,
    priority: input.priority,
  };
}

export function classifyTeamworkError(error: unknown): TeamworkErrorKind {
  if (isMfaRequired(error) || isStepUpRequired(error)) return 'mfa';
  if (isUnauthenticated(error) || isOrgAccessRevoked(error)) return 'auth';
  const { code, status } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_OFF') return 'module-disabled';
  if (code === 'TODO_REVISION_CONFLICT' || status === 409) return 'conflict';
  if (code === 'TODO_NOT_FOUND' || code === 'NOT_FOUND') return 'not-found';
  if (code === 'FORBIDDEN' || status === 403) return 'forbidden';
  if (status === 404) return 'module-disabled';
  if (isLikelyNetworkError(error)) return 'offline';
  return 'generic';
}

export function resolveTeamworkDeepLink(
  route: TeamworkDeepLinkRoute | null | undefined,
  activeOrgSlug: string | null | undefined,
): ResolvedTeamworkDeepLink | null {
  if (!route || !activeOrgSlug) return null;
  if (route.orgSlug.trim().toLowerCase() !== activeOrgSlug.trim().toLowerCase()) {
    return null;
  }
  if (route.section === 'notes') {
    return {
      subTab: 'quick-capture',
      projectId: null,
      noteId: route.noteId ?? null,
      showNotesBanner: true,
    };
  }
  if (route.section === 'projects') {
    return {
      subTab: 'my-work',
      projectId: route.projectId ?? null,
      noteId: null,
      showNotesBanner: false,
    };
  }
  return {
    subTab: 'my-work',
    projectId: route.projectId ?? null,
    noteId: null,
    showNotesBanner: false,
  };
}

export async function loadMyWorkFromServer(params: {
  client: Pick<LudyClient, 'notes'>;
  timeZone: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<MyWorkApiResult>> {
  try {
    const data = await params.client.notes.todos.myWork({
      timeZone: params.timeZone,
      sort: 'manual',
    });
    return { ok: true, value: data };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

export async function completeMyWorkTodo(params: {
  client: Pick<LudyClient, 'notes'>;
  todoId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<MyWorkTodoCompleteResult>> {
  try {
    const result = await params.client.notes.todos.complete({
      todoId: params.todoId,
    });
    return { ok: true, value: result };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

export async function rescheduleMyWorkTodo(params: {
  client: Pick<LudyClient, 'notes'>;
  todoId: string;
  dueOn: string;
  expectedRevision?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<MyWorkTodoRescheduleResult>> {
  try {
    const result = await params.client.notes.todos.reschedule({
      todoIds: [params.todoId],
      dueOn: params.dueOn,
      ...(params.expectedRevision !== undefined ? { expectedRevision: params.expectedRevision } : {}),
    });
    return { ok: true, value: result };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}
