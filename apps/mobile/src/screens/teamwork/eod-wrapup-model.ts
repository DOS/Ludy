// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, deterministic local fallback, timesheet draft aggregation, standup share builder,
// and RPC wrappers for the metered @Vy Mobile End-of-Day Wrap-Up (Wave 35C Slice 3, Refs #10841).
// Core works 100% with AI off or Notes disabled; all mutations require explicit human confirmation.

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import {
  createIdempotencyKey,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { CachedMyWorkSnapshot } from './cache.ts';
import type {
  CachedEodAiState,
  CachedEodUnfinishedItem,
  CachedTeamworkEodSnapshot,
} from './eod-cache.ts';
import {
  DEFAULT_TEAMWORK_TIME_ZONE,
  addLocalDays,
  canUseTeamwork,
  classifyTeamworkError,
  computeDueGroup,
  rescheduleMyWorkTodo,
  todayIsoInTimeZone,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';
import { dueYmdToIsoDatetime } from './task-detail-model.ts';
import {
  formatHoursLabel,
  type ProjectTimeWeeklyGridApiResult,
} from './time-model.ts';

export const EOD_AUTO_EXPAND_HOUR = 16;
export const MAX_TIMESHEET_BATCH_SUBMIT_IDS = 200;

export type DailyReviewApiResult = Awaited<
  ReturnType<LudyClient['notes']['dailyReview']>
>;
export type TimesheetBatchSubmitApiResult = Awaited<
  ReturnType<LudyClient['projects']['timesheet']['batchSubmit']>
>;

export interface EodWrapupClient {
  notes?: {
    dailyReview?: LudyClient['notes']['dailyReview'] | undefined;
    todos?: Pick<LudyClient['notes']['todos'], 'reschedule'> | undefined;
  } | undefined;
  tasks?: Pick<LudyClient['tasks'], 'update'> | undefined;
  projects?: {
    timesheet?: Pick<LudyClient['projects']['timesheet'], 'batchSubmit'> | undefined;
  } | undefined;
}

export interface EodTimesheetSummary {
  todayMinutes: number;
  weekMinutes: number;
  draftEntryIds: string[];
  todayDraftEntryIds: string[];
  hasRunningTimer: boolean;
}

/**
 * Returns true at or after 16:00 local time so the EOD wrap-up card auto-expands late in the workday
 * while remaining toggleable at any hour of the day.
 */
export function shouldAutoExpandEodCard(
  now: Date = new Date(),
  timeZone?: string,
): boolean {
  const safeTz = timeZone?.trim();
  if (safeTz) {
    try {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: safeTz,
        hour: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now);
      const hourPart = parts.find((p) => p.type === 'hour')?.value;
      const parsed = hourPart !== undefined ? Number(hourPart) : Number.NaN;
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 23) {
        return parsed >= EOD_AUTO_EXPAND_HOUR;
      }
    } catch {
      // Fall back to device local clock below.
    }
  }
  return now.getHours() >= EOD_AUTO_EXPAND_HOUR;
}

export function eodAiStateHintKey(ai: CachedEodAiState): MessageKey {
  switch (ai) {
    case 'used':
      return 'teamwork.eod.taintedNotice';
    case 'off':
      return 'teamwork.eod.stateOff';
    case 'budget':
      return 'teamwork.eod.stateBudget';
    case 'unavailable':
      return 'teamwork.eod.stateUnavailable';
    case 'local':
      return 'teamwork.eod.stateLocalFallback';
  }
}

export function isEodAiTainted(snapshot: Pick<CachedTeamworkEodSnapshot, 'ai' | 'tainted'>): boolean {
  return snapshot.ai === 'used' && snapshot.tainted === true;
}

export function toCachedEodSnapshot(params: {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  language: Locale;
  date?: string;
  savedAt: number;
  data: DailyReviewApiResult;
}): Omit<CachedTeamworkEodSnapshot, 'v'> {
  return {
    serverUrl: params.serverUrl,
    orgId: params.orgId,
    orgSlug: params.orgSlug,
    userId: params.userId,
    timeZone: params.timeZone,
    language: params.language,
    date: params.date ?? params.data.today,
    tomorrow: params.data.tomorrow,
    savedAt: params.savedAt,
    ai: params.data.ai,
    tainted: params.data.tainted,
    counts: {
      completedToday: params.data.counts.completedToday,
      completedTodosToday: params.data.counts.completedTodosToday,
      completedTasksToday: params.data.counts.completedTasksToday,
      unfinishedToday: params.data.counts.unfinishedToday,
      overdue: params.data.counts.overdue,
    },
    summary: params.data.summary,
    completedToday: params.data.completedToday.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      projectName: item.projectName,
    })),
    unfinished: params.data.unfinished.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      priority: item.priority,
      dueOn: item.dueOn,
      overdue: item.overdue,
      revision: item.revision,
      projectName: item.projectName,
      suggestedDueOn: item.suggestedDueOn,
      reason: item.reason,
    })),
    tomorrowTop3: params.data.tomorrowTop3.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      priority: item.priority,
      dueOn: item.dueOn,
      reason: item.reason,
    })),
    standupDraft: params.data.standupDraft,
  };
}

/**
 * Deterministic 100% local EOD wrap-up computed from cached My Work + today's logged hours
 * whenever the Notes module is disabled (`module-disabled`) or the device is offline with no server cache.
 */
export function buildLocalDeterministicEodWrapup(params: {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  timeZone: string;
  language: Locale;
  todayIso: string;
  myWorkSnapshot: CachedMyWorkSnapshot | null;
  todayMinutes: number;
  pendingTimeCount?: number;
  savedAt?: number;
}): CachedTeamworkEodSnapshot {
  const {
    serverUrl,
    orgId,
    orgSlug,
    userId,
    timeZone,
    language,
    todayIso,
    myWorkSnapshot,
    todayMinutes,
    pendingTimeCount = 0,
    savedAt = Date.now(),
  } = params;
  const tomorrow = addLocalDays(todayIso, 1);
  const unfinished: CachedEodUnfinishedItem[] = [];

  for (const todo of myWorkSnapshot?.todos ?? []) {
    const group = todo.dueOn ? computeDueGroup(todo.dueOn, todayIso) : todo.group;
    if (group !== 'overdue' && group !== 'today') continue;
    const overdue = group === 'overdue' || todo.overdue;
    unfinished.push({
      id: todo.id,
      kind: 'todo',
      title: todo.title,
      priority: todo.priority,
      dueOn: todo.dueOn,
      overdue,
      revision: todo.revision,
      projectName: null,
      suggestedDueOn: tomorrow,
      reason:
        language === 'en'
          ? overdue
            ? 'Overdue personal to-do'
            : 'Due today'
          : overdue
            ? 'Việc cá nhân quá hạn'
            : 'Đến hạn hôm nay',
    });
  }

  for (const task of myWorkSnapshot?.tasks ?? []) {
    let dueYmd: string | null = null;
    if (task.due) {
      const trimmed = task.due.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        dueYmd = trimmed;
      } else {
        const parsedMs = Date.parse(trimmed);
        dueYmd = Number.isFinite(parsedMs) ? todayIsoInTimeZone(timeZone, parsedMs) : trimmed.slice(0, 10);
      }
    }
    const group = dueYmd ? computeDueGroup(dueYmd, todayIso) : task.group;
    if (group !== 'overdue' && group !== 'today') continue;
    const overdue = group === 'overdue' || task.overdue;
    unfinished.push({
      id: task.id,
      kind: 'task',
      title: task.title,
      priority: null,
      dueOn: dueYmd,
      overdue,
      revision: null,
      projectName: task.projectName,
      suggestedDueOn: tomorrow,
      reason:
        language === 'en'
          ? overdue
            ? 'Overdue team task'
            : 'Team task due today'
          : overdue
            ? 'Công việc nhóm quá hạn'
            : 'Công việc nhóm đến hạn hôm nay',
    });
  }

  unfinished.sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    const pa = a.priority ?? 4;
    const pb = b.priority ?? 4;
    if (pa !== pb) return pa - pb;
    return a.title.localeCompare(b.title);
  });

  const overdueCount = unfinished.filter((item) => item.overdue).length;
  const unfinishedTodayCount = Math.max(0, unfinished.length - overdueCount);
  const tomorrowTop3 = unfinished.slice(0, 3).map((item) => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    priority: item.priority,
    dueOn: item.dueOn,
    reason: item.reason,
  }));

  const hasTaskSnapshot = myWorkSnapshot !== null;
  const hoursLabel = todayMinutes > 0 ? formatHoursLabel(todayMinutes, language) : null;
  const summary = !hasTaskSnapshot
    ? language === 'en'
      ? hoursLabel
        ? `Task list data is unavailable on this device (${hoursLabel} logged today).`
        : 'Task list data is unavailable on this device right now.'
      : hoursLabel
        ? `Chưa có dữ liệu danh sách việc trên thiết bị (đã ghi ${hoursLabel} hôm nay).`
        : 'Chưa có dữ liệu danh sách việc trên thiết bị lúc này.'
    : language === 'en'
      ? unfinished.length === 0
        ? hoursLabel
          ? `No unfinished items due today (${hoursLabel} logged today).`
          : 'No unfinished items due today.'
        : hoursLabel
          ? `${unfinished.length} unfinished item(s) (${overdueCount} overdue) and ${hoursLabel} logged today.`
          : `${unfinished.length} unfinished item(s) (${overdueCount} overdue) still open today.`
      : unfinished.length === 0
        ? hoursLabel
          ? `Không còn việc nào đến hạn hôm nay (đã ghi ${hoursLabel} hôm nay).`
          : 'Không còn việc nào đến hạn hôm nay.'
        : hoursLabel
          ? `Còn ${unfinished.length} việc chưa xong (${overdueCount} quá hạn), đã ghi ${hoursLabel} hôm nay.`
          : `Còn ${unfinished.length} việc chưa xong (${overdueCount} quá hạn) trong hôm nay.`;

  const draftLines: string[] = [];
  if (hasTaskSnapshot) {
    if (language === 'en') {
      draftLines.push(`Daily wrap-up (${todayIso})`);
      if (unfinished.length > 0) {
        draftLines.push(`Open / rolling over (${unfinished.length}):`);
        for (const item of unfinished.slice(0, 5)) {
          draftLines.push(`- ${item.title}`);
        }
      } else {
        draftLines.push('All scheduled items for today are clear.');
      }
    } else {
      draftLines.push(`Tổng kết cuối ngày (${todayIso})`);
      if (unfinished.length > 0) {
        draftLines.push(`Việc còn mở / dự kiến dời (${unfinished.length}):`);
        for (const item of unfinished.slice(0, 5)) {
          draftLines.push(`- ${item.title}`);
        }
      } else {
        draftLines.push('Đã hoàn tất các việc đến hạn hôm nay.');
      }
    }
  } else if (hoursLabel || pendingTimeCount > 0) {
    draftLines.push(
      language === 'en' ? `Daily wrap-up (${todayIso})` : `Tổng kết cuối ngày (${todayIso})`,
    );
  }

  if (hoursLabel) {
    draftLines.push(
      language === 'en' ? `Logged today: ${hoursLabel}` : `Giờ công hôm nay: ${hoursLabel}`,
    );
  }
  if (pendingTimeCount > 0) {
    draftLines.push(
      language === 'en'
        ? `Pending offline time entries: ${pendingTimeCount}`
        : `Lượt ghi giờ ngoại tuyến chờ đồng bộ: ${pendingTimeCount}`,
    );
  }

  return {
    v: 1,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    timeZone,
    language,
    date: todayIso,
    tomorrow,
    savedAt,
    ai: 'local',
    tainted: false,
    counts: {
      completedToday: 0,
      completedTodosToday: 0,
      completedTasksToday: 0,
      unfinishedToday: unfinishedTodayCount,
      overdue: overdueCount,
    },
    summary,
    completedToday: [],
    unfinished: unfinished.slice(0, 15),
    tomorrowTop3,
    standupDraft: draftLines.join('\n'),
  };
}

/**
 * Extracts today's logged minutes, weekly minutes, and submittable draft entry IDs
 * from `projects.timesheet.weeklyGrid`. Running timer entries (`endedAt === null`) are excluded.
 */
export function extractTimesheetEodSummary(
  weeklyGrid: ProjectTimeWeeklyGridApiResult | null | undefined,
  todayIso: string,
): EodTimesheetSummary {
  if (!weeklyGrid) {
    return {
      todayMinutes: 0,
      weekMinutes: 0,
      draftEntryIds: [],
      todayDraftEntryIds: [],
      hasRunningTimer: false,
    };
  }
  const todayCell = weeklyGrid.dayTotals.find((d) => d.date === todayIso);
  const draftSet = new Set<string>();
  const todayDraftSet = new Set<string>();
  let foundRunning = weeklyGrid.totals.runningCount > 0;

  for (const row of weeklyGrid.rows) {
    for (const day of row.days) {
      for (const entry of day.entries) {
        if (entry.running || entry.endedAt === null) {
          foundRunning = true;
          continue;
        }
        if (entry.approvalStatus === 'draft') {
          draftSet.add(entry.id);
          if (day.date === todayIso) {
            todayDraftSet.add(entry.id);
          }
        }
      }
    }
  }

  return {
    todayMinutes: todayCell?.totalMinutes ?? 0,
    weekMinutes: weeklyGrid.totals.totalMinutes,
    draftEntryIds: Array.from(draftSet),
    todayDraftEntryIds: Array.from(todayDraftSet),
    hasRunningTimer: foundRunning,
  };
}

export function canSubmitDraftTimesheet(params: {
  draftEntryIds: readonly string[];
  isTimerRunning: boolean;
  isOfflineOrReadOnly: boolean;
  submitting?: boolean;
}): boolean {
  return (
    params.draftEntryIds.length > 0 &&
    !params.isTimerRunning &&
    !params.isOfflineOrReadOnly &&
    params.submitting !== true
  );
}

/**
 * Builds the final human-confirmed standup message for Share / Copy,
 * appending today's logged hours line when non-zero (and avoiding duplicate hours lines).
 */
export function buildStandupShareMessage(params: {
  standupDraft: string;
  todayMinutes: number;
  pendingTimeCount?: number;
  locale: Locale;
}): string {
  const base = params.standupDraft.replace(/\r\n?/g, '\n').trim();
  const lines: string[] = base ? [base] : [];
  const pendingCount = Math.max(0, Math.trunc(params.pendingTimeCount ?? 0));

  if (params.todayMinutes > 0) {
    const hoursLabel = formatHoursLabel(params.todayMinutes, params.locale);
    const hoursLine =
      params.locale === 'en'
        ? `Logged today: ${hoursLabel}`
        : `Giờ công hôm nay: ${hoursLabel}`;
    if (!base.includes(hoursLine)) {
      lines.push(hoursLine);
    }
  }
  if (pendingCount > 0) {
    const pendingLine =
      params.locale === 'en'
        ? `Pending offline time entries: ${pendingCount}`
        : `Lượt ghi giờ ngoại tuyến chờ đồng bộ: ${pendingCount}`;
    if (!base.includes(pendingLine)) {
      lines.push(pendingLine);
    }
  }
  return lines.join('\n').trim();
}

export function applyEodItemRolledOverToSnapshot(
  snapshot: CachedTeamworkEodSnapshot,
  itemId: string,
  itemKind: 'todo' | 'task',
): CachedTeamworkEodSnapshot {
  const removed = snapshot.unfinished.find((u) => u.id === itemId && u.kind === itemKind);
  if (!removed) return snapshot;
  const nextUnfinished = snapshot.unfinished.filter(
    (u) => !(u.id === itemId && u.kind === itemKind),
  );
  return {
    ...snapshot,
    counts: {
      ...snapshot.counts,
      unfinishedToday: removed.overdue
        ? snapshot.counts.unfinishedToday
        : Math.max(0, snapshot.counts.unfinishedToday - 1),
      overdue: removed.overdue
        ? Math.max(0, snapshot.counts.overdue - 1)
        : snapshot.counts.overdue,
    },
    unfinished: nextUnfinished,
  };
}

export function applyTaskDueUpdatedToMyWorkSnapshot(
  snapshot: CachedMyWorkSnapshot,
  taskId: string,
  dueIso: string,
  dueOn: string,
  todayIso: string,
): CachedMyWorkSnapshot {
  const nextGroup = computeDueGroup(dueOn, todayIso);
  return {
    ...snapshot,
    tasks: snapshot.tasks.map((task) =>
      task.id === taskId
        ? {
            ...task,
            due: dueIso,
            group: nextGroup,
            overdue: nextGroup === 'overdue',
          }
        : task,
    ),
  };
}

function readNestedCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

function normalizeEodRpcError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = code ?? readNestedCode(error);
  let kind: TeamworkErrorKind = rawKind;

  if (rawKind === 'auth' || rawKind === 'mfa') {
    kind = rawKind;
  } else if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'TODO_REVISION_CONFLICT' ||
    resolvedCode === 'TASK_REVISION_CONFLICT' ||
    resolvedCode === 'TASK_STALE_REVISION' ||
    resolvedCode === 'TASK_CHECKED_OUT' ||
    resolvedCode === 'REVISION_CONFLICT' ||
    status === 409
  ) {
    kind = 'conflict';
  } else if (resolvedCode === 'FORBIDDEN' || resolvedCode === 'VY_NOT_ALLOWED' || status === 403) {
    kind = 'forbidden';
  } else if (resolvedCode === 'TASK_NOT_FOUND' || resolvedCode === 'TODO_NOT_FOUND') {
    kind = 'not-found';
  }

  if (kind === 'auth' || kind === 'mfa') {
    onKernelError?.(error);
  }
  return { ok: false, kind, code: resolvedCode, message: message || null };
}

export async function loadDailyReviewFromServer(params: {
  client: EodWrapupClient;
  timeZone: string;
  date: string;
  language: Locale;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<DailyReviewApiResult>> {
  const endpoint = params.client.notes?.dailyReview;
  if (!endpoint) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  try {
    const value = await endpoint({
      timeZone: params.timeZone || DEFAULT_TEAMWORK_TIME_ZONE,
      date: params.date,
      language: params.language,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeEodRpcError(error, params.onKernelError);
  }
}

export async function submitDraftTimesheetOnServer(params: {
  client: EodWrapupClient;
  entryIds: readonly string[];
  timeZone: string;
  crypto: RandomBytesPort;
  onBatchSubmitted?: () => void;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TimesheetBatchSubmitApiResult>> {
  const endpoint = params.client.projects?.timesheet?.batchSubmit;
  if (!endpoint) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  if (params.entryIds.length === 0) {
    return { ok: false, kind: 'generic', code: 'NO_DRAFTS', message: null };
  }
  const safeTz = params.timeZone || DEFAULT_TEAMWORK_TIME_ZONE;
  let totalSubmitted = 0;
  const submittedIds: string[] = [];
  let submittedAt: string | null = null;
  try {
    for (let i = 0; i < params.entryIds.length; i += MAX_TIMESHEET_BATCH_SUBMIT_IDS) {
      const batch = params.entryIds.slice(i, i + MAX_TIMESHEET_BATCH_SUBMIT_IDS);
      const value = await endpoint({
        entryIds: [...batch],
        timeZone: safeTz,
        idempotencyKey: createIdempotencyKey(params.crypto),
      });
      totalSubmitted += value.submittedCount;
      submittedIds.push(...value.entryIds);
      if (value.submittedAt !== null) {
        submittedAt = value.submittedAt;
      }
      params.onBatchSubmitted?.();
    }
    return {
      ok: true,
      value: {
        submittedCount: totalSubmitted,
        entryIds: submittedIds,
        submittedAt,
      },
    };
  } catch (error) {
    return normalizeEodRpcError(error, params.onKernelError);
  }
}

export async function rolloverEodItemOnServer(params: {
  client: EodWrapupClient;
  role: string | null | undefined;
  item: Pick<CachedEodUnfinishedItem, 'id' | 'kind' | 'suggestedDueOn' | 'revision'>;
  timeZone: string;
  crypto: RandomBytesPort;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<{ dueOn: string; dueIso: string | null }>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const { item, timeZone } = params;
  if (item.kind === 'todo') {
    const todos = params.client.notes?.todos;
    if (!todos) {
      return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
    }
    const res = await rescheduleMyWorkTodo({
      client: { notes: { todos } } as Pick<LudyClient, 'notes'>,
      todoId: item.id,
      dueOn: item.suggestedDueOn,
      ...(typeof item.revision === 'number' && item.revision >= 1
        ? { expectedRevision: item.revision }
        : {}),
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
    if (!res.ok) return res;
    return { ok: true, value: { dueOn: item.suggestedDueOn, dueIso: null } };
  }

  const tasks = params.client.tasks;
  if (!tasks) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const dueIso = dueYmdToIsoDatetime(item.suggestedDueOn, timeZone);
  if (!dueIso) {
    return { ok: false, kind: 'generic', code: 'INVALID_DUE_DATE', message: null };
  }
  try {
    await tasks.update({
      id: item.id,
      due: dueIso,
      ...(typeof item.revision === 'number' && item.revision > 0
        ? { expectedRevision: item.revision }
        : {}),
      idempotencyKey: createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: { dueOn: item.suggestedDueOn, dueIso } };
  } catch (error) {
    return normalizeEodRpcError(error, params.onKernelError);
  }
}
