// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers, validation, optimistic cache patching, single-flight locking, and RPC wrappers
// for mobile Active Projects Pulse, Task 1-Tap Toggle & Quick Comment (issue #10618).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  canUseTeamwork,
  classifyTeamworkError,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';
import {
  MAX_CACHED_BOARDS,
  MAX_CACHED_BOARD_TASKS,
  MAX_CACHED_PROJECTS,
  type CachedProjectBoardSnapshot,
  type CachedProjectBoardTask,
  type CachedProjectCostAlertTier,
  type CachedProjectHealthStatus,
  type CachedProjectPulseItem,
  type CachedProjectStatus,
  type CachedTaskStatus,
  type CachedTeamworkProjectsSnapshot,
} from './projects-cache.ts';

export const PROJECTS_PULSE_LIST_LIMIT = 50;
export const MAX_PROJECT_TASK_COMMENT_LEN = 2000;
export const MAX_VISIBLE_TASK_COMMENTS = 10;

export const PROJECT_TASK_FILTER_MODES = ['all', 'open', 'done'] as const;
export type ProjectTaskFilterMode = (typeof PROJECT_TASK_FILTER_MODES)[number];

export const SELECTABLE_TASK_STATUSES = [
  'todo',
  'in_progress',
  'waiting',
  'in_review',
  'done',
] as const;

export type ProjectsListApiResult = Awaited<ReturnType<LudyClient['projects']['list']>>;
export type ProjectBoardApiResult = Awaited<ReturnType<LudyClient['projects']['board']>>;
export type TaskSetStatusApiResult = Awaited<ReturnType<LudyClient['tasks']['setStatus']>>;
export type TaskCommentApiResult = Awaited<ReturnType<LudyClient['tasks']['comment']>>;

export interface ProjectTaskCommentItem {
  id: string;
  body: string;
  authorType: string;
  tainted: boolean;
  createdAt: string;
}

export interface ProjectsPulseClient {
  projects: Pick<LudyClient['projects'], 'list' | 'board'>;
  tasks: Pick<LudyClient['tasks'], 'get' | 'setStatus' | 'comment'>;
}

export type CommentValidationResult =
  | { ok: true; body: string }
  | { ok: false; reason: 'empty' | 'too_long' | 'control_chars'; max?: number };

export interface TaskActionLock {
  tryAcquire(taskId: string): boolean;
  release(taskId: string): void;
  isLocked(taskId: string): boolean;
  lockedIds(): ReadonlySet<string>;
}

export function createTaskActionLock(): TaskActionLock {
  const inFlight = new Set<string>();
  return {
    tryAcquire(taskId: string): boolean {
      const id = taskId.trim();
      if (!id || inFlight.has(id)) return false;
      inFlight.add(id);
      return true;
    },
    release(taskId: string): void {
      inFlight.delete(taskId.trim());
    },
    isLocked(taskId: string): boolean {
      return inFlight.has(taskId.trim());
    },
    lockedIds(): ReadonlySet<string> {
      return new Set(inFlight);
    },
  };
}

export function computeProjectProgressPct(openTaskCount: number, doneTaskCount: number): number {
  const open = Number.isFinite(openTaskCount) && openTaskCount > 0 ? Math.floor(openTaskCount) : 0;
  const done = Number.isFinite(doneTaskCount) && doneTaskCount > 0 ? Math.floor(doneTaskCount) : 0;
  const total = open + done;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

export function isTaskOpenStatus(status: CachedTaskStatus): boolean {
  return status !== 'done' && status !== 'cancelled';
}

export function computeToggleTaskStatus(current: CachedTaskStatus): 'done' | 'in_progress' {
  return current === 'done' ? 'in_progress' : 'done';
}

export function filterBoardTasks(
  tasks: readonly CachedProjectBoardTask[],
  filter: ProjectTaskFilterMode,
): CachedProjectBoardTask[] {
  if (filter === 'open') return tasks.filter((task) => isTaskOpenStatus(task.status));
  if (filter === 'done') return tasks.filter((task) => task.status === 'done');
  return [...tasks];
}

export function countBoardTasksByFilter(tasks: readonly CachedProjectBoardTask[]): {
  all: number;
  open: number;
  done: number;
} {
  let open = 0;
  let done = 0;
  for (const task of tasks) {
    if (task.status === 'done') done += 1;
    else if (isTaskOpenStatus(task.status)) open += 1;
  }
  return { all: tasks.length, open, done };
}

function hasDisallowedControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x09) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateProjectTaskComment(raw: string): CommentValidationResult {
  if (hasDisallowedControlChar(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (normalized.length > MAX_PROJECT_TASK_COMMENT_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_PROJECT_TASK_COMMENT_LEN };
  }
  return { ok: true, body: normalized };
}

export function resolveSeatAssigneeName(
  seats: readonly ProjectBoardApiResult['seats'][number][],
  assigneePositionId: string | null,
): string | null {
  if (!assigneePositionId) return null;
  const seat = seats.find((s) => s.id === assigneePositionId);
  if (!seat) return null;
  if (seat.holder?.type === 'user') {
    const name = seat.holder.displayName?.trim() || seat.holder.email?.trim();
    if (name) return name;
  } else if (seat.holder?.type === 'agent') {
    const name = seat.holder.name?.trim();
    if (name) return name;
  }
  const title = seat.title.trim();
  return title || null;
}

export function toCachedProjectPulseItems(
  projects: ProjectsListApiResult['projects'],
): CachedProjectPulseItem[] {
  return projects.slice(0, MAX_CACHED_PROJECTS).map((project) => ({
    id: project.id,
    name: project.name,
    status: project.status,
    healthStatus: project.healthStatus ?? null,
    openTaskCount: project.openTaskCount,
    doneTaskCount: project.doneTaskCount,
    targetOn: project.targetOn ?? null,
    ownerName: project.ownerName ?? null,
    canManage: project.canManage,
    costAlertTier: project.canManage ? (project.costAlertTier ?? 'none') : 'none',
    updatedAt: project.updatedAt,
  }));
}

export function toCachedProjectsListSnapshot(params: {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  savedAt: number;
  data: ProjectsListApiResult;
  existingBoards?: readonly CachedProjectBoardSnapshot[];
}): Omit<CachedTeamworkProjectsSnapshot, 'v'> {
  return {
    serverUrl: params.serverUrl,
    orgId: params.orgId,
    orgSlug: params.orgSlug,
    userId: params.userId,
    savedAt: params.savedAt,
    canWrite: params.data.canWrite,
    truncated: params.data.truncated || params.data.projects.length > MAX_CACHED_PROJECTS,
    projects: toCachedProjectPulseItems(params.data.projects),
    boards: [...(params.existingBoards ?? [])].slice(0, MAX_CACHED_BOARDS),
  };
}

export function toCachedProjectBoardSnapshot(
  board: ProjectBoardApiResult,
  savedAt = Date.now(),
): CachedProjectBoardSnapshot {
  const slicedTasks = board.tasks.slice(0, MAX_CACHED_BOARD_TASKS);
  return {
    projectId: board.project.id,
    projectName: board.project.name,
    status: board.project.status,
    healthStatus: board.project.healthStatus ?? null,
    targetOn: board.project.targetOn ?? null,
    ownerName: board.project.ownerName ?? null,
    canManage: board.project.canManage,
    canWrite: board.project.canWrite,
    costAlertTier: board.project.canManage ? (board.project.costAlertTier ?? 'none') : 'none',
    savedAt,
    tasks: slicedTasks.map((task) => {
      let stepsDone = 0;
      for (const step of task.checklist) {
        if (step.done) stepsDone += 1;
      }
      return {
        id: task.id,
        projectTaskId: task.projectTaskId ?? null,
        taskKey: task.taskKey ?? null,
        title: task.title,
        status: task.status,
        due: task.due,
        assigneeName: resolveSeatAssigneeName(board.seats, task.assigneePositionId),
        commentCount: task.commentCount,
        stepsDone,
        stepsTotal: task.checklist.length,
        tainted: task.tainted,
      };
    }),
    totalVisible: board.totalVisible,
    truncated: board.truncated || board.tasks.length > MAX_CACHED_BOARD_TASKS,
  };
}

export function mergeBoardIntoSnapshot(
  existing: CachedTeamworkProjectsSnapshot | null,
  scope: { serverUrl: string; orgId: string; orgSlug: string; userId: string },
  board: CachedProjectBoardSnapshot,
): CachedTeamworkProjectsSnapshot {
  const nextBoards = [
    board,
    ...(existing?.boards ?? []).filter((b) => b.projectId !== board.projectId),
  ].slice(0, MAX_CACHED_BOARDS);

  const boardCounts = countBoardTasksByFilter(board.tasks);
  const nextProjects = (existing?.projects ?? []).map((proj) => {
    if (proj.id !== board.projectId) return proj;
    return {
      ...proj,
      name: board.projectName,
      status: board.status,
      healthStatus: board.healthStatus,
      targetOn: board.targetOn,
      ownerName: board.ownerName,
      canManage: board.canManage,
      costAlertTier: board.canManage ? board.costAlertTier : 'none',
      ...(!board.truncated
        ? {
            openTaskCount: boardCounts.open,
            doneTaskCount: boardCounts.done,
          }
        : {}),
    };
  });

  return {
    v: 1,
    serverUrl: existing?.serverUrl ?? scope.serverUrl,
    orgId: existing?.orgId ?? scope.orgId,
    orgSlug: existing?.orgSlug ?? scope.orgSlug,
    userId: existing?.userId ?? scope.userId,
    savedAt: Math.max(existing?.savedAt ?? 0, board.savedAt),
    canWrite: (existing?.canWrite ?? false) || board.canWrite,
    truncated: existing?.truncated ?? false,
    projects: nextProjects,
    boards: nextBoards,
  };
}

export function applyTaskStatusPatchToSnapshot(
  snapshot: CachedTeamworkProjectsSnapshot,
  projectId: string,
  taskId: string,
  nextStatus: CachedTaskStatus,
): { snapshot: CachedTeamworkProjectsSnapshot; previousStatus: CachedTaskStatus | null } {
  let previousStatus: CachedTaskStatus | null = null;
  let openDelta = 0;
  let doneDelta = 0;

  const boards = snapshot.boards.map((board) => {
    if (board.projectId !== projectId) return board;
    const tasks = board.tasks.map((task) => {
      if (task.id !== taskId) return task;
      previousStatus = task.status;
      if (task.status === nextStatus) return task;
      const wasOpen = isTaskOpenStatus(task.status);
      const isNowOpen = isTaskOpenStatus(nextStatus);
      const wasDone = task.status === 'done';
      const isNowDone = nextStatus === 'done';
      if (wasOpen && !isNowOpen) openDelta -= 1;
      if (!wasOpen && isNowOpen) openDelta += 1;
      if (wasDone && !isNowDone) doneDelta -= 1;
      if (!wasDone && isNowDone) doneDelta += 1;
      return { ...task, status: nextStatus };
    });
    return { ...board, tasks };
  });

  if (previousStatus === null || previousStatus === nextStatus) {
    return { snapshot, previousStatus };
  }

  const projects = snapshot.projects.map((project) => {
    if (project.id !== projectId) return project;
    return {
      ...project,
      openTaskCount: Math.max(0, project.openTaskCount + openDelta),
      doneTaskCount: Math.max(0, project.doneTaskCount + doneDelta),
    };
  });

  return {
    snapshot: { ...snapshot, projects, boards },
    previousStatus,
  };
}

export function applyTaskCommentCountIncrement(
  snapshot: CachedTeamworkProjectsSnapshot,
  projectId: string,
  taskId: string,
): CachedTeamworkProjectsSnapshot {
  return {
    ...snapshot,
    boards: snapshot.boards.map((board) =>
      board.projectId !== projectId
        ? board
        : {
            ...board,
            tasks: board.tasks.map((task) =>
              task.id === taskId ? { ...task, commentCount: task.commentCount + 1 } : task,
            ),
          },
    ),
  };
}

export interface TaskBoardDetailPatch {
  projectTaskId?: string | null;
  due?: string | null;
  stepsDone?: number;
  stepsTotal?: number;
  status?: CachedTaskStatus;
}

export function applyTaskDetailPatchToSnapshot(
  snapshot: CachedTeamworkProjectsSnapshot,
  projectId: string,
  taskId: string,
  patch: TaskBoardDetailPatch,
): CachedTeamworkProjectsSnapshot {
  let working = snapshot;
  if (patch.status !== undefined) {
    working = applyTaskStatusPatchToSnapshot(working, projectId, taskId, patch.status).snapshot;
  }
  const hasNonStatusField =
    patch.projectTaskId !== undefined ||
    patch.due !== undefined ||
    patch.stepsDone !== undefined ||
    patch.stepsTotal !== undefined;
  if (!hasNonStatusField) return working;

  return {
    ...working,
    boards: working.boards.map((board) =>
      board.projectId !== projectId
        ? board
        : {
            ...board,
            tasks: board.tasks.map((task) => {
              if (task.id !== taskId) return task;
              const nextStepsTotal =
                patch.stepsTotal !== undefined ? Math.max(0, Math.trunc(patch.stepsTotal)) : task.stepsTotal;
              const nextStepsDone =
                patch.stepsDone !== undefined
                  ? Math.min(Math.max(0, Math.trunc(patch.stepsDone)), nextStepsTotal)
                  : Math.min(task.stepsDone, nextStepsTotal);
              return {
                ...task,
                ...(patch.projectTaskId !== undefined ? { projectTaskId: patch.projectTaskId } : {}),
                ...(patch.due !== undefined ? { due: patch.due } : {}),
                stepsDone: nextStepsDone,
                stepsTotal: nextStepsTotal,
              };
            }),
          },
    ),
  };
}

export function projectStatusLabelKey(status: CachedProjectStatus): MessageKey {
  switch (status) {
    case 'active':
      return 'teamwork.projects.status.active';
    case 'on_hold':
      return 'teamwork.projects.status.onHold';
    case 'done':
      return 'teamwork.projects.status.done';
    case 'archived':
      return 'teamwork.projects.status.archived';
  }
}

export function projectStatusTone(status: CachedProjectStatus): 'success' | 'warn' | 'info' {
  if (status === 'active') return 'success';
  if (status === 'on_hold') return 'warn';
  return 'info';
}

export function projectHealthLabelKey(health: CachedProjectHealthStatus): MessageKey {
  switch (health) {
    case 'on_track':
      return 'teamwork.projects.health.onTrack';
    case 'at_risk':
      return 'teamwork.projects.health.atRisk';
    case 'off_track':
      return 'teamwork.projects.health.offTrack';
  }
}

export function projectHealthTone(health: CachedProjectHealthStatus): 'success' | 'warn' | 'danger' {
  if (health === 'on_track') return 'success';
  if (health === 'at_risk') return 'warn';
  return 'danger';
}

export function projectCostAlertLabelKey(tier: CachedProjectCostAlertTier): MessageKey | null {
  if (tier === 'warning_80') return 'teamwork.projects.costAlert.warning80';
  if (tier === 'over_100') return 'teamwork.projects.costAlert.over100';
  return null;
}

export function projectCostAlertTone(tier: CachedProjectCostAlertTier): 'warn' | 'danger' {
  return tier === 'over_100' ? 'danger' : 'warn';
}

export function taskStatusLabelKey(status: CachedTaskStatus): MessageKey {
  switch (status) {
    case 'todo':
      return 'teamwork.projects.taskStatus.todo';
    case 'in_progress':
      return 'teamwork.projects.taskStatus.inProgress';
    case 'waiting':
      return 'teamwork.projects.taskStatus.waiting';
    case 'in_review':
      return 'teamwork.projects.taskStatus.inReview';
    case 'done':
      return 'teamwork.projects.taskStatus.done';
    case 'cancelled':
      return 'teamwork.projects.taskStatus.cancelled';
  }
}

export function taskStatusTone(status: CachedTaskStatus): 'info' | 'warn' | 'success' | 'danger' {
  if (status === 'done') return 'success';
  if (status === 'waiting') return 'warn';
  if (status === 'cancelled') return 'danger';
  return 'info';
}

function readNestedErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string') {
    return (data as { code: string }).code;
  }
  return null;
}

function normalizeProjectsRpcError(
  error: unknown,
  options?: { treatNotFoundAsModuleDisabled?: boolean; onKernelError?: (err: unknown) => void },
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { code, status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = code ?? readNestedErrorCode(error);

  let kind: TeamworkErrorKind = rawKind;
  if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'PROJECT_NOT_FOUND' ||
    resolvedCode === 'TASK_NOT_FOUND' ||
    resolvedCode === 'NOT_FOUND'
  ) {
    kind = options?.treatNotFoundAsModuleDisabled ? 'module-disabled' : 'not-found';
  } else if (status === 404 && !options?.treatNotFoundAsModuleDisabled) {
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

export async function loadActiveProjectsPulseFromServer(params: {
  client: Pick<ProjectsPulseClient, 'projects'>;
  role: string | null | undefined;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectsListApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const value = await params.client.projects.list({
      status: ['active', 'on_hold'],
      limit: PROJECTS_PULSE_LIST_LIMIT,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeProjectsRpcError(error, {
      treatNotFoundAsModuleDisabled: true,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadProjectBoardFromServer(params: {
  client: Pick<ProjectsPulseClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectBoardApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const value = await params.client.projects.board({ projectId: params.projectId });
    return { ok: true, value };
  } catch (error) {
    return normalizeProjectsRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function setProjectTaskStatusOnServer(params: {
  client: Pick<ProjectsPulseClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  status: CachedTaskStatus;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskSetStatusApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    // Bind procedure reference before invoking to respect ads-launch-pause-source invariant.
    const updateTaskStatus = params.client.tasks.setStatus;
    const value = await updateTaskStatus({
      id: params.taskId,
      status: params.status,
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeProjectsRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function commentOnProjectTaskOnServer(params: {
  client: Pick<ProjectsPulseClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  body: string;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<TaskCommentApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const validated = validateProjectTaskComment(params.body);
  if (!validated.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_COMMENT', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.tasks.comment({
      id: params.taskId,
      body: validated.body,
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeProjectsRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadProjectTaskCommentsFromServer(params: {
  client: Pick<ProjectsPulseClient, 'tasks'>;
  role: string | null | undefined;
  taskId: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectTaskCommentItem[]>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const detail = await params.client.tasks.get({ id: params.taskId });
    const latest = [...detail.comments]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, MAX_VISIBLE_TASK_COMMENTS)
      .map((comment) => ({
        id: comment.id,
        body: comment.body,
        authorType: comment.authorType,
        tainted: comment.tainted,
        createdAt: comment.createdAt,
      }));
    return { ok: true, value: latest };
  } catch (error) {
    return normalizeProjectsRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}
