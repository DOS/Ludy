// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, checklist/due-date helpers, offline fallback, and RPC wrappers
// for mobile Task Execution Detail Sheet (Wave 35C Slice 1, issue #10804).
// Uses existing kernel RPCs (tasks.get, tasks.update, tasks.setStatus,
// projects.task.attachmentsList, projects.task.attachmentsDelete) and works 100% with AI off.

import type { LudyClient } from '@ludy/client';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  DEFAULT_TEAMWORK_TIME_ZONE,
  addLocalDays,
  canUseTeamwork,
  classifyTeamworkError,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';
import type { CachedProjectBoardTask, CachedTaskStatus } from './projects-cache.ts';
import { setProjectTaskStatusOnServer } from './projects-model.ts';

export const TASK_DETAIL_CHECKLIST_MAX_STEPS = 50;
export const TASK_DETAIL_CHECKLIST_STEP_MAX_LEN = 300;
export const MAX_TASK_DETAIL_ATTACHMENTS = 50;

export type TaskDetailApiResult = Awaited<ReturnType<LudyClient['tasks']['get']>>;
export type TaskUpdateApiResult = Awaited<ReturnType<LudyClient['tasks']['update']>>;
export type TaskAttachmentsListApiResult = Awaited<
  ReturnType<LudyClient['projects']['task']['attachmentsList']>
>;
export type TaskAttachmentDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['task']['attachmentsDelete']>
>;

export interface TaskChecklistStepItem {
  text: string;
  done: boolean;
}

export interface TaskAttachmentItem {
  id: string;
  projectId: string;
  projectTaskId: string;
  taskId: string;
  uploadedBy: string | null;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export interface TaskDetailData {
  taskId: string;
  projectId: string;
  projectTaskId: string | null;
  taskKey: string | null;
  title: string;
  description: string | null;
  status: CachedTaskStatus;
  due: string | null;
  assigneeName: string | null;
  checklist: TaskChecklistStepItem[];
  revision: number | null;
  tainted: boolean;
  checkedOut: boolean;
  attachments: TaskAttachmentItem[];
  attachmentsLoadFailed: boolean;
  fromOfflineCache: boolean;
}

export interface TaskDetailClient {
  tasks: Pick<LudyClient['tasks'], 'get' | 'update' | 'setStatus'>;
  projects: {
    task: Pick<LudyClient['projects']['task'], 'attachmentsList' | 'attachmentsDelete'>;
  };
}

export type ChecklistStepValidationResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' | 'max_steps'; max?: number };

export type DueDateValidationResult =
  | { ok: true; ymd: string }
  | { ok: false; reason: 'invalid_format' | 'invalid_date' };

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function hasDisallowedChecklistControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateChecklistStepText(
  raw: string,
  currentCount: number,
): ChecklistStepValidationResult {
  if (currentCount >= TASK_DETAIL_CHECKLIST_MAX_STEPS) {
    return { ok: false, reason: 'max_steps', max: TASK_DETAIL_CHECKLIST_MAX_STEPS };
  }
  if (hasDisallowedChecklistControlChar(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (normalized.length > TASK_DETAIL_CHECKLIST_STEP_MAX_LEN) {
    return { ok: false, reason: 'too_long', max: TASK_DETAIL_CHECKLIST_STEP_MAX_LEN };
  }
  return { ok: true, text: normalized };
}

export function toggleChecklistStep(
  steps: readonly TaskChecklistStepItem[],
  index: number,
): TaskChecklistStepItem[] | null {
  if (!Number.isInteger(index) || index < 0 || index >= steps.length) return null;
  return steps.map((step, i) => (i === index ? { text: step.text, done: !step.done } : { ...step }));
}

export function appendChecklistStep(
  steps: readonly TaskChecklistStepItem[],
  rawText: string,
):
  | { ok: true; checklist: TaskChecklistStepItem[] }
  | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' | 'max_steps'; max?: number } {
  const validated = validateChecklistStepText(rawText, steps.length);
  if (!validated.ok) return validated;
  return {
    ok: true,
    checklist: [...steps.map((s) => ({ text: s.text, done: s.done })), { text: validated.text, done: false }],
  };
}

export function countChecklistProgress(steps: readonly TaskChecklistStepItem[]): {
  done: number;
  total: number;
} {
  let done = 0;
  for (const step of steps) {
    if (step.done) done += 1;
  }
  return { done, total: steps.length };
}

export function computeQuickDueDates(todayIso: string): {
  today: string;
  tomorrow: string;
  plus7: string;
} {
  return {
    today: todayIso,
    tomorrow: addLocalDays(todayIso, 1),
    plus7: addLocalDays(todayIso, 7),
  };
}

export function validateDueDateYmd(raw: string): DueDateValidationResult {
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) {
    return { ok: false, reason: 'invalid_format' };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: 'invalid_date' };
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { ok: false, reason: 'invalid_date' };
  }
  return { ok: true, ymd: trimmed };
}

function tzOffsetMsAt(instantMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const num = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(
    num('year'),
    num('month') - 1,
    num('day'),
    num('hour'),
    num('minute'),
    num('second'),
  );
  return asUtc - instantMs;
}

/**
 * Converts a strict YYYY-MM-DD local date into an ISO 8601 UTC instant representing 23:59 in the target timezone,
 * matching web's taskDueFromDay convention for `tasks.update({ due })`.
 */
export function dueYmdToIsoDatetime(
  ymd: string,
  timeZone: string = DEFAULT_TEAMWORK_TIME_ZONE,
): string | null {
  const validated = validateDueDateYmd(ymd);
  if (!validated.ok) return null;
  const [yStr, mStr, dStr] = validated.ymd.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const safeTz = timeZone.trim() || DEFAULT_TEAMWORK_TIME_ZONE;
  const guessUtc = Date.UTC(year, month - 1, day, 23, 59, 0, 0);
  try {
    const offset1 = tzOffsetMsAt(guessUtc, safeTz);
    const refined = guessUtc - offset1;
    const offset2 = tzOffsetMsAt(refined, safeTz);
    return new Date(guessUtc - offset2).toISOString();
  } catch {
    return `${validated.ymd}T23:59:00.000Z`;
  }
}

export function extractDueYmd(
  due: string | null | undefined,
  timeZone: string = DEFAULT_TEAMWORK_TIME_ZONE,
): string | null {
  if (!due) return null;
  const trimmed = due.trim();
  if (!trimmed) return null;
  if (YMD_RE.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  const safeTz = timeZone.trim() || DEFAULT_TEAMWORK_TIME_ZONE;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(parsed);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below.
  }
  return `${String(parsed.getUTCFullYear()).padStart(4, '0')}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-${String(parsed.getUTCDate()).padStart(2, '0')}`;
}

export function buildOfflineTaskDetail(
  projectId: string,
  cachedTask: CachedProjectBoardTask,
): TaskDetailData {
  return {
    taskId: cachedTask.id,
    projectId,
    projectTaskId: cachedTask.projectTaskId ?? null,
    taskKey: cachedTask.taskKey,
    title: cachedTask.title,
    description: null,
    status: cachedTask.status,
    due: cachedTask.due,
    assigneeName: cachedTask.assigneeName,
    checklist: [],
    revision: null,
    tainted: cachedTask.tainted,
    checkedOut: false,
    attachments: [],
    attachmentsLoadFailed: false,
    fromOfflineCache: true,
  };
}

function readNestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

export function normalizeTaskDetailRpcError(
  error: unknown,
  options?: { onKernelError?: (err: unknown) => void },
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = code ?? readNestedErrorCode(error);

  let kind: TeamworkErrorKind = rawKind;
  if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'TASK_STALE_REVISION' ||
    resolvedCode === 'TASK_CHECKED_OUT' ||
    resolvedCode === 'CONFLICT' ||
    status === 409
  ) {
    kind = 'conflict';
  } else if (
    resolvedCode === 'PROJECT_NOT_FOUND' ||
    resolvedCode === 'TASK_NOT_FOUND' ||
    resolvedCode === 'PROJECT_ATTACHMENT_NOT_FOUND' ||
    resolvedCode === 'NOT_FOUND' ||
    status === 404
  ) {
    kind = 'not-found';
  }

  if (kind === 'auth' || kind === 'mfa') {
    options?.onKernelError?.(error);
  }
  return {
    ok: false,
    kind,
    code: resolvedCode,
    message: message || null,
  };
}

function mapAttachmentList(
  result: TaskAttachmentsListApiResult,
): TaskAttachmentItem[] {
  return result.attachments.slice(0, MAX_TASK_DETAIL_ATTACHMENTS).map((att) => ({
    id: att.id,
    projectId: att.projectId,
    projectTaskId: att.projectTaskId,
    taskId: att.taskId,
    uploadedBy: att.uploadedBy,
    filename: att.filename,
    contentType: att.contentType,
    sizeBytes: att.sizeBytes,
    sha256: att.sha256,
    createdAt: att.createdAt,
  }));
}

export async function loadTaskDetailFromServer(params: {
  client: TaskDetailClient;
  role: string | null | undefined;
  projectId: string;
  taskId: string;
  cachedTask?: CachedProjectBoardTask | null;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskDetailData>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const [taskRes, attRes] = await Promise.allSettled([
    params.client.tasks.get({ id: params.taskId }),
    params.client.projects.task.attachmentsList({
      projectId: params.projectId,
      taskId: params.taskId,
    }),
  ]);

  if (taskRes.status === 'rejected') {
    return normalizeTaskDetailRpcError(
      taskRes.reason,
      params.onKernelError ? { onKernelError: params.onKernelError } : undefined,
    );
  }

  const detail = taskRes.value;
  let attachments: TaskAttachmentItem[] = [];
  let attachmentsLoadFailed = false;
  let resolvedProjectTaskId: string | null = params.cachedTask?.projectTaskId ?? null;

  if (attRes.status === 'fulfilled') {
    resolvedProjectTaskId = attRes.value.projectTaskId || resolvedProjectTaskId;
    attachments = mapAttachmentList(attRes.value);
  } else {
    const attErr = normalizeTaskDetailRpcError(
      attRes.reason,
      params.onKernelError ? { onKernelError: params.onKernelError } : undefined,
    );
    if (attErr.kind === 'auth' || attErr.kind === 'mfa') {
      return attErr;
    }
    attachmentsLoadFailed = true;
  }

  const checklist: TaskChecklistStepItem[] = detail.task.checklist
    .slice(0, TASK_DETAIL_CHECKLIST_MAX_STEPS)
    .map((step) => ({ text: step.text, done: step.done }));

  return {
    ok: true,
    value: {
      taskId: detail.task.id,
      projectId: params.projectId,
      projectTaskId: resolvedProjectTaskId,
      taskKey: params.cachedTask?.taskKey ?? null,
      title: detail.task.title,
      description: detail.task.description ?? null,
      status: detail.task.status,
      due: detail.task.due ?? null,
      assigneeName: params.cachedTask?.assigneeName ?? null,
      checklist,
      revision: typeof detail.task.revision === 'number' ? detail.task.revision : null,
      tainted: detail.task.tainted,
      checkedOut: detail.task.checkedOut,
      attachments,
      attachmentsLoadFailed,
      fromOfflineCache: false,
    },
  };
}

export async function loadTaskAttachmentsFromServer(params: {
  client: Pick<TaskDetailClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  taskId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<
  TeamworkActionOutcome<{ projectTaskId: string; attachments: TaskAttachmentItem[] }>
> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const res = await params.client.projects.task.attachmentsList({
      projectId: params.projectId,
      taskId: params.taskId,
    });
    return {
      ok: true,
      value: {
        projectTaskId: res.projectTaskId,
        attachments: mapAttachmentList(res),
      },
    };
  } catch (error) {
    return normalizeTaskDetailRpcError(error, params.onKernelError ? { onKernelError: params.onKernelError } : undefined);
  }
}

export async function updateTaskChecklistOnServer(params: {
  client: Pick<TaskDetailClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  checklist: readonly TaskChecklistStepItem[];
  expectedRevision?: number | null;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskUpdateApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  if (params.checklist.length > TASK_DETAIL_CHECKLIST_MAX_STEPS) {
    return { ok: false, kind: 'generic', code: 'CHECKLIST_MAX_STEPS', message: null };
  }
  const cleanChecklist: TaskChecklistStepItem[] = [];
  for (const step of params.checklist) {
    const validated = validateChecklistStepText(step.text, cleanChecklist.length);
    if (!validated.ok) {
      return { ok: false, kind: 'generic', code: 'INVALID_CHECKLIST_STEP', message: null };
    }
    cleanChecklist.push({ text: validated.text, done: step.done === true });
  }

  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.tasks.update({
      id: params.taskId,
      checklist: cleanChecklist,
      ...(typeof params.expectedRevision === 'number' && params.expectedRevision > 0
        ? { expectedRevision: params.expectedRevision }
        : {}),
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeTaskDetailRpcError(error, params.onKernelError ? { onKernelError: params.onKernelError } : undefined);
  }
}

export async function updateTaskDueOnServer(params: {
  client: Pick<TaskDetailClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  dueIso: string | null;
  expectedRevision?: number | null;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskUpdateApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.tasks.update({
      id: params.taskId,
      due: params.dueIso,
      ...(typeof params.expectedRevision === 'number' && params.expectedRevision > 0
        ? { expectedRevision: params.expectedRevision }
        : {}),
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeTaskDetailRpcError(error, params.onKernelError ? { onKernelError: params.onKernelError } : undefined);
  }
}

export async function updateTaskStatusFromDetailOnServer(params: {
  client: Pick<TaskDetailClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  status: CachedTaskStatus;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}) {
  return setProjectTaskStatusOnServer({
    client: {
      tasks: {
        get: params.client.tasks.get,
        setStatus: params.client.tasks.setStatus,
        comment: async () => {
          throw new Error('unused');
        },
      },
    },
    role: params.role,
    taskId: params.taskId,
    status: params.status,
    crypto: params.crypto,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
  });
}

export async function deleteTaskAttachmentOnServer(params: {
  client: Pick<TaskDetailClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  attachmentId: string;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskAttachmentDeleteApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.projects.task.attachmentsDelete({
      projectId: params.projectId,
      attachmentId: params.attachmentId,
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeTaskDetailRpcError(error, params.onKernelError ? { onKernelError: params.onKernelError } : undefined);
  }
}
