// SPDX-License-Identifier: AGPL-3.0-only
// Coordinated 0ms optimistic TanStack Query cache updates, field-level concurrency tokens,
// per-task serialized write queues, and snapshot rollback for Projects (#9216).
import type {
  ProjectBoard,
  ProjectBulkCustomFieldUpdateItem,
  ProjectColumn,
  ProjectCustomField,
  ProjectCustomFieldWriteValue,
  ProjectLabel,
  ProjectMilestone,
  ProjectTaskCard,
  ProjectTaskCustomFieldValue,
  ProjectTaskIssueType,
  ProjectTaskPriority,
  ProjectTimeline,
  TaskChecklistStep,
} from '@ludy/kernel-contract';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { TaskStatus } from './agents.ts';
import * as apiModule from './api.ts';
import { getCacheEpoch } from './cache-epoch.ts';
import { getCurrentOrg as getHttpCurrentOrg } from './http-fetch.ts';

function liveOrpc(): unknown {
  return (apiModule as { orpc?: unknown }).orpc;
}

function liveDefaultQueryClient(): QueryClient | undefined {
  return (apiModule as { queryClient?: QueryClient }).queryClient;
}

/** Reads the live org slug across production runtime and api.ts-mocked unit tests. */
export function captureCurrentOrg(): string | null {
  let apiOrg: (() => string | null) | undefined;
  try {
    // Partial vi.mock namespace proxies throw when reading omitted optional exports (#9331).
    apiOrg = (apiModule as { getCurrentOrg?: () => string | null }).getCurrentOrg;
  } catch {
    apiOrg = undefined;
  }
  if (typeof apiOrg === 'function') {
    return apiOrg();
  }
  return getHttpCurrentOrg();
}

export function isSameOrgContext(originOrg: string | null | undefined): boolean {
  if (originOrg === undefined) return true;
  return captureCurrentOrg() === originOrg;
}

export interface ProjectOrgEpochGuard {
  originOrg: string | null;
  originEpoch: number;
}

export function captureProjectOrgEpoch(client: QueryClient): ProjectOrgEpochGuard {
  return {
    originOrg: captureCurrentOrg(),
    originEpoch: getCacheEpoch(client),
  };
}

export function isSameProjectOrgEpoch(
  client: QueryClient,
  guard: ProjectOrgEpochGuard | undefined,
): boolean {
  if (!guard) return true;
  return isSameOrgContext(guard.originOrg) && getCacheEpoch(client) === guard.originEpoch;
}

function orgScopeKey(originOrg: string | null | undefined): string {
  const resolved = originOrg !== undefined ? originOrg : captureCurrentOrg();
  return resolved === null ? '__no_org__' : `org:${resolved}`;
}

function taskScopeKey(taskId: string, originOrg: string | null | undefined): string {
  return `${orgScopeKey(originOrg)}::${taskId}`;
}

export type OptimisticTaskField =
  | 'priority'
  | 'assigneePositionId'
  | 'milestone'
  | 'due'
  | 'storyPoints'
  | 'cycleId'
  | 'dates'
  | 'title'
  | 'issueType'
  | 'column'
  | 'labels'
  | 'customFields';

type TaskLabelItem = NonNullable<ProjectTaskCard['labels']>[number];

interface LabelBaselineSnapshot {
  existed: boolean;
  label: TaskLabelItem | null;
}

interface TimelineDatesSnapshot {
  startOn: string | null;
  due: string | null;
}

interface FieldBaseline {
  pendingCount: number;
  latestToken: number;
  snapshots: Map<string, Partial<ProjectTaskCard>>;
  timelineSnapshots?: Map<string, TimelineDatesSnapshot>;
  labelSnapshots?: Map<string, LabelBaselineSnapshot>;
  customFieldSnapshots?: Map<string, ProjectTaskCustomFieldValue | null>;
}

interface TrackedRevisionEntry {
  revision: number;
  projectId?: string | undefined;
}

interface TrackerState {
  waveDepths: Map<string, number>;
  tokenSeq: number;
  fields: Map<string, FieldBaseline>;
  taskQueues: Map<string, Promise<void>>;
  pendingCreateIds: Set<string>;
  latestRevisions: Map<string, TrackedRevisionEntry>;
  activeRemoves: Map<string, Set<OptimisticRemoveTaskContext>>;
}

const TRACKERS = new WeakMap<QueryClient, TrackerState>();

function trackerFor(client: QueryClient): TrackerState {
  let state = TRACKERS.get(client);
  if (!state) {
    state = {
      waveDepths: new Map(),
      tokenSeq: 0,
      fields: new Map(),
      taskQueues: new Map(),
      pendingCreateIds: new Set(),
      latestRevisions: new Map(),
      activeRemoves: new Map(),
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

export function projectTimelineRootKey(): QueryKey {
  const timelineApi = (liveOrpc() as { projects?: { timeline?: { key?: () => QueryKey } } } | undefined)?.projects
    ?.timeline;
  const candidate = typeof timelineApi?.key === 'function' ? timelineApi.key() : undefined;
  return Array.isArray(candidate) ? candidate : ['projects', 'timeline'];
}

export function cancelProjectBoardQueries(client: QueryClient): void {
  void client.cancelQueries({ queryKey: projectBoardRootKey() });
}

export function cancelProjectTimelineQueries(client: QueryClient): void {
  void client.cancelQueries({ queryKey: projectTimelineRootKey() });
}

export function beginProjectBoardWave(
  client: QueryClient,
  originOrg?: string | null | undefined,
): void {
  const state = trackerFor(client);
  const key = orgScopeKey(originOrg);
  state.waveDepths.set(key, (state.waveDepths.get(key) ?? 0) + 1);
}

export function endProjectBoardWave(
  client: QueryClient,
  onDrain: () => void,
  originOrg?: string | null | undefined,
): void {
  const state = trackerFor(client);
  const key = orgScopeKey(originOrg);
  const next = Math.max(0, (state.waveDepths.get(key) ?? 0) - 1);
  if (next === 0) {
    state.waveDepths.delete(key);
    onDrain();
  } else {
    state.waveDepths.set(key, next);
  }
}

export function invalidateClientProjectQueries(
  client: QueryClient,
  refreshDefault: () => Promise<void>,
  originOrg?: string | null,
  originEpoch?: number,
): void {
  if (!isSameOrgContext(originOrg)) return;
  if (originEpoch !== undefined && getCacheEpoch(client) !== originEpoch) return;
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

function matchingTimelineEntries(
  client: QueryClient,
  opts: { projectId?: string | undefined; taskId?: string | undefined },
): Array<[QueryKey, ProjectTimeline]> {
  const entries = client.getQueriesData<ProjectTimeline>({ queryKey: projectTimelineRootKey() });
  const matched: Array<[QueryKey, ProjectTimeline]> = [];
  for (const [key, data] of entries) {
    if (!data || !Array.isArray(data.tasks)) continue;
    if (opts.projectId !== undefined && data.project?.id !== opts.projectId) continue;
    if (opts.taskId !== undefined && !data.tasks.some((item) => item.id === opts.taskId)) continue;
    matched.push([key, data]);
  }
  return matched;
}

function fieldScopeKey(
  taskId: string,
  field: OptimisticTaskField,
  originOrg: string | null | undefined,
  subKey?: string | undefined,
): string {
  const base = `${taskScopeKey(taskId, originOrg)}::${field}`;
  return subKey ? `${base}::${subKey}` : base;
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
    case 'storyPoints':
      return task.storyPoints !== undefined ? { storyPoints: task.storyPoints } : {};
    case 'cycleId':
      return task.cycleId !== undefined ? { cycleId: task.cycleId } : {};
    case 'dates':
      return {
        ...(task.startOn !== undefined ? { startOn: task.startOn } : {}),
        due: task.due,
      };
    case 'title':
      return { title: task.title };
    case 'issueType':
      return task.issueType !== undefined ? { issueType: task.issueType } : {};
    case 'column':
      return {
        status: task.status,
        ...(task.columnId !== undefined ? { columnId: task.columnId } : {}),
      };
    case 'labels':
      return task.labels !== undefined ? { labels: task.labels.map((item) => ({ ...item })) } : {};
    case 'customFields':
      return task.customFields !== undefined
        ? {
            customFields: task.customFields.map((item) => ({
              ...item,
              optionKeys: item.optionKeys ? [...item.optionKeys] : null,
            })),
          }
        : {};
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
  if (field === 'storyPoints') {
    const next: ProjectTaskCard = { ...task };
    if ('storyPoints' in saved) next.storyPoints = saved.storyPoints ?? null;
    else delete next.storyPoints;
    return next;
  }
  if (field === 'cycleId') {
    const next: ProjectTaskCard = { ...task };
    if ('cycleId' in saved) next.cycleId = saved.cycleId ?? null;
    else delete next.cycleId;
    return next;
  }
  if (field === 'dates') {
    const next: ProjectTaskCard = { ...task, due: saved.due ?? null };
    if ('startOn' in saved) next.startOn = saved.startOn ?? null;
    else delete next.startOn;
    return next;
  }
  if (field === 'title') {
    return { ...task, title: saved.title ?? task.title };
  }
  if (field === 'issueType') {
    if (saved.issueType !== undefined) return { ...task, issueType: saved.issueType };
    const next: ProjectTaskCard = { ...task };
    delete next.issueType;
    return next;
  }
  if (field === 'column') {
    const next: ProjectTaskCard = { ...task, status: saved.status ?? task.status };
    if ('columnId' in saved) next.columnId = saved.columnId ?? null;
    else delete next.columnId;
    return next;
  }
  if (field === 'labels') {
    const next: ProjectTaskCard = { ...task };
    if (saved.labels !== undefined) next.labels = saved.labels.map((item) => ({ ...item }));
    else delete next.labels;
    return next;
  }
  if (field === 'customFields') {
    const next: ProjectTaskCard = { ...task };
    if (saved.customFields !== undefined) {
      next.customFields = saved.customFields.map((item) => ({
        ...item,
        optionKeys: item.optionKeys ? [...item.optionKeys] : null,
      }));
    } else {
      delete next.customFields;
    }
    return next;
  }
  const next: ProjectTaskCard = { ...task };
  if ('milestoneId' in saved) next.milestoneId = saved.milestoneId ?? null;
  else delete next.milestoneId;
  if ('milestoneName' in saved) next.milestoneName = saved.milestoneName ?? null;
  else delete next.milestoneName;
  return next;
}

function cloneCustomFieldValue(
  entry: ProjectTaskCustomFieldValue | null | undefined,
): ProjectTaskCustomFieldValue | null {
  if (!entry) return null;
  return {
    ...entry,
    optionKeys: entry.optionKeys ? [...entry.optionKeys] : null,
  };
}

export function buildOptimisticCustomFieldValue(
  field: Pick<ProjectCustomField, 'id' | 'key' | 'name' | 'fieldType' | 'showOnCard' | 'showInPortal'>,
  writeValue: ProjectCustomFieldWriteValue | null,
): ProjectTaskCustomFieldValue | null {
  if (writeValue === null) return null;
  return {
    fieldId: field.id,
    key: field.key,
    name: field.name,
    fieldType: field.fieldType,
    showOnCard: field.showOnCard,
    showInPortal: field.showInPortal,
    textValue: writeValue.textValue ?? null,
    numericValue: writeValue.numericValue ?? null,
    currencyCode: writeValue.currencyCode ?? null,
    dateValue: writeValue.dateValue ?? null,
    boolValue: writeValue.boolValue ?? null,
    optionKeys: writeValue.optionKeys ? [...writeValue.optionKeys] : null,
  };
}

function applyLabelSnapshotRestore(
  task: ProjectTaskCard,
  labelId: string,
  saved: LabelBaselineSnapshot,
): ProjectTaskCard {
  const currentLabels = task.labels ?? [];
  if (saved.existed && saved.label) {
    if (currentLabels.some((item) => item.id === labelId)) return task;
    return { ...task, labels: [...currentLabels, { ...saved.label }] };
  }
  if (!currentLabels.some((item) => item.id === labelId)) return task;
  return { ...task, labels: currentLabels.filter((item) => item.id !== labelId) };
}

function applyCustomFieldSnapshotRestore(
  task: ProjectTaskCard,
  fieldId: string,
  saved: ProjectTaskCustomFieldValue | null,
): ProjectTaskCard {
  const base = (task.customFields ?? []).filter((entry) => entry.fieldId !== fieldId);
  if (!saved) {
    return { ...task, customFields: base };
  }
  const cloned = cloneCustomFieldValue(saved);
  return { ...task, customFields: cloned ? [...base, cloned] : base };
}

export interface OptimisticFieldContext {
  taskId: string;
  projectId?: string | undefined;
  field: OptimisticTaskField;
  subKey?: string | undefined;
  token: number;
  originOrg: string | null;
  originEpoch: number;
  committedPatch?: Partial<ProjectTaskCard> | undefined;
  committedLabel?: { action: 'add' | 'remove'; label: TaskLabelItem | null } | undefined;
  committedCustomField?: ProjectTaskCustomFieldValue | null | undefined;
}

/**
 * Applies a 0ms optimistic single-field patch to all cached ProjectBoard queries (and ProjectTimeline
 * queries for `dates`) while recording a pre-wave field baseline and concurrency token for safe rollback.
 */
export function applyOptimisticTaskFieldPatch(
  client: QueryClient,
  opts: {
    taskId: string;
    projectId?: string | undefined;
    field: OptimisticTaskField;
    subKey?: string | undefined;
    patch: Partial<ProjectTaskCard>;
    beginWave?: boolean | undefined;
    cancelQueries?: boolean | undefined;
    originOrg?: string | null | undefined;
    originEpoch?: number | undefined;
  },
): OptimisticFieldContext {
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : captureCurrentOrg();
  const originEpoch = opts.originEpoch !== undefined ? opts.originEpoch : getCacheEpoch(client);
  const state = trackerFor(client);
  state.tokenSeq += 1;
  const token = state.tokenSeq;
  const key = fieldScopeKey(opts.taskId, opts.field, originOrg, opts.subKey);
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

  if (opts.beginWave !== false) {
    beginProjectBoardWave(client, originOrg);
  }
  if (!isSameOrgContext(originOrg) || getCacheEpoch(client) !== originEpoch) {
    return {
      taskId: opts.taskId,
      projectId: opts.projectId,
      field: opts.field,
      subKey: opts.subKey,
      token,
      originOrg,
      originEpoch,
      committedPatch: opts.patch,
    };
  }

  if (opts.cancelQueries !== false) {
    cancelProjectBoardQueries(client);
    if (opts.field === 'dates') {
      cancelProjectTimelineQueries(client);
    }
  }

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

  if (opts.field === 'dates') {
    if (!baseline.timelineSnapshots) {
      baseline.timelineSnapshots = new Map();
    }
    const timelineEntries = matchingTimelineEntries(client, {
      projectId: opts.projectId,
      taskId: opts.taskId,
    });
    const hasStartOn = Object.prototype.hasOwnProperty.call(opts.patch, 'startOn');
    const hasDue = Object.prototype.hasOwnProperty.call(opts.patch, 'due');
    for (const [queryKey, timeline] of timelineEntries) {
      if (client.getQueryData(queryKey) === undefined) continue;
      const kHash = hashKey(queryKey);
      const existingTask = timeline.tasks.find((item) => item.id === opts.taskId);
      if (!existingTask) continue;
      if (!baseline.timelineSnapshots.has(kHash)) {
        baseline.timelineSnapshots.set(kHash, {
          startOn: existingTask.startOn,
          due: existingTask.due,
        });
      }
      client.setQueryData<ProjectTimeline>(queryKey, (current) => {
        if (!current || (opts.projectId !== undefined && current.project?.id !== opts.projectId)) {
          return current;
        }
        return {
          ...current,
          tasks: current.tasks.map((item) =>
            item.id === opts.taskId
              ? {
                  ...item,
                  ...(hasStartOn ? { startOn: opts.patch.startOn ?? null } : {}),
                  ...(hasDue ? { due: opts.patch.due ?? null } : {}),
                }
              : item,
          ),
        };
      });
    }
  }

  return {
    taskId: opts.taskId,
    projectId: opts.projectId,
    field: opts.field,
    subKey: opts.subKey,
    token,
    originOrg,
    originEpoch,
    committedPatch: opts.patch,
  };
}

/**
 * Applies a 0ms optimistic per-label add/remove patch to all cached ProjectBoard queries
 * while keying concurrency tokens per `(taskId, labelId)` so sibling label toggles never collide.
 */
export function applyOptimisticTaskLabelPatch(
  client: QueryClient,
  opts: {
    taskId: string;
    projectId?: string | undefined;
    labelId: string;
    label?: Pick<ProjectLabel, 'id' | 'name' | 'colorToken'> | undefined;
    action: 'add' | 'remove';
    beginWave?: boolean | undefined;
    cancelQueries?: boolean | undefined;
    originOrg?: string | null | undefined;
    originEpoch?: number | undefined;
  },
): OptimisticFieldContext {
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : captureCurrentOrg();
  const originEpoch = opts.originEpoch !== undefined ? opts.originEpoch : getCacheEpoch(client);
  const state = trackerFor(client);
  state.tokenSeq += 1;
  const token = state.tokenSeq;
  const key = fieldScopeKey(opts.taskId, 'labels', originOrg, opts.labelId);
  let baseline = state.fields.get(key);
  if (!baseline) {
    baseline = {
      pendingCount: 0,
      latestToken: token,
      snapshots: new Map(),
      labelSnapshots: new Map(),
    };
    state.fields.set(key, baseline);
  }
  if (!baseline.labelSnapshots) {
    baseline.labelSnapshots = new Map();
  }
  baseline.pendingCount += 1;
  baseline.latestToken = token;

  if (opts.beginWave !== false) {
    beginProjectBoardWave(client, originOrg);
  }

  let resolvedLabel: TaskLabelItem | null = opts.label
    ? { id: opts.label.id, name: opts.label.name, colorToken: opts.label.colorToken }
    : null;

  if (!isSameOrgContext(originOrg) || getCacheEpoch(client) !== originEpoch) {
    return {
      taskId: opts.taskId,
      projectId: opts.projectId,
      field: 'labels',
      subKey: opts.labelId,
      token,
      originOrg,
      originEpoch,
      committedLabel: { action: opts.action, label: resolvedLabel },
    };
  }

  if (opts.cancelQueries !== false) {
    cancelProjectBoardQueries(client);
  }

  const entries = matchingBoardEntries(client, {
    projectId: opts.projectId,
    taskId: opts.taskId,
  });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const kHash = hashKey(queryKey);
    const existingTask = board.tasks.find((item) => item.id === opts.taskId);
    if (!existingTask) continue;
    const existingLabel = (existingTask.labels ?? []).find((item) => item.id === opts.labelId) ?? null;
    if (!baseline.labelSnapshots.has(kHash)) {
      baseline.labelSnapshots.set(kHash, {
        existed: existingLabel !== null,
        label: existingLabel ? { ...existingLabel } : null,
      });
    }
    const boardLabel = (board.labels ?? []).find((item) => item.id === opts.labelId);
    const targetLabel: TaskLabelItem | null =
      resolvedLabel ??
      (boardLabel ? { id: boardLabel.id, name: boardLabel.name, colorToken: boardLabel.colorToken } : null);
    if (!resolvedLabel && targetLabel) {
      resolvedLabel = targetLabel;
    }

    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || (opts.projectId !== undefined && current.project?.id !== opts.projectId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.map((item) => {
          if (item.id !== opts.taskId) return item;
          const labels = item.labels ?? [];
          if (opts.action === 'remove') {
            return { ...item, labels: labels.filter((lbl) => lbl.id !== opts.labelId) };
          }
          if (!targetLabel || labels.some((lbl) => lbl.id === opts.labelId)) return item;
          return { ...item, labels: [...labels, { ...targetLabel }] };
        }),
      };
    });
  }

  return {
    taskId: opts.taskId,
    projectId: opts.projectId,
    field: 'labels',
    subKey: opts.labelId,
    token,
    originOrg,
    originEpoch,
    committedLabel: { action: opts.action, label: resolvedLabel },
  };
}

/**
 * Applies a 0ms optimistic per-custom-field patch to all cached ProjectBoard queries
 * while keying concurrency tokens per `(taskId, fieldId)` so sibling custom-field edits never collide.
 */
export function applyOptimisticTaskCustomFieldPatch(
  client: QueryClient,
  opts: {
    taskId: string;
    projectId?: string | undefined;
    fieldId: string;
    field?:
      | Pick<ProjectCustomField, 'id' | 'key' | 'name' | 'fieldType' | 'showOnCard' | 'showInPortal'>
      | undefined;
    value: ProjectCustomFieldWriteValue | null;
    beginWave?: boolean | undefined;
    cancelQueries?: boolean | undefined;
    originOrg?: string | null | undefined;
    originEpoch?: number | undefined;
  },
): OptimisticFieldContext {
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : captureCurrentOrg();
  const originEpoch = opts.originEpoch !== undefined ? opts.originEpoch : getCacheEpoch(client);
  const state = trackerFor(client);
  state.tokenSeq += 1;
  const token = state.tokenSeq;
  const key = fieldScopeKey(opts.taskId, 'customFields', originOrg, opts.fieldId);
  let baseline = state.fields.get(key);
  if (!baseline) {
    baseline = {
      pendingCount: 0,
      latestToken: token,
      snapshots: new Map(),
      customFieldSnapshots: new Map(),
    };
    state.fields.set(key, baseline);
  }
  if (!baseline.customFieldSnapshots) {
    baseline.customFieldSnapshots = new Map();
  }
  baseline.pendingCount += 1;
  baseline.latestToken = token;

  if (opts.beginWave !== false) {
    beginProjectBoardWave(client, originOrg);
  }

  let resolvedValue: ProjectTaskCustomFieldValue | null = opts.field
    ? buildOptimisticCustomFieldValue(opts.field, opts.value)
    : null;

  if (!isSameOrgContext(originOrg) || getCacheEpoch(client) !== originEpoch) {
    return {
      taskId: opts.taskId,
      projectId: opts.projectId,
      field: 'customFields',
      subKey: opts.fieldId,
      token,
      originOrg,
      originEpoch,
      committedCustomField: resolvedValue,
    };
  }

  if (opts.cancelQueries !== false) {
    cancelProjectBoardQueries(client);
  }

  const entries = matchingBoardEntries(client, {
    projectId: opts.projectId,
    taskId: opts.taskId,
  });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const kHash = hashKey(queryKey);
    const existingTask = board.tasks.find((item) => item.id === opts.taskId);
    if (!existingTask) continue;
    const existingEntry = (existingTask.customFields ?? []).find((entry) => entry.fieldId === opts.fieldId) ?? null;
    if (!baseline.customFieldSnapshots.has(kHash)) {
      baseline.customFieldSnapshots.set(kHash, cloneCustomFieldValue(existingEntry));
    }
    const fieldMeta = opts.field ?? (board.customFields ?? []).find((cf) => cf.id === opts.fieldId);
    const nextEntry =
      opts.value === null
        ? null
        : fieldMeta
          ? buildOptimisticCustomFieldValue(fieldMeta, opts.value)
          : null;
    if (resolvedValue === null && nextEntry !== null) {
      resolvedValue = nextEntry;
    }

    client.setQueryData<ProjectBoard>(queryKey, (current) => {
      if (!current || (opts.projectId !== undefined && current.project?.id !== opts.projectId)) {
        return current;
      }
      return {
        ...current,
        tasks: current.tasks.map((item) => {
          if (item.id !== opts.taskId) return item;
          const base = (item.customFields ?? []).filter((entry) => entry.fieldId !== opts.fieldId);
          if (opts.value === null) {
            return { ...item, customFields: base };
          }
          const cloned = cloneCustomFieldValue(nextEntry);
          return cloned ? { ...item, customFields: [...base, cloned] } : item;
        }),
      };
    });
  }

  return {
    taskId: opts.taskId,
    projectId: opts.projectId,
    field: 'customFields',
    subKey: opts.fieldId,
    token,
    originOrg,
    originEpoch,
    committedCustomField: resolvedValue,
  };
}

/** Rolls back only the specified field if no newer mutation for `(taskId, field)` superseded it and org/epoch match. */
export function rollbackOptimisticTaskFieldPatch(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
): void {
  if (!ctx || !isSameProjectOrgEpoch(client, ctx)) return;
  const state = trackerFor(client);
  const baseline = state.fields.get(fieldScopeKey(ctx.taskId, ctx.field, ctx.originOrg, ctx.subKey));
  if (!baseline || baseline.latestToken !== ctx.token) return;

  const entries = matchingBoardEntries(client, {
    projectId: ctx.projectId,
    taskId: ctx.taskId,
  });

  if (ctx.field === 'labels' && ctx.subKey && baseline.labelSnapshots) {
    const labelId = ctx.subKey;
    for (const [queryKey] of entries) {
      if (client.getQueryData(queryKey) === undefined) continue;
      const saved = baseline.labelSnapshots.get(hashKey(queryKey));
      if (!saved) continue;
      client.setQueryData<ProjectBoard>(queryKey, (current) => {
        if (!current || (ctx.projectId !== undefined && current.project?.id !== ctx.projectId)) {
          return current;
        }
        return {
          ...current,
          tasks: current.tasks.map((item) =>
            item.id === ctx.taskId ? applyLabelSnapshotRestore(item, labelId, saved) : item,
          ),
        };
      });
    }
    const activeRemoveSet = state.activeRemoves.get(taskScopeKey(ctx.taskId, ctx.originOrg));
    if (activeRemoveSet) {
      for (const remCtx of activeRemoveSet) {
        if (ctx.projectId !== undefined && remCtx.projectId !== ctx.projectId) continue;
        for (const snap of remCtx.snapshots) {
          const saved = baseline.labelSnapshots.get(hashKey(snap.queryKey));
          if (saved) {
            snap.task = applyLabelSnapshotRestore(snap.task, labelId, saved);
          }
        }
      }
    }
    return;
  }

  if (ctx.field === 'customFields' && ctx.subKey && baseline.customFieldSnapshots) {
    const fieldId = ctx.subKey;
    for (const [queryKey] of entries) {
      if (client.getQueryData(queryKey) === undefined) continue;
      const kHash = hashKey(queryKey);
      if (!baseline.customFieldSnapshots.has(kHash)) continue;
      const saved = baseline.customFieldSnapshots.get(kHash) ?? null;
      client.setQueryData<ProjectBoard>(queryKey, (current) => {
        if (!current || (ctx.projectId !== undefined && current.project?.id !== ctx.projectId)) {
          return current;
        }
        return {
          ...current,
          tasks: current.tasks.map((item) =>
            item.id === ctx.taskId ? applyCustomFieldSnapshotRestore(item, fieldId, saved) : item,
          ),
        };
      });
    }
    const activeRemoveSet = state.activeRemoves.get(taskScopeKey(ctx.taskId, ctx.originOrg));
    if (activeRemoveSet) {
      for (const remCtx of activeRemoveSet) {
        if (ctx.projectId !== undefined && remCtx.projectId !== ctx.projectId) continue;
        for (const snap of remCtx.snapshots) {
          const kHash = hashKey(snap.queryKey);
          if (baseline.customFieldSnapshots.has(kHash)) {
            snap.task = applyCustomFieldSnapshotRestore(
              snap.task,
              fieldId,
              baseline.customFieldSnapshots.get(kHash) ?? null,
            );
          }
        }
      }
    }
    return;
  }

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

  if (ctx.field === 'dates' && baseline.timelineSnapshots) {
    const timelineEntries = matchingTimelineEntries(client, {
      projectId: ctx.projectId,
      taskId: ctx.taskId,
    });
    for (const [queryKey] of timelineEntries) {
      if (client.getQueryData(queryKey) === undefined) continue;
      const saved = baseline.timelineSnapshots.get(hashKey(queryKey));
      if (!saved) continue;
      client.setQueryData<ProjectTimeline>(queryKey, (current) => {
        if (!current || (ctx.projectId !== undefined && current.project?.id !== ctx.projectId)) {
          return current;
        }
        return {
          ...current,
          tasks: current.tasks.map((item) =>
            item.id === ctx.taskId ? { ...item, startOn: saved.startOn, due: saved.due } : item,
          ),
        };
      });
    }
  }

  // Also revert any suspended task snapshot if a concurrent removeTask hid the card from board cache.
  const activeRemoveSet = state.activeRemoves.get(taskScopeKey(ctx.taskId, ctx.originOrg));
  if (activeRemoveSet) {
    for (const remCtx of activeRemoveSet) {
      if (ctx.projectId !== undefined && remCtx.projectId !== ctx.projectId) continue;
      for (const snap of remCtx.snapshots) {
        const saved = baseline.snapshots.get(hashKey(snap.queryKey));
        if (saved) {
          snap.task = applyFieldRestore(snap.task, ctx.field, saved);
        }
      }
    }
  }
}

/** Advances pre-wave field baseline after an earlier in-flight edit commits so later sibling rollbacks keep committed state. */
export function commitOptimisticTaskFieldBaseline(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
  committedPatch?: Partial<ProjectTaskCard>,
): void {
  if (!ctx || !isSameProjectOrgEpoch(client, ctx)) return;
  const state = trackerFor(client);
  const baseline = state.fields.get(fieldScopeKey(ctx.taskId, ctx.field, ctx.originOrg, ctx.subKey));
  if (!baseline || baseline.pendingCount <= 1) return;

  if (ctx.field === 'labels' && ctx.subKey && baseline.labelSnapshots && ctx.committedLabel) {
    const { action, label } = ctx.committedLabel;
    for (const kHash of baseline.labelSnapshots.keys()) {
      baseline.labelSnapshots.set(kHash, {
        existed: action === 'add',
        label: action === 'add' && label ? { ...label } : null,
      });
    }
    return;
  }

  if (ctx.field === 'customFields' && ctx.subKey && baseline.customFieldSnapshots) {
    for (const kHash of baseline.customFieldSnapshots.keys()) {
      baseline.customFieldSnapshots.set(kHash, cloneCustomFieldValue(ctx.committedCustomField));
    }
    return;
  }

  const patchToCommit = committedPatch ?? ctx.committedPatch;
  if (!patchToCommit) return;

  for (const [kHash, saved] of baseline.snapshots) {
    baseline.snapshots.set(kHash, { ...saved, ...patchToCommit });
  }

  if (ctx.field === 'dates' && baseline.timelineSnapshots) {
    const hasStartOn = Object.prototype.hasOwnProperty.call(patchToCommit, 'startOn');
    const hasDue = Object.prototype.hasOwnProperty.call(patchToCommit, 'due');
    for (const [kHash, saved] of baseline.timelineSnapshots) {
      baseline.timelineSnapshots.set(kHash, {
        startOn: hasStartOn ? (patchToCommit.startOn ?? null) : saved.startOn,
        due: hasDue ? (patchToCommit.due ?? null) : saved.due,
      });
    }
  }
}

function decrementFieldPendingCount(client: QueryClient, ctx: OptimisticFieldContext): void {
  const state = trackerFor(client);
  const key = fieldScopeKey(ctx.taskId, ctx.field, ctx.originOrg, ctx.subKey);
  const baseline = state.fields.get(key);
  if (baseline) {
    baseline.pendingCount = Math.max(0, baseline.pendingCount - 1);
    if (baseline.pendingCount === 0) {
      state.fields.delete(key);
    }
  }
}

export function finishOptimisticTaskFieldPatch(
  client: QueryClient,
  ctx: OptimisticFieldContext | undefined,
  onDrain: () => void,
): void {
  if (!ctx) return;
  decrementFieldPendingCount(client, ctx);
  endProjectBoardWave(
    client,
    () => {
      if (isSameProjectOrgEpoch(client, ctx)) {
        onDrain();
      }
    },
    ctx.originOrg,
  );
}

export interface OptimisticBulkTaskUpdateInput {
  projectId: string;
  taskIds: readonly string[];
  columnId?: string | undefined;
  columnStatus?: TaskStatus | undefined;
  columnsCatalog?: readonly ProjectColumn[] | undefined;
  priority?: ProjectTaskPriority | undefined;
  issueType?: ProjectTaskIssueType | undefined;
  assigneePositionId?: string | null | undefined;
  milestoneId?: string | null | undefined;
  milestoneName?: string | null | undefined;
  milestonesCatalog?: readonly ProjectMilestone[] | undefined;
  cycleId?: string | null | undefined;
  addLabelIds?: readonly string[] | undefined;
  removeLabelIds?: readonly string[] | undefined;
  labelsCatalog?: readonly ProjectLabel[] | undefined;
  customFieldUpdates?: readonly ProjectBulkCustomFieldUpdateItem[] | undefined;
  customFieldsCatalog?: readonly ProjectCustomField[] | undefined;
  originOrg?: string | null | undefined;
  originEpoch?: number | undefined;
}

export interface OptimisticBulkPatchContext {
  projectId: string;
  originOrg: string | null;
  originEpoch: number;
  fieldContexts: OptimisticFieldContext[];
}

/**
 * Applies a 0ms optimistic multi-task / multi-field patch across all cached ProjectBoard queries
 * (used by swimlane/group drags and the bulk action bar) while delegating concurrency tokens and
 * per-field rollback to the shared field-baseline tracker.
 */
export function applyOptimisticBulkTaskUpdate(
  client: QueryClient,
  input: OptimisticBulkTaskUpdateInput,
): OptimisticBulkPatchContext {
  const originOrg = input.originOrg !== undefined ? input.originOrg : captureCurrentOrg();
  const originEpoch = input.originEpoch !== undefined ? input.originEpoch : getCacheEpoch(client);
  beginProjectBoardWave(client, originOrg);

  if (!isSameOrgContext(originOrg) || getCacheEpoch(client) !== originEpoch) {
    return { projectId: input.projectId, originOrg, originEpoch, fieldContexts: [] };
  }

  cancelProjectBoardQueries(client);

  const sampleBoard = matchingBoardEntries(client, { projectId: input.projectId })[0]?.[1];
  const resolvedColumnStatus: TaskStatus | undefined =
    input.columnId !== undefined
      ? (input.columnStatus ??
        input.columnsCatalog?.find((c) => c.id === input.columnId)?.taskStatus ??
        sampleBoard?.columns?.find((c) => c.id === input.columnId)?.taskStatus)
      : undefined;
  const resolvedMilestoneName: string | null | undefined =
    input.milestoneId !== undefined
      ? input.milestoneId === null
        ? null
        : (input.milestoneName ??
          input.milestonesCatalog?.find((m) => m.id === input.milestoneId)?.name ??
          sampleBoard?.milestones?.find((m) => m.id === input.milestoneId)?.name ??
          null)
      : undefined;
  const labelById = new Map<string, Pick<ProjectLabel, 'id' | 'name' | 'colorToken'>>();
  for (const lbl of sampleBoard?.labels ?? []) labelById.set(lbl.id, lbl);
  for (const lbl of input.labelsCatalog ?? []) labelById.set(lbl.id, lbl);
  const customFieldById = new Map<
    string,
    Pick<ProjectCustomField, 'id' | 'key' | 'name' | 'fieldType' | 'showOnCard' | 'showInPortal'>
  >();
  for (const cf of sampleBoard?.customFields ?? []) customFieldById.set(cf.id, cf);
  for (const cf of input.customFieldsCatalog ?? []) customFieldById.set(cf.id, cf);

  const fieldContexts: OptimisticFieldContext[] = [];
  const sharedOpts = {
    projectId: input.projectId,
    beginWave: false as const,
    cancelQueries: false as const,
    originOrg,
    originEpoch,
  };

  for (const taskId of input.taskIds) {
    if (input.columnId !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'column',
          patch: {
            columnId: input.columnId,
            ...(resolvedColumnStatus !== undefined ? { status: resolvedColumnStatus } : {}),
          },
        }),
      );
    }
    if (input.priority !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'priority',
          patch: { priority: input.priority },
        }),
      );
    }
    if (input.issueType !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'issueType',
          patch: { issueType: input.issueType },
        }),
      );
    }
    if (input.assigneePositionId !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'assigneePositionId',
          patch: { assigneePositionId: input.assigneePositionId },
        }),
      );
    }
    if (input.milestoneId !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'milestone',
          patch: {
            milestoneId: input.milestoneId,
            milestoneName: resolvedMilestoneName ?? null,
          },
        }),
      );
    }
    if (input.cycleId !== undefined) {
      fieldContexts.push(
        applyOptimisticTaskFieldPatch(client, {
          ...sharedOpts,
          taskId,
          field: 'cycleId',
          patch: { cycleId: input.cycleId },
        }),
      );
    }
    for (const labelId of input.addLabelIds ?? []) {
      fieldContexts.push(
        applyOptimisticTaskLabelPatch(client, {
          ...sharedOpts,
          taskId,
          labelId,
          label: labelById.get(labelId),
          action: 'add',
        }),
      );
    }
    for (const labelId of input.removeLabelIds ?? []) {
      fieldContexts.push(
        applyOptimisticTaskLabelPatch(client, {
          ...sharedOpts,
          taskId,
          labelId,
          label: labelById.get(labelId),
          action: 'remove',
        }),
      );
    }
    for (const cfUpdate of input.customFieldUpdates ?? []) {
      fieldContexts.push(
        applyOptimisticTaskCustomFieldPatch(client, {
          ...sharedOpts,
          taskId,
          fieldId: cfUpdate.fieldId,
          field: customFieldById.get(cfUpdate.fieldId),
          value: cfUpdate.value,
        }),
      );
    }
  }

  return { projectId: input.projectId, originOrg, originEpoch, fieldContexts };
}

export function commitOptimisticBulkPatchBaseline(
  client: QueryClient,
  ctx: OptimisticBulkPatchContext | undefined,
): void {
  if (!ctx || !isSameProjectOrgEpoch(client, ctx)) return;
  for (const fieldCtx of ctx.fieldContexts) {
    commitOptimisticTaskFieldBaseline(client, fieldCtx);
  }
}

export function rollbackOptimisticBulkPatch(
  client: QueryClient,
  ctx: OptimisticBulkPatchContext | undefined,
): void {
  if (!ctx || !isSameProjectOrgEpoch(client, ctx)) return;
  for (const fieldCtx of ctx.fieldContexts) {
    rollbackOptimisticTaskFieldPatch(client, fieldCtx);
  }
}

export function finishOptimisticBulkPatch(
  client: QueryClient,
  ctx: OptimisticBulkPatchContext | undefined,
  onDrain: () => void,
): void {
  if (!ctx) return;
  for (const fieldCtx of ctx.fieldContexts) {
    decrementFieldPendingCount(client, fieldCtx);
  }
  endProjectBoardWave(
    client,
    () => {
      if (isSameProjectOrgEpoch(client, ctx)) {
        onDrain();
      }
    },
    ctx.originOrg,
  );
}

function recordTrackedRevision(
  state: TrackerState,
  taskId: string,
  revision: number,
  projectId: string | undefined,
  originOrg: string | null,
): TrackedRevisionEntry {
  const revKey = taskScopeKey(taskId, originOrg);
  const existing = state.latestRevisions.get(revKey);
  const nextEntry: TrackedRevisionEntry = {
    revision: existing ? Math.max(existing.revision, revision) : revision,
    projectId: projectId ?? existing?.projectId,
  };
  state.latestRevisions.set(revKey, nextEntry);
  return nextEntry;
}

/** Updates cached & out-of-band `revision` from `tasks.update` so chained edits never send stale revisions even while removed. */
export function updateOptimisticTaskRevision(
  client: QueryClient,
  taskId: string,
  revision: number,
  projectId?: string | undefined,
  originOrg?: string | null | undefined,
): void {
  if (!isSameOrgContext(originOrg)) return;
  const resolvedOrg = originOrg !== undefined ? originOrg : captureCurrentOrg();
  const state = trackerFor(client);
  const { revision: nextRev } = recordTrackedRevision(state, taskId, revision, projectId, resolvedOrg);

  const activeRemoveSet = state.activeRemoves.get(taskScopeKey(taskId, resolvedOrg));
  if (activeRemoveSet) {
    for (const remCtx of activeRemoveSet) {
      if (projectId !== undefined && remCtx.projectId !== projectId) continue;
      for (const snap of remCtx.snapshots) {
        snap.task = {
          ...snap.task,
          revision: Math.max(snap.task.revision ?? 0, nextRev),
        };
      }
    }
  }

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
          item.id === taskId ? { ...item, revision: Math.max(item.revision ?? 0, nextRev) } : item,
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
  originOrg?: string | null | undefined,
): number | undefined {
  if (!isSameOrgContext(originOrg)) return fallbackRevision;
  let best = typeof fallbackRevision === 'number' ? fallbackRevision : undefined;
  const pickMax = (candidate: number | undefined) => {
    if (typeof candidate === 'number' && (best === undefined || candidate > best)) {
      best = candidate;
    }
  };

  const resolvedOrg = originOrg !== undefined ? originOrg : captureCurrentOrg();
  const tracked = TRACKERS.get(client)?.latestRevisions.get(taskScopeKey(taskId, resolvedOrg));
  if (
    tracked &&
    (projectId === undefined || tracked.projectId === undefined || tracked.projectId === projectId)
  ) {
    pickMax(tracked.revision);
  }

  const entries = matchingBoardEntries(client, { projectId, taskId });
  for (const [, board] of entries) {
    const found = board.tasks.find((item) => item.id === taskId);
    if (found) pickMax(found.revision);
  }
  return best;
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
    beginProjectBoardWave(client, originOrg);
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
  const state = trackerFor(client);
  // If createTask settled without a server taskId while the temp card is still cached, roll it back cleanly
  // rather than leaving a permanently write-locked ghost card on the board.
  if (
    isSameOrgContext(ctx.originOrg) &&
    matchingBoardEntries(client, { projectId: ctx.projectId, taskId: ctx.tempId }).length > 0
  ) {
    rollbackOptimisticTaskCreate(client, ctx);
    return;
  }
  state.pendingCreateIds.delete(ctx.tempId);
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
    beginProjectBoardWave(client, originOrg);
  }

  const state = trackerFor(client);
  const snapshots: OptimisticRemoveTaskContext['snapshots'] = [];
  const entries = matchingBoardEntries(client, { projectId: opts.projectId });

  for (const [queryKey, board] of entries) {
    if (client.getQueryData(queryKey) === undefined) continue;
    const index = board.tasks.findIndex((t) => t.id === opts.taskId);
    if (index === -1) continue;
    const task = board.tasks[index];
    if (!task) continue;
    if (typeof task.revision === 'number') {
      recordTrackedRevision(state, opts.taskId, task.revision, opts.projectId, originOrg);
    }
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

  const ctx: OptimisticRemoveTaskContext = {
    projectId: opts.projectId,
    taskId: opts.taskId,
    originOrg,
    snapshots,
  };
  if (snapshots.length > 0) {
    const scopeKey = taskScopeKey(opts.taskId, originOrg);
    let set = state.activeRemoves.get(scopeKey);
    if (!set) {
      set = new Set();
      state.activeRemoves.set(scopeKey, set);
    }
    set.add(ctx);
  }

  return ctx;
}

function unregisterActiveRemove(client: QueryClient, ctx: OptimisticRemoveTaskContext): void {
  const state = TRACKERS.get(client);
  if (!state) return;
  const scopeKey = taskScopeKey(ctx.taskId, ctx.originOrg);
  const set = state.activeRemoves.get(scopeKey);
  if (!set) return;
  set.delete(ctx);
  if (set.size === 0) {
    state.activeRemoves.delete(scopeKey);
  }
}

export function rollbackOptimisticTaskRemove(
  client: QueryClient,
  ctx: OptimisticRemoveTaskContext | undefined,
): void {
  if (!ctx) return;
  unregisterActiveRemove(client, ctx);
  if (!isSameOrgContext(ctx.originOrg)) return;
  const tracked = TRACKERS.get(client)?.latestRevisions.get(taskScopeKey(ctx.taskId, ctx.originOrg));
  const trackedRevision =
    tracked && (tracked.projectId === undefined || tracked.projectId === ctx.projectId)
      ? tracked.revision
      : undefined;
  for (const snap of ctx.snapshots) {
    if (client.getQueryData(snap.queryKey) === undefined) continue;
    const restoredTask =
      trackedRevision !== undefined &&
      (snap.task.revision === undefined || trackedRevision > snap.task.revision)
        ? { ...snap.task, revision: trackedRevision }
        : snap.task;
    client.setQueryData<ProjectBoard>(snap.queryKey, (current) => {
      if (!current || current.project?.id !== ctx.projectId || current.tasks.some((t) => t.id === ctx.taskId)) {
        return current;
      }
      const nextTasks = [...current.tasks];
      const insertAt = Math.min(Math.max(0, snap.index), nextTasks.length);
      nextTasks.splice(insertAt, 0, restoredTask);
      return {
        ...current,
        tasks: nextTasks,
        totalVisible: current.totalVisible + 1,
      };
    });
  }
}

export function finishOptimisticTaskRemove(
  client: QueryClient,
  ctx: OptimisticRemoveTaskContext | undefined,
  opts?: {
    committed?: boolean | undefined;
    projectId?: string | undefined;
    taskId?: string | undefined;
    originOrg?: string | null | undefined;
  },
): void {
  if (ctx) unregisterActiveRemove(client, ctx);
  const state = TRACKERS.get(client);
  if (!state || !opts?.committed) return;
  const taskId = opts.taskId ?? ctx?.taskId;
  if (!taskId) return;
  const originOrg = opts.originOrg !== undefined ? opts.originOrg : ctx?.originOrg;
  if (originOrg === undefined) return;
  const projectId = opts.projectId ?? ctx?.projectId;
  const revKey = taskScopeKey(taskId, originOrg);
  const tracked = state.latestRevisions.get(revKey);
  if (
    tracked &&
    !state.taskQueues.has(taskId) &&
    (projectId === undefined || tracked.projectId === undefined || tracked.projectId === projectId)
  ) {
    state.latestRevisions.delete(revKey);
  }
}
