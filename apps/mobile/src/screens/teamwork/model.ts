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
import type { MessageKey } from '../../i18n.ts';
import type { TeamworkDeepLinkRoute } from '../../push/deep-link.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  isManagerOnlyProjectTodayKey,
  sanitizeProjectAlertsSnapshot,
  type CachedMyWorkSnapshot,
  type CachedMyWorkTask,
  type CachedMyWorkTodo,
  type CachedOnboardingSopAlert,
  type CachedOnboardingSopPack,
  type CachedProjectAlertUrgency,
  type CachedProjectAlertsSnapshot,
  type CachedProjectDeliverableAlert,
  type CachedProjectRetainerAlert,
  type CachedProjectTodayAlert,
  type CachedTeamOverloadAlert,
  type CachedTodoDueGroup,
  type CachedTodoPriority,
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
export type MyOnboardingPacksApiResult = Awaited<
  ReturnType<LudyClient['notes']['onboardingPacks']['myPending']>
>;
export type SopAcknowledgeApiResult = Awaited<ReturnType<LudyClient['notes']['sop']['acknowledge']>>;
export type TodayListApiResult = Awaited<ReturnType<LudyClient['today']['list']>>;
export type PortfolioOverviewApiResult = Awaited<ReturnType<LudyClient['projects']['portfolioOverview']>>;
export type PortalLinkListApiResult = Awaited<ReturnType<LudyClient['projects']['portal']['linkList']>>;

export type TeamworkSubTab = 'my-work' | 'projects' | 'approvals' | 'sop' | 'alerts' | 'quick-capture';
export type MyWorkSectionKey = CachedTodoDueGroup;

export const MAX_PORTAL_ALERT_PROJECTS = 6;
export const OVERLOAD_ACTIVE_TASK_THRESHOLD = 8;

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

export function isOrgManagerRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function countProjectAlerts(
  snapshot:
    | Pick<
        CachedProjectAlertsSnapshot,
        'todayAlerts' | 'deliverableAlerts' | 'retainerAlerts' | 'overloadAlerts'
      >
      & {
        isManagerScoped?: boolean;
        onboardingSopAlerts?: readonly CachedOnboardingSopAlert[] | undefined;
      }
    | null
    | undefined,
  options?: { isManagerScoped?: boolean },
): number {
  if (!snapshot) return 0;
  const snapshotAllowsManager = snapshot.isManagerScoped !== false;
  const canIncludeManager =
    options?.isManagerScoped !== undefined
      ? options.isManagerScoped && snapshotAllowsManager
      : snapshotAllowsManager;
  const visibleTodayCount = snapshot.todayAlerts.filter(
    (item) => canIncludeManager || !item.managerOnly,
  ).length;
  const managerOnlyCount = canIncludeManager
    ? snapshot.deliverableAlerts.length +
      snapshot.retainerAlerts.length +
      snapshot.overloadAlerts.length
    : 0;
  const onboardingCount = snapshot.onboardingSopAlerts?.length ?? 0;
  return visibleTodayCount + managerOnlyCount + onboardingCount;
}

const PROJECT_TODAY_ALERT_KEY_MAP: Record<string, MessageKey> = {
  'projects.taskOverdue': 'teamwork.alerts.today.taskOverdue',
  'projects.taskOverdueDays': 'teamwork.alerts.today.taskOverdueDays',
  'projects.taskDueToday': 'teamwork.alerts.today.taskDueToday',
  'projects.ownerTaskOverdue': 'teamwork.alerts.today.ownerTaskOverdue',
  'projects.ownerTaskOverdueDays': 'teamwork.alerts.today.ownerTaskOverdueDays',
  'projects.vacantSeat': 'teamwork.alerts.today.vacantSeat',
  'projects.waitingStuck': 'teamwork.alerts.today.waitingStuck',
  'projects.blockingTasks': 'teamwork.alerts.today.blockingTasks',
  'projects.budgetWarning': 'teamwork.alerts.today.budgetWarning',
  'projects.budgetExceeded': 'teamwork.alerts.today.budgetExceeded',
  'projects.costBudgetWarning': 'teamwork.alerts.today.costBudgetWarning',
  'projects.costBudgetExceeded': 'teamwork.alerts.today.costBudgetExceeded',
  'projects.marginNegative': 'teamwork.alerts.today.marginNegative',
  'projects.marginThin': 'teamwork.alerts.today.marginThin',
  'projects.okrSlippingProjects': 'teamwork.alerts.today.okrSlippingProjects',
  'projects.milestonePendingAcceptance': 'teamwork.alerts.today.milestonePendingAcceptance',
  'projects.milestoneBillingOverdue': 'teamwork.alerts.today.milestoneBillingOverdue',
  'projects.retainerHoursCapOver': 'teamwork.alerts.today.retainerHoursCapOver',
  'projects.retainerHoursCapWarning': 'teamwork.alerts.today.retainerHoursCapWarning',
  'projects.retainerRenewalDue': 'teamwork.alerts.today.retainerRenewalDue',
  'projects.expensesMissingVoucher': 'teamwork.alerts.today.expensesMissingVoucher',
  'projects.expensesUnbilledPassthrough': 'teamwork.alerts.today.expensesUnbilledPassthrough',
  'projects.portalDocRequestsOverdue': 'teamwork.alerts.today.portalDocRequestsOverdue',
  'projects.timesheetUnsubmittedDrafts': 'teamwork.alerts.today.timesheetUnsubmittedDrafts',
  'projects.timesheetPendingApproval': 'teamwork.alerts.today.timesheetPendingApproval',
  'projects.timeUnbilledStale': 'teamwork.alerts.today.timeUnbilledStale',
  'projects.changeOrdersPendingClient': 'teamwork.alerts.today.changeOrdersPendingClient',
  'projects.esignUnsignedOverdue': 'teamwork.alerts.today.esignUnsignedOverdue',
  'projects.portalCsatRecoveryNeeded': 'teamwork.alerts.today.portalCsatRecoveryNeeded',
  'projects.retentionReleaseDueSoon': 'teamwork.alerts.today.retentionReleaseDueSoon',
  'projects.warrantyExpiringSoon': 'teamwork.alerts.today.warrantyExpiringSoon',
  'projects.warrantyDefectSlaBreach': 'teamwork.alerts.today.warrantyDefectSlaBreach',
  'projects.triageReadyToNotify': 'teamwork.alerts.today.triageReadyToNotify',
  'projects.more': 'teamwork.alerts.today.more',
};

export function formatProjectTodayAlertTitle(
  titleKey: string,
  titleParams: Record<string, string | number>,
  translate: (key: MessageKey, params?: Record<string, string>) => string,
): string {
  const mappedKey = PROJECT_TODAY_ALERT_KEY_MAP[titleKey] ?? 'teamwork.alerts.today.fallback';
  const stringParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(titleParams)) {
    stringParams[k] = String(v);
  }
  return translate(mappedKey, stringParams);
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

export function toCachedOnboardingSopPacks(
  packs: readonly MyOnboardingPacksApiResult['packs'][number][],
): CachedOnboardingSopPack[] {
  return packs.map((pack) => ({
    assignmentId: pack.assignmentId,
    packId: pack.packId,
    title: pack.title,
    roleLabel: pack.roleLabel,
    dueOn: pack.dueOn,
    totalItems: pack.totalItems,
    requiredItems: pack.requiredItems,
    acknowledgedCount: pack.acknowledgedCount,
    requiredAcknowledgedCount: pack.requiredAcknowledgedCount,
    outdatedCount: pack.outdatedCount,
    pendingCount: pack.pendingCount,
    completed: pack.completed,
    items: pack.items.map((item) => ({
      noteId: item.noteId,
      title: item.title,
      position: item.position,
      required: item.required,
      currentRevision: item.currentRevision,
      acknowledgedRevision: item.acknowledgedRevision,
      status: item.status,
    })),
  }));
}

export function buildOnboardingSopAlertsFromPacks(
  packs: readonly CachedOnboardingSopPack[],
): CachedOnboardingSopAlert[] {
  const alerts: CachedOnboardingSopAlert[] = [];
  const seenNoteIds = new Set<string>();
  for (const pack of packs) {
    for (const item of pack.items) {
      if (item.status === 'acknowledged' || seenNoteIds.has(item.noteId)) continue;
      seenNoteIds.add(item.noteId);
      alerts.push({
        id: `sop:${pack.packId}:${item.noteId}`,
        packId: pack.packId,
        packTitle: pack.title,
        roleLabel: pack.roleLabel,
        noteId: item.noteId,
        noteTitle: item.title,
        currentRevision: item.currentRevision,
        required: item.required,
        status: item.status,
        dueOn: pack.dueOn,
      });
    }
  }
  return alerts;
}

export function countPendingOnboardingSopItems(
  packs: readonly CachedOnboardingSopPack[] | undefined,
): number {
  if (!packs || packs.length === 0) return 0;
  return buildOnboardingSopAlertsFromPacks(packs).length;
}

export function applyOnboardingSopAcknowledgedToPacks(
  packs: readonly CachedOnboardingSopPack[],
  noteId: string,
  revision: number,
): CachedOnboardingSopPack[] {
  return packs.map((pack) => {
    const items = pack.items.map((item) => {
      if (item.noteId !== noteId) return item;
      const nextAckRev = Math.max(item.acknowledgedRevision ?? 0, revision);
      const nextStatus =
        nextAckRev >= item.currentRevision ? ('acknowledged' as const) : ('outdated' as const);
      return {
        ...item,
        acknowledgedRevision: nextAckRev,
        status: nextStatus,
      };
    });
    const acknowledgedCount = items.filter((i) => i.status === 'acknowledged').length;
    const requiredAcknowledgedCount = items.filter(
      (i) => i.required && i.status === 'acknowledged',
    ).length;
    const outdatedCount = items.filter((i) => i.status === 'outdated').length;
    const pendingCount = items.filter((i) => i.status === 'pending').length;
    const completed = items.every((i) => !i.required || i.status === 'acknowledged');
    return {
      ...pack,
      items,
      acknowledgedCount,
      requiredAcknowledgedCount,
      outdatedCount,
      pendingCount,
      completed,
    };
  });
}

export function applyOnboardingSopAcknowledgedToMyWorkSnapshot(
  snapshot: CachedMyWorkSnapshot,
  noteId: string,
  revision: number,
): CachedMyWorkSnapshot {
  if (!snapshot.onboardingPacks) return snapshot;
  return {
    ...snapshot,
    onboardingPacks: applyOnboardingSopAcknowledgedToPacks(
      snapshot.onboardingPacks,
      noteId,
      revision,
    ),
  };
}

export function applyOnboardingSopAcknowledgedToAlertsSnapshot(
  snapshot: CachedProjectAlertsSnapshot,
  noteId: string,
  revision: number,
): CachedProjectAlertsSnapshot {
  if (!snapshot.onboardingSopAlerts) return snapshot;
  return {
    ...snapshot,
    onboardingSopAlerts: snapshot.onboardingSopAlerts.filter(
      (alert) => !(alert.noteId === noteId && revision >= alert.currentRevision),
    ),
  };
}

export function toCachedMyWorkSnapshot(params: {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  savedAt: number;
  data: MyWorkApiResult;
  onboardingPacks?: CachedOnboardingSopPack[] | undefined;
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
    ...(params.onboardingPacks !== undefined ? { onboardingPacks: params.onboardingPacks } : {}),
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
  if (code === 'TODO_REVISION_CONFLICT' || code === 'NOTE_REVISION_CONFLICT' || status === 409) {
    return 'conflict';
  }
  if (
    code === 'TODO_NOT_FOUND' ||
    code === 'NOTE_NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND' ||
    code === 'NOT_FOUND'
  ) {
    return 'not-found';
  }
  if (code === 'FORBIDDEN' || code === 'VY_NOT_ALLOWED' || status === 403) return 'forbidden';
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
      subTab: 'sop',
      projectId: null,
      noteId: route.noteId ?? null,
      showNotesBanner: false,
    };
  }
  if (route.section === 'projects') {
    return {
      subTab: 'projects',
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

type PortfolioProjectRow = PortfolioOverviewApiResult['projects'][number];

function isActionableRetainer(project: PortfolioProjectRow): boolean {
  const summary = project.retainerSummary;
  if (!summary) return false;
  const burnFlag = summary.burnStatus === 'warning_80' || summary.burnStatus === 'over_100';
  const renewalFlag =
    summary.renewalStatus === 'upcoming_30' ||
    summary.renewalStatus === 'urgent_7' ||
    summary.renewalStatus === 'expired';
  return burnFlag || renewalFlag;
}

function resolveTodayAlertUrgency(
  item: TodayListApiResult['items'][number],
): CachedProjectAlertUrgency {
  if (item.severity === 'block') return 'urgent';
  if (item.severity === 'warn' || item.kind === 'deadline') return 'soon';
  return 'info';
}

function projectAlertPriorityScore(project: PortfolioProjectRow): number {
  let score = 0;
  if (project.healthStatus === 'off_track') score += 40;
  else if (project.healthStatus === 'at_risk') score += 20;
  if (project.overdueTasks > 0) score += Math.min(30, project.overdueTasks * 3);
  if (isActionableRetainer(project)) score += 15;
  return score;
}

export async function loadMyOnboardingPacksFromServer(params: {
  client: {
    notes?: {
      onboardingPacks?: Pick<LudyClient['notes']['onboardingPacks'], 'myPending'>;
    };
  };
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<CachedOnboardingSopPack[]>> {
  const endpoint = params.client.notes?.onboardingPacks?.myPending;
  if (!endpoint) {
    return { ok: true, value: [] };
  }
  try {
    const res = await endpoint({});
    return { ok: true, value: toCachedOnboardingSopPacks(res.packs) };
  } catch (error) {
    const kind = classifyTeamworkError(error);
    if (kind === 'auth' || kind === 'mfa') {
      params.onKernelError?.(error);
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, kind, code, message: message || null };
  }
}

export async function acknowledgeOnboardingSopOnServer(params: {
  client: {
    notes: {
      sop: Pick<LudyClient['notes']['sop'], 'acknowledge'>;
    };
  };
  noteId: string;
  revision?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<SopAcknowledgeApiResult>> {
  try {
    const result = await params.client.notes.sop.acknowledge({
      noteId: params.noteId,
      ...(params.revision !== undefined ? { revision: params.revision } : {}),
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

export interface ProjectAlertsClient {
  today: Pick<LudyClient['today'], 'list'>;
  projects: {
    portfolioOverview: LudyClient['projects']['portfolioOverview'];
    portal: Pick<LudyClient['projects']['portal'], 'linkList'>;
  };
  notes?: {
    onboardingPacks?: Pick<LudyClient['notes']['onboardingPacks'], 'myPending'>;
  };
}

export type ProjectAlertsLoadOutcome =
  | { ok: true; value: CachedProjectAlertsSnapshot; partial: boolean }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export async function loadProjectAlertsFromServer(params: {
  client: ProjectAlertsClient;
  role: string | null | undefined;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  now?: () => number;
  onKernelError?: (error: unknown) => void;
}): Promise<ProjectAlertsLoadOutcome> {
  const { client, role, serverUrl, orgId, orgSlug, userId, now = () => Date.now(), onKernelError } = params;
  if (!canUseTeamwork(role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }

  const onboardingEndpoint = client.notes?.onboardingPacks?.myPending;
  const [todayRes, portfolioRes, onboardingRes] = await Promise.allSettled([
    client.today.list(),
    client.projects.portfolioOverview({}),
    onboardingEndpoint ? onboardingEndpoint({}) : Promise.resolve({ packs: [] }),
  ]);

  const errors: unknown[] = [];
  if (todayRes.status === 'rejected') errors.push(todayRes.reason);
  if (portfolioRes.status === 'rejected') errors.push(portfolioRes.reason);
  if (onboardingRes.status === 'rejected') errors.push(onboardingRes.reason);

  for (const err of errors) {
    const kind = classifyTeamworkError(err);
    if (kind === 'auth' || kind === 'mfa') {
      onKernelError?.(err);
      const { code, message } = readErrorCodeAndStatus(err);
      return { ok: false, kind, code, message: message || null };
    }
  }

  // Never silently degrade either core upstream failure into an empty "ok: true" snapshot
  // that would overwrite a complete cached snapshot or hide missing risk alerts.
  if (portfolioRes.status === 'rejected') {
    const kind = classifyTeamworkError(portfolioRes.reason);
    const { code, message } = readErrorCodeAndStatus(portfolioRes.reason);
    return { ok: false, kind, code, message: message || null };
  }
  if (todayRes.status === 'rejected') {
    const kind = classifyTeamworkError(todayRes.reason);
    const { code, message } = readErrorCodeAndStatus(todayRes.reason);
    return { ok: false, kind, code, message: message || null };
  }

  const portfolio = portfolioRes.value;
  const todayData = todayRes.value;

  const activeManageableProjects = (portfolio?.projects ?? []).filter(
    (project) => project.canManage && (project.status === 'active' || project.status === 'on_hold'),
  );
  const isManagerScoped = isOrgManagerRole(role) || activeManageableProjects.length > 0;

  const todayAlerts: CachedProjectTodayAlert[] = [];
  if (todayData) {
    for (const item of todayData.items) {
      if (item.app !== 'projects') continue;
      const managerOnly = isManagerOnlyProjectTodayKey(item.title.key);
      if (managerOnly && !isManagerScoped) continue;
      todayAlerts.push({
        id: item.id,
        kind: item.kind,
        urgency: resolveTodayAlertUrgency(item),
        titleKey: item.title.key,
        titleParams: item.title.params ?? {},
        count: item.count ?? null,
        amount: isManagerScoped ? (item.amount ?? null) : null,
        currency: isManagerScoped && item.amount ? (item.currency ?? 'VND') : null,
        dueAt: item.dueAt ?? null,
        href: item.href ?? null,
        managerOnly,
      });
    }
  }

  const retainerAlerts: CachedProjectRetainerAlert[] = [];
  if (isManagerScoped && portfolio) {
    for (const project of activeManageableProjects) {
      if (!project.canManage) continue;
      const summary = project.retainerSummary;
      if (!summary || !isActionableRetainer(project)) continue;
      retainerAlerts.push({
        id: `retainer:${project.id}:${summary.periodKey}`,
        projectId: project.id,
        projectName: project.name,
        periodKey: summary.periodKey,
        cadence: summary.cadence,
        burnStatus: summary.burnStatus,
        burnPct: summary.burnPct,
        usedBillableHours: summary.usedBillableHours,
        effectiveCapHours: summary.effectiveCapHours,
        overageHours: summary.overageHours,
        renewalStatus: summary.renewalStatus,
        renewalOn: summary.renewalOn,
        daysUntilRenewal: summary.daysUntilRenewal,
        feeAmount: summary.feeAmount,
        feeCurrency: summary.feeCurrency,
      });
    }
  }

  const overloadAlerts: CachedTeamOverloadAlert[] = [];
  if (isManagerScoped && portfolio) {
    const flagged = portfolio.workload
      .filter((member) => member.overdueTaskCount > 0 || member.activeTaskCount >= OVERLOAD_ACTIVE_TASK_THRESHOLD)
      .sort((a, b) => {
        if (b.overdueTaskCount !== a.overdueTaskCount) return b.overdueTaskCount - a.overdueTaskCount;
        return b.activeTaskCount - a.activeTaskCount;
      })
      .slice(0, 10);
    for (const member of flagged) {
      const name = member.displayName?.trim() || member.email?.trim() || member.userId;
      overloadAlerts.push({
        userId: member.userId,
        displayName: name,
        activeTaskCount: member.activeTaskCount,
        overdueTaskCount: member.overdueTaskCount,
        projectCount: member.projectCount,
      });
    }
  }

  const deliverableAlerts: CachedProjectDeliverableAlert[] = [];
  let portalTruncated = false;
  let portalPartial = false;
  if (isManagerScoped && activeManageableProjects.length > 0) {
    const sortedCandidates = [...activeManageableProjects].sort(
      (a, b) => projectAlertPriorityScore(b) - projectAlertPriorityScore(a),
    );
    const selectedProjects = sortedCandidates.slice(0, MAX_PORTAL_ALERT_PROJECTS);
    if (sortedCandidates.length > MAX_PORTAL_ALERT_PROJECTS) {
      portalTruncated = true;
    }

    const portalResults = await Promise.allSettled(
      selectedProjects.map((project) =>
        client.projects.portal.linkList({ projectId: project.id }).then((res) => ({ project, res })),
      ),
    );

    for (const settled of portalResults) {
      if (settled.status !== 'fulfilled') {
        const errKind = classifyTeamworkError(settled.reason);
        if (errKind === 'auth' || errKind === 'mfa') {
          onKernelError?.(settled.reason);
          const { code, message } = readErrorCodeAndStatus(settled.reason);
          return { ok: false, kind: errKind, code, message: message || null };
        }
        portalPartial = true;
        continue;
      }
      const { project, res } = settled.value;
      if (!res.canManage) continue;
      for (const link of res.links) {
        if (link.state !== 'live' || !link.canManage) continue;
        const openFeedback = link.feedback.filter((fb) => fb.resolutionStatus === 'open');
        const pendingCount = link.approvalSummary.pending;
        const changesRequestedCount = link.approvalSummary.changesRequested;
        const openFeedbackCount = openFeedback.length;
        if (pendingCount === 0 && changesRequestedCount === 0 && openFeedbackCount === 0) continue;
        const latest = openFeedback[0] ?? link.feedback[0] ?? null;
        deliverableAlerts.push({
          id: `portal:${project.id}:${link.id}`,
          projectId: project.id,
          projectName: project.name,
          portalLinkId: link.id,
          portalLabel: link.label,
          pendingCount,
          changesRequestedCount,
          openFeedbackCount,
          latestAuthorName: latest?.authorName ?? null,
          latestCreatedAt: latest?.createdAt ?? null,
        });
      }
    }
  }

  let onboardingPartial = false;
  if (onboardingEndpoint && onboardingRes.status === 'rejected') {
    const onboardingErrKind = classifyTeamworkError(onboardingRes.reason);
    if (
      onboardingErrKind !== 'forbidden' &&
      onboardingErrKind !== 'module-disabled' &&
      onboardingErrKind !== 'auth' &&
      onboardingErrKind !== 'mfa'
    ) {
      onboardingPartial = true;
    }
  }

  const onboardingSopAlerts =
    onboardingEndpoint && onboardingRes.status === 'fulfilled'
      ? buildOnboardingSopAlertsFromPacks(toCachedOnboardingSopPacks(onboardingRes.value.packs))
      : undefined;

  const snapshot = sanitizeProjectAlertsSnapshot({
    serverUrl,
    orgId,
    orgSlug,
    userId,
    cachedRole: role ?? null,
    savedAt: now(),
    isManagerScoped,
    alertsAvailable: true,
    truncated: Boolean(
      todayData.truncated > 0 || portfolio.truncated || portalTruncated || portalPartial,
    ),
    todayAlerts,
    deliverableAlerts,
    retainerAlerts,
    overloadAlerts,
    ...(onboardingSopAlerts !== undefined ? { onboardingSopAlerts } : {}),
  });

  return { ok: true, value: snapshot, partial: portalPartial || onboardingPartial };
}
