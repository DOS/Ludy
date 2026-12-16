// SPDX-License-Identifier: AGPL-3.0-only
// Coordinated 0ms optimistic TanStack Query cache updates, field-level concurrency tokens,
// per-task serialized write queues, and snapshot rollback for Projects (#9216).
import type {
  ProjectBoard,
  ProjectLabel,
  ProjectMilestone,
  ProjectTaskCard,
  ProjectTaskIssueType,
  ProjectTaskPriority,
  TaskChecklistStep,
} from '@ludy/kernel-contract';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { TaskStatus } from './agents.ts';
import * as apiModule from './api.ts';
import { getCurrentOrg as getHttpCurrentOrg } from './http-fetch.ts';

function liveOrpc(): unknown {
  return (apiModule as { orpc?: unknown }).orpc;
}

function liveDefaultQueryClient(): QueryClient | undefined {
  return (apiModule as { queryClient?: QueryClient }).queryClient;
}

/** Reads the live org slug across production runtime and api.ts-mocked unit tests. */
export function captureCurrentOrg(): string | null {
  const apiOrg = (apiModule as { getCurrentOrg?: () => string | null }).getCurrentOrg;
  if (typeof apiOrg === 'function') {
    return apiOrg();
  }
  return getHttpCurrentOrg();
}

export function isSameOrgContext(originOrg: string | null | undefined): boolean {
  if (originOrg === undefined) return true;
  return captureCurrentOrg() === originOrg;
}

export type OptimisticTaskField = 'priority' | 'assigneePositionId' | 'milestone' | 'due';

interface FieldBaseline {
  pendingCount: number;
  latestToken: number;
  snapshots: Map<string, Partial<ProjectTaskCard>>;
}

interface TrackerState {
  waveDepth: number;
  tokenSeq: number;
  fields: Map<string, FieldBaseline>;
  taskQueues: Map<string, Promise<void>>;
  pendingCreateIds: Set<string>;
}

const TRACKERS = new WeakMap<QueryClient, TrackerState>();

function trackerFor(client: QueryClient): TrackerState {
  let state = TRACKERS.get(client);
  if (!state) {
    state = {
      waveDepth: 0,
      tokenSeq: 0,
      fields: new Map(),
      taskQueues: new Map(),
      pendingCreateIds: new Set(),
    };
    TRACKERS.set(client, state);
  }
  return state;
}

/** Returns true while an optimistically created card still uses a client-only tempId awaiting server creation. */
export function isOptimisticTaskPending(client: QueryClient, taskId: string): boolean {
  return TRACKERS.get(client)?.pendingCreateIds.has(taskId) ?? false;
}

export function projectBoardRootKey(): QueryKey {
  const boardApi = (liveOrpc() as { projects?: { board?: { key?: () => QueryKey } } } | undefined)?.projects?.board;
  const candidate = typeof boardApi?.key === 'function' ? boardApi.key() : undefined;
  return Array.isArray(candidate) ? candidate : ['projects', 'board'];
}

export function cancelProjectBoardQueries(client: QueryClient): void {
  void client.cancelQueries({ queryKey: projectBoardRootKey() });
}

export function beginProjectBoardWave(client: QueryClient): void {
  trackerFor(client).waveDepth += 1;
}

export function endProjectBoardWave(client: QueryClient, onDrain: () => void): void {
  const state = trackerFor(client);
  state.waveDepth = Math.max(0, state.waveDepth - 1);
  if (state.waveDepth === 0) {
    onDrain();
  }
}

export function invalidateClientProjectQueries(
  client: QueryClient,
  refreshDefault: () => Promise<void>,
  originOrg?: string | null,
): void {
  if (!isSameOrgContext(originOrg)) return;
  if (client === liveDefaultQueryClient()) {
    void refreshDefault();
    return;
  }
  const orpc = liveOrpc();
  const projectsApi = (orpc as { projects?: { key?: () => QueryKey } } | undefined)?.projects;
  const tasksApi = (orpc as { tasks?: { key?: () => QueryKey } } | undefined)?.tasks;
  const projectsKey = typeof projectsApi?.key === 'function' ? projectsApi.key() : undefined;
  const tasksKey = typeof tasksApi?.key === 'function' ? tasksApi.key() : undefined;
  void client.invalidateQueries({
    queryKey: Array.isArray(projectsKey) ? projectsKey : ['projects'],
  });
  void client.invalidateQueries({
    queryKey: Array.isArray(tasksKey) ? tasksKey : ['tasks'],
  });
}

function matchingBoardEntries(
  client: QueryClient,
  opts: { projectId?: string | undefined; taskId?: string | undefined },
): Array<[QueryKey, ProjectBoard]> {
  const entries = client.getQueriesData<ProjectBoard>({ queryKey: projectBoardRootKey() });
  const matched: Array<[QueryKey, ProjectBoard]> = [];
  for (const [key, data] of entries) {
    if (!data || !Array.isArray(data.tasks)) continue;
    if (opts.projectId !== undefined && data.project?.id !== opts.projectId) continue;
    if (opts.taskId !== undefined && !data.tasks.some((item) => item.id === opts.taskId)) continue;
    matched.push([key, data]);
  }
  return matched;
}

function fieldKey(taskId: string, field: OptimisticTaskField): string {
  return `${taskId}::${field}`;
}

function extractFieldSnapshot(
  task: ProjectTaskCard,
  field: OptimisticTaskField,
): Partial<ProjectTaskCard> {
  switch (field) {
    case 'priority':
      return task.priority !== undefined ? { priority: task.priority } : {};
    case 'assigneePositionId':
      return { assigneePositionId: task.assigneePositionId };
    case 'milestone':
      return {
        ...(task.milestoneId !== undefined ? { milestoneId: task.milestoneId } : {}),
        ...(task.milestoneName !== undefined ? { milestoneName: task.milestoneName } : {}),
      };
    case 'due':
      return { due: task.due };
  }
}

function applyFieldRestore(
  task: ProjectTaskCard,
  field: OptimisticTaskField,
  saved: Partial<ProjectTaskCard>,
): ProjectTaskCard {
  if (field === 'priority') {
    if (saved.priority !== undefined) return { ...task, priority: saved.priority };
    const next: ProjectTaskCard = { ...task };
    delete next.priority;
    return next;
  }
  if (field === 'assigneePositionId') {
    return { ...task, assigneePositionId: saved.assigneePositionId ?? null };
  }
  if (field === 'due') {
    return { ...task, due: saved.due ?? null };
  }
  const next: ProjectTaskCard = { ...task };
  if ('milestoneId' in saved) next.milestoneId = saved.milestoneId ?? null;
  else delete next.milestoneId;
  if ('milestoneName' in saved) next.milestoneName = saved.milestoneName ?? null;
  else delete next.milestoneName;
  return next;
}

export interface OptimisticFieldContext {
  taskId: string;
  projectId?: string | undefined;
  field: OptimisticTaskField;
  token: number;
  originOrg: string | null;
}

/**
 * Applies a 0ms optimistic single-field patch to all cached ProjectBoard queries for the task
 * while recording a pre-wave field baseline and concurrency token for safe rollback.
 */
export function applyOptimisticTaskFieldPatch(
  client: QueryClient,
  opts: {
    taskId: string;
    projectId?: string | undefined;
    field: OptimisticTaskField;
    patch: Partial<ProjectTaskCard>;
    originOrg?: string | null | undefined;
  },
): OptimisticFieldContext {
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : captureCurrentOrg();
  const state = trackerFor(client);
  state.tokenSeq += 1;
  const token = state.tokenSeq;
  const key = fieldKey(opts.taskId, opts.field);
  let baseline = state.fields.get(key);
  if (!baseline) {
    baseline = {
      pendingCount: 0,
      latestToken: token,
      snapshots: new Map(),
    };
    state.fields.set(key, baseline);
  }
  baseline.pendingCount += 1;
  baseline.latestToken = token;

  beginProjectBoardWave(client);
  if (!isSameOrgContext(originOrg)) {
    return {
      taskId: opts.taskId,
      projectId: opts.projectId,
      field: opts.field,
      token,
      originOrg,
    };
  }

  cancelProjectBoardQueries(client);
  const entries = matchingBoardEntries(client, {
    projectId: opts.projectId,
    taskId: opts.taskId,
  });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const kHash = hashKey(queryKey);
    const existingTask = board.tasks.find((item) => item.id === opts.taskId);
    if (!existingTask) continue;
    if (!baseline.snapshots.has(kHash)) {
      baseline.snapshots.set(kHash, extractFieldSnapshot(existingTask, opts.field));
    }
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || (opts.projectId !== undefined && current.project?.id !== opts.projectId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.map((item) =>
          item.id === opts.taskId ? { ...item, ...opts.patch } : item,
        ),
      };
    });
  }

  return {
    taskId: opts.taskId,
    projectId: opts.projectId,
    field: opts.field,
    token,
    originOrg,
  };
}

/** Rolls back only the specified field if no newer mutation for `(taskId, field)` superseded it and the org matches. */
export function rollbackOptimisticTaskFieldPatch(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
): void {
  if (!ctx || !isSameOrgContext(ctx.originOrg)) return;
  const state = trackerFor(client);
  const baseline = state.fields.get(fieldKey(ctx.taskId, ctx.field));
  if (!baseline || baseline.latestToken !== ctx.token) return;

  const entries = matchingBoardEntries(client, {
    projectId: ctx.projectId,
    taskId: ctx.taskId,
  });
  for (const [queryKey] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const kHash = hashKey(queryKey);
    const saved = baseline.snapshots.get(kHash);
    if (!saved) continue;
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || (ctx.projectId !== undefined && current.project?.id !== ctx.projectId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.map((item) =>
          item.id === ctx.taskId ? applyFieldRestore(item, ctx.field, saved) : item,
        ),
      };
    });
  }
}

/** Advances pre-wave field baseline after an earlier in-flight edit commits so later sibling rollbacks keep committed state. */
export function commitOptimisticTaskFieldBaseline(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
  committedPatch: Partial<ProjectTaskCard>,
): void {
  if (!ctx || !isSameOrgContext(ctx.originOrg)) return;
  const state = trackerFor(client);
  const baseline = state.fields.get(fieldKey(ctx.taskId, ctx.field));
  if (!baseline || baseline.pendingCount <= 1) return;
  for (const [kHash, saved] of baseline.snapshots) {
    baseline.snapshots.set(kHash, { ...saved, ...committedPatch });
  }
}

export function finishOptimisticTaskFieldPatch(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
  onDrain: () => void,
): void {
  if (!ctx) return;
  const state = trackerFor(client);
  const key = fieldKey(ctx.taskId, ctx.field);
  const baseline = state.fields.get(key);
  if (baseline) {
    baseline.pendingCount = Math.max(0, baseline.pendingCount - 1);
    if (baseline.pendingCount === 0) {
      state.fields.delete(key);
    }
  }
  endProjectBoardWave(client, () => {
    if (isSameOrgContext(ctx.originOrg)) {
      onDrain();
    }
  });
}

/** Updates cached `revision` from a `tasks.update` response so chained edits never send stale revisions. */
export function updateOptimisticTaskRevision(
  client: QueryClient,
  taskId: string,
  revision: number,
  projectId?: string | undefined,
  originOrg?: string | null | undefined,
): void {
  if (!isSameOrgContext(originOrg)) return;
  const entries = matchingBoardEntries(client, { projectId, taskId });
  for (const [queryKey] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || (projectId !== undefined && current.project?.id !== projectId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.map((item) =>
          item.id === taskId ? { ...item, revision } : item,
        ),
      };
    });
  }
}

export function readLatestTaskRevision(
  client: QueryClient,
  taskId: string,
  fallbackRevision: number | undefined,
  projectId?: string | undefined,
): number | undefined {
  const entries = matchingBoardEntries(client, { projectId, taskId });
  for (const [, board] of entries) {
    const found = board.tasks.find((item) => item.id === taskId);
    if (found && typeof found.revision === 'number') {
      return found.revision;
    }
  }
  return fallbackRevision;
}

/** Serializes async RPC mutations for the same taskId while keeping optimistic cache updates at 0ms. */
export function serializeTaskMutation<T>(
  client: QueryClient,
  taskId: string,
  run: () => Promise<T>,
): Promise<T> {
  const state = trackerFor(client);
  const prev = state.taskQueues.get(taskId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  state.taskQueues.set(taskId, tail);
  void tail.then(() => {
    if (state.taskQueues.get(taskId) === tail) {
      state.taskQueues.delete(taskId);
    }
  });
  return next;
}

export interface OptimisticCreateTaskContext {
  projectId: string;
  tempId: string;
  originOrg: string | null;
}

export function applyOptimisticTaskCreate(
  client: QueryClient,
  input: {
    projectId: string;
    title: string;
    description?: string | undefined;
    assigneePositionId: string | null;
    due?: string | undefined;
    checklist?: readonly TaskChecklistStep[] | undefined;
    cycleId?: string | undefined;
    status?: TaskStatus | undefined;
    columnId?: string | undefined;
    priority?: ProjectTaskPriority | undefined;
    issueType?: ProjectTaskIssueType | undefined;
    milestoneId?: string | null | undefined;
    labelIds?: readonly string[] | undefined;
    beginWave?: boolean | undefined;
    originOrg?: string | null | undefined;
  },
): OptimisticCreateTaskContext {
  const originOrg = input.originOrg !== undefined ? input.originOrg : captureCurrentOrg();
  const tempId = crypto.randomUUID();
  if (!isSameOrgContext(originOrg)) {
    return { projectId: input.projectId, tempId, originOrg };
  }
  if (input.beginWave !== false) {
    cancelProjectBoardQueries(client);
    beginProjectBoardWave(client);
  }

  trackerFor(client).pendingCreateIds.add(tempId);
  const nowIso = new Date().toISOString();
  const entries = matchingBoardEntries(client, { projectId: input.projectId });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const milestoneName =
      input.milestoneId !== undefined && input.milestoneId !== null
        ? ((board.milestones ?? []).find((m: ProjectMilestone) => m.id === input.milestoneId)?.name ?? null)
        : null;
    const labelById = new Map((board.labels ?? []).map((l: ProjectLabel) => [l.id, l]));
    const labels = (input.labelIds ?? [])
      .map((lblId) => labelById.get(lblId))
      .filter((lbl): lbl is ProjectLabel => Boolean(lbl))
      .map((lbl) => ({ id: lbl.id, name: lbl.name, colorToken: lbl.colorToken }));

    const optimisticCard: ProjectTaskCard = {
      id: tempId,
      title: input.title,
      description: input.description ?? null,
      status: input.status ?? 'todo',
      columnId: input.columnId ?? null,
      assigneePositionId: input.assigneePositionId,
      startOn: null,
      due: input.due ?? null,
      checklist: (input.checklist ?? []).map((step) => ({ ...step })),
      tainted: false,
      checkedOut: false,
      commentCount: 0,
      createdAt: nowIso,
      addedAt: nowIso,
      cycleId: input.cycleId ?? null,
      priority: input.priority ?? 'none',
      issueType: input.issueType ?? 'task',
      milestoneId: input.milestoneId ?? null,
      milestoneName,
      labels,
      subIssueCount: 0,
      subIssueDoneCount: 0,
      attachmentCount: 0,
      openBlockerCount: 0,
      blockingCount: 0,
      customFields: [],
    };

    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || current.project?.id !== input.projectId || current.tasks.some((t) => t.id === tempId)) {
        return current;
      }
      return {
        ...current,
        tasks: [...current.tasks, optimisticCard],
        totalVisible: current.totalVisible + 1,
      };
    });
  }

  return { projectId: input.projectId, tempId, originOrg };
}

export function reconcileOptimisticTaskCreate(
  client: QueryClient,
  ctx: OptimisticCreateTaskContext | undefined,
  serverTaskId: string | undefined,
): void {
  if (!ctx || !serverTaskId || serverTaskId === ctx.tempId) return;
  trackerFor(client).pendingCreateIds.delete(ctx.tempId);
  if (!isSameOrgContext(ctx.originOrg)) return;
  const entries = matchingBoardEntries(client, { projectId: ctx.projectId });
  for (const [queryKey] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || current.project?.id !== ctx.projectId) return current;
      const hasReal = current.tasks.some((t) => t.id === serverTaskId);
      const hasTemp = current.tasks.some((t) => t.id === ctx.tempId);
      if (!hasTemp) return current;
      if (hasReal) {
        return {
          ...current,
          tasks: current.tasks.filter((t) => t.id !== ctx.tempId),
          totalVisible: Math.max(0, current.totalVisible - 1),
        };
      }
      return {
        ...current,
        tasks: current.tasks.map((t) => (t.id === ctx.tempId ? { ...t, id: serverTaskId } : t)),
      };
    });
  }
}

export function rollbackOptimisticTaskCreate(
  client: QueryClient,
  ctx: OptimisticCreateTaskContext | undefined,
): void {
  if (!ctx) return;
  trackerFor(client).pendingCreateIds.delete(ctx.tempId);
  if (!isSameOrgContext(ctx.originOrg)) return;
  const entries = matchingBoardEntries(client, { projectId: ctx.projectId });
  for (const [queryKey] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || current.project?.id !== ctx.projectId || !current.tasks.some((t) => t.id === ctx.tempId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.filter((t) => t.id !== ctx.tempId),
        totalVisible: Math.max(0, current.totalVisible - 1),
      };
    });
  }
}

export function finishOptimisticTaskCreate(
  client: QueryClient,
  ctx: OptimisticCreateTaskContext | undefined,
): void {
  if (!ctx) return;
  if (!isSameOrgContext(ctx.originOrg)) {
    trackerFor(client).pendingCreateIds.delete(ctx.tempId);
    return;
  }
  // Keep tempId write-locked if it still remains in cache (for example when createTask settled without a server taskId).
  const stillCached = matchingBoardEntries(client, { projectId: ctx.projectId, taskId: ctx.tempId }).length > 0;
  if (!stillCached) {
    trackerFor(client).pendingCreateIds.delete(ctx.tempId);
  }
}

export interface OptimisticRemoveTaskContext {
  projectId: string;
  taskId: string;
  originOrg: string | null;
  snapshots: Array<{ queryKey: QueryKey; task: ProjectTaskCard; index: number }>;
}

export function applyOptimisticTaskRemove(
  client: QueryClient,
  opts: { projectId: string; taskId: string; beginWave?: boolean | undefined; originOrg?: string | null | undefined },
): OptimisticRemoveTaskContext {
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : captureCurrentOrg();
  if (!isSameOrgContext(originOrg)) {
    return { projectId: opts.projectId, taskId: opts.taskId, originOrg, snapshots: [] };
  }
  if (opts.beginWave !== false) {
    cancelProjectBoardQueries(client);
    beginProjectBoardWave(client);
  }

  const snapshots: OptimisticRemoveTaskContext['snapshots'] = [];
  const entries = matchingBoardEntries(client, { projectId: opts.projectId });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const index = board.tasks.findIndex((t) => t.id === opts.taskId);
    if (index === -1) continue;
    const task = board.tasks[index];
    if (!task) continue;
    snapshots.push({ queryKey, task, index });
    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || current.project?.id !== opts.projectId || !current.tasks.some((t) => t.id === opts.taskId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.filter((t) => t.id !== opts.taskId),
        totalVisible: Math.max(0, current.totalVisible - 1),
      };
    });
  }

  return { projectId: opts.projectId, taskId: opts.taskId, originOrg, snapshots };
}

export function rollbackOptimisticTaskRemove(
  client: QueryClient,
  ctx: OptimisticRemoveTaskContext | undefined,
): void {
  if (!ctx || !isSameOrgContext(ctx.originOrg)) return;
  for (const snap of ctx.snapshots) {
    if (client.getQueryData(snap.queryKey) === undefined) continue;
    client.setQueryData<ProjectBoard>(snap.queryKey, (current) => {
      if (!current || current.project?.id !== ctx.projectId || current.tasks.some((t) => t.id === ctx.taskId)) {
        return current;
      }
      const nextTasks = [...current.tasks];
      const insertAt = Math.min(Math.max(0, snap.index), nextTasks.length);
      nextTasks.splice(insertAt, 0, snap.task);
      return {
        ...current,
        tasks: nextTasks,
        totalVisible: current.totalVisible + 1,
      };
    });
  }
}
