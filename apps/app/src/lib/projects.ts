// SPDX-License-Identifier: AGPL-3.0-only
// Client-side ordering, filtering and view helpers for Projects (issue #2591, ADR-0048, plan §9 P2).
import {
  PROJECT_COLUMN_COLORS,
  PROJECT_MILESTONE_VAT_RATES,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  isGlobalPack,
  type BoardTaskStatus,
  type FilterAst,
  type LocalizationPack,
  type ProjectBoard,
  type ProjectColumn,
  type ProjectColumnColor,
  type ProjectHealthStatus,
  type ProjectLabelColorToken,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectMilestoneVatRate,
  type ProjectStatus,
  type ProjectSummary,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectTaskProjectEntry,
  type ProjectTaskRef,
  type ProjectWeeklyStatusAudience,
} from '@ludy/kernel-contract';
import { reducedRateApplies } from '@ludy/l10n-vn';
import type { ProjectIconName } from '@ludy/ui/components/project-icon';
import type { TaskStatus } from './agents.ts';
import { installedModules } from './org-modules.ts';

export { PROJECT_COLUMN_COLORS, PROJECT_TASK_ISSUE_TYPES, PROJECT_TASK_PRIORITIES };

/**
 * Returns the selectable VAT rates for a Projects invoice form on `date` (YYYY-MM-DD).
 * Global orgs keep `8%` selectable year-round because Vietnamese reduced-rate dates do not apply.
 * Vietnamese orgs see `8%` only while the reduced rate applies, or when a previously saved
 * draft/proposal already holds `8%` so users can inspect and change it.
 */
export function projectVatRateOptions(
  date: string,
  currentRate?: ProjectMilestoneVatRate | null,
  localizationPack?: LocalizationPack | null,
): ProjectMilestoneVatRate[] {
  const showReduced =
    isGlobalPack(localizationPack) || reducedRateApplies(date) || currentRate === '8%';
  return PROJECT_MILESTONE_VAT_RATES.filter((rate) => rate !== '8%' || showReduced);
}

export const COLUMN_COLOR_DOT_CLASS: Record<ProjectColumnColor, string> = {
  neutral: 'bg-muted-foreground/50',
  primary: 'bg-primary',
  warning: 'bg-warning',
  proposal: 'bg-proposal',
  success: 'bg-success',
  destructive: 'bg-destructive',
};

export const PROJECT_LABEL_TONE: Record<ProjectLabelColorToken, string> = {
  neutral: 'border-border bg-muted text-muted-foreground',
  primary: 'border-primary/30 bg-primary/10 text-primary',
  warning: 'border-warning/30 bg-warning/10 text-warning',
  proposal: 'border-proposal/30 bg-proposal/10 text-proposal',
  success: 'border-success/30 bg-success/10 text-success',
  destructive: 'border-destructive/30 bg-destructive/10 text-destructive',
  'label-red': 'border-label-red/30 bg-label-red/10 text-label-red',
  'label-orange': 'border-label-orange/30 bg-label-orange/10 text-label-orange',
  'label-yellow': 'border-label-yellow/30 bg-label-yellow/10 text-label-yellow',
  'label-green': 'border-label-green/30 bg-label-green/10 text-label-green',
  'label-teal': 'border-label-teal/30 bg-label-teal/10 text-label-teal',
  'label-blue': 'border-label-blue/30 bg-label-blue/10 text-label-blue',
  'label-purple': 'border-label-purple/30 bg-label-purple/10 text-label-purple',
  'label-pink': 'border-label-pink/30 bg-label-pink/10 text-label-pink',
};

export const PROJECT_LABEL_SWATCH: Record<ProjectLabelColorToken, string> = {
  neutral: 'bg-muted-foreground',
  primary: 'bg-primary',
  warning: 'bg-warning',
  proposal: 'bg-proposal',
  success: 'bg-success',
  destructive: 'bg-destructive',
  'label-red': 'bg-label-red',
  'label-orange': 'bg-label-orange',
  'label-yellow': 'bg-label-yellow',
  'label-green': 'bg-label-green',
  'label-teal': 'bg-label-teal',
  'label-blue': 'bg-label-blue',
  'label-purple': 'bg-label-purple',
  'label-pink': 'bg-label-pink',
};

export type NonDefaultPriority = Exclude<ProjectTaskPriority, 'none'>;
export type NonDefaultIssueType = Exclude<ProjectTaskIssueType, 'task'>;

export const PRIORITY_BADGE_VARIANT: Record<NonDefaultPriority, 'destructive' | 'warning' | 'brand' | 'outline'> = {
  urgent: 'destructive',
  high: 'warning',
  medium: 'brand',
  low: 'outline',
};

export const PRIORITY_ICON_NAME: Record<NonDefaultPriority, ProjectIconName> = {
  urgent: 'alertTriangle',
  high: 'arrowUp',
  medium: 'flag',
  low: 'arrowDown',
};

export const ISSUE_TYPE_BADGE_VARIANT: Record<NonDefaultIssueType, 'destructive' | 'brand' | 'secondary'> = {
  bug: 'destructive',
  feature: 'brand',
  improvement: 'secondary',
};

export const ISSUE_TYPE_ICON_NAME: Record<NonDefaultIssueType, ProjectIconName> = {
  bug: 'bug',
  feature: 'sparkles',
  improvement: 'trendingUp',
};

export const MILESTONE_STATUS_VARIANT: Record<ProjectMilestoneStatus, 'default' | 'success' | 'outline'> = {
  open: 'default',
  completed: 'success',
  archived: 'outline',
};

export const MILESTONE_BILLING_STATUS_VARIANT: Record<
  ProjectMilestoneBillingStatus,
  'outline' | 'brand' | 'warning' | 'success'
> = {
  none: 'outline',
  ready_for_acceptance: 'brand',
  acceptance_sent: 'warning',
  accepted: 'brand',
  invoice_proposed: 'warning',
  invoiced: 'warning',
  partially_collected: 'warning',
  collected: 'success',
};

export function normalizeStringSet(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  const left = normalizeStringSet(a);
  const right = normalizeStringSet(b);
  if (left.length !== right.length) return false;
  return left.every((val, i) => val === right[i]);
}

export const projectsInstalled = (): boolean => installedModules().includes('projects');

export const PROJECT_WEEKLY_STATUS_QUERY_PREFIX = ['projects', 'weeklyStatus'] as const;
export const PROJECT_CYCLE_SUMMARY_QUERY_PREFIX = ['projects', 'cycleSummary'] as const;

export function projectWeeklyStatusQueryKey(
  slug: string,
  projectId: string,
  language: 'vi' | 'en',
  audience: ProjectWeeklyStatusAudience = 'executive',
): readonly ['projects', 'weeklyStatus', string, string, 'vi' | 'en', ProjectWeeklyStatusAudience] {
  return [...PROJECT_WEEKLY_STATUS_QUERY_PREFIX, slug, projectId, language, audience];
}

export function projectCycleSummaryQueryKey(
  slug: string,
  projectId: string,
  cycleId: string | null,
  language: 'vi' | 'en',
): readonly ['projects', 'cycleSummary', string, string, string, 'vi' | 'en'] {
  return [...PROJECT_CYCLE_SUMMARY_QUERY_PREFIX, slug, projectId, cycleId ?? 'default', language];
}

export const PROJECT_BOARD_COLUMNS = ['todo', 'in_progress', 'waiting', 'in_review', 'done'] as const;
export const PROJECT_STATUSES = ['active', 'on_hold', 'done', 'archived'] as const;
export const PHONE_BREAKPOINT_PX = 768;

export type ProjectViewMode =
  | 'board'
  | 'list'
  | 'table'
  | 'calendar'
  | 'timeline'
  | 'comms'
  | 'time'
  | 'triage'
  | 'analytics'
  | 'portal'
  | 'proofs'
  | 'site_logs'
  | 'snags_warranty'
  | 'punch_handover'
  | 'equipment'
  | 'drawings'
  | 'subcontracts'
  | 'material-receipts'
  | 'notes'
  | 'automations';
export type ProjectStatusFilter = 'open' | ProjectStatus | 'all';

const PROJECT_VIEW_MODES = new Set<ProjectViewMode>([
  'board',
  'list',
  'table',
  'calendar',
  'timeline',
  'comms',
  'time',
  'triage',
  'analytics',
  'portal',
  'proofs',
  'site_logs',
  'snags_warranty',
  'punch_handover',
  'equipment',
  'drawings',
  'subcontracts',
  'material-receipts',
  'notes',
  'automations',
]);

export function parseProjectViewParam(value: string | null | undefined): ProjectViewMode | undefined {
  if (!value) return undefined;
  return PROJECT_VIEW_MODES.has(value as ProjectViewMode) ? (value as ProjectViewMode) : undefined;
}

export function defaultProjectView(width: number): ProjectViewMode {
  return width < PHONE_BREAKPOINT_PX ? 'list' : 'board';
}

export function boardColumns(includeCancelled: boolean): readonly TaskStatus[] {
  return includeCancelled ? [...PROJECT_BOARD_COLUMNS, 'cancelled'] : PROJECT_BOARD_COLUMNS;
}

export function compareBoardTasks(
  a: Pick<ProjectTaskCard, 'due' | 'createdAt' | 'id'>,
  b: Pick<ProjectTaskCard, 'due' | 'createdAt' | 'id'>,
): number {
  if (a.due !== b.due) {
    if (a.due === null) return 1;
    if (b.due === null) return -1;
    const diff = Date.parse(a.due) - Date.parse(b.due);
    if (diff !== 0 && !Number.isNaN(diff)) return diff;
  }
  const createdDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (createdDiff !== 0 && !Number.isNaN(createdDiff)) return createdDiff;
  return a.id.localeCompare(b.id);
}

export function sortBoardTasks<T extends Pick<ProjectTaskCard, 'due' | 'createdAt' | 'id'>>(tasks: readonly T[]): T[] {
  return tasks.toSorted(compareBoardTasks);
}

export interface TaskPlacement {
  place: 'before' | 'after';
  anchorId: string;
}

export function groupBoardTasks(tasks: readonly ProjectTaskCard[], includeCancelled: boolean): Record<TaskStatus, ProjectTaskCard[]> {
  const columns: Record<TaskStatus, ProjectTaskCard[]> = {
    todo: [],
    in_progress: [],
    waiting: [],
    in_review: [],
    done: [],
    cancelled: [],
  };
  for (const task of tasks) {
    if (task.status === 'cancelled' && !includeCancelled) continue;
    columns[task.status].push(task);
  }
  return columns;
}

export function optimisticReorderTask(
  tasks: readonly ProjectTaskCard[],
  taskId: string,
  placement: TaskPlacement,
): ProjectTaskCard[] {
  if (taskId === placement.anchorId) return [...tasks];
  const moving = tasks.find((t) => t.id === taskId);
  if (!moving) return [...tasks];
  const without = tasks.filter((t) => t.id !== taskId);
  const anchorIndex = without.findIndex((t) => t.id === placement.anchorId);
  if (anchorIndex < 0) return [...tasks];
  const insertAt = placement.place === 'before' ? anchorIndex : anchorIndex + 1;
  without.splice(insertAt, 0, moving);
  return without;
}

export function optimisticMoveTask(
  tasks: readonly ProjectTaskCard[],
  taskId: string,
  nextStatus: TaskStatus,
  placement?: TaskPlacement,
): ProjectTaskCard[] {
  const moved = tasks.map((task) => (task.id === taskId ? { ...task, status: nextStatus } : task));
  return placement ? optimisticReorderTask(moved, taskId, placement) : moved;
}

export function resolveBoardColumnId(
  columns: readonly ProjectColumn[] | undefined,
  task: Pick<ProjectTaskCard, 'status' | 'columnId'>,
): string | null {
  if (!columns || columns.length === 0 || task.status === 'cancelled') return null;
  if (task.columnId) {
    const matched = columns.find((col) => col.id === task.columnId);
    if (matched && matched.taskStatus === task.status) return matched.id;
  }
  const byStatus = columns.find((col) => col.taskStatus === task.status);
  return byStatus ? byStatus.id : null;
}

export type BoardBucket =
  | { kind: 'custom'; key: string; column: ProjectColumn; tasks: ProjectTaskCard[] }
  | { kind: 'canonical'; key: string; status: TaskStatus; tasks: ProjectTaskCard[] };

export function groupBoardTasksByColumn(
  tasks: readonly ProjectTaskCard[],
  columns: readonly ProjectColumn[] | undefined,
  includeCancelled: boolean,
): BoardBucket[] {
  if (!columns || columns.length === 0) {
    const grouped = groupBoardTasks(tasks, includeCancelled);
    return boardColumns(includeCancelled).map((status) => ({
      kind: 'canonical',
      key: status,
      status,
      tasks: grouped[status],
    }));
  }

  const byColumnId = new Map<string, ProjectTaskCard[]>();
  for (const col of columns) byColumnId.set(col.id, []);
  const unmappedByStatus = new Map<BoardTaskStatus, ProjectTaskCard[]>();
  const cancelled: ProjectTaskCard[] = [];

  for (const task of tasks) {
    if (task.status === 'cancelled') {
      if (includeCancelled) cancelled.push(task);
      continue;
    }
    const columnId = resolveBoardColumnId(columns, task);
    if (columnId) {
      byColumnId.get(columnId)?.push(task);
    } else {
      const status = task.status as BoardTaskStatus;
      const list = unmappedByStatus.get(status) ?? [];
      list.push(task);
      unmappedByStatus.set(status, list);
    }
  }

  const buckets: BoardBucket[] = columns.map((column) => ({
    kind: 'custom',
    key: column.id,
    column,
    tasks: byColumnId.get(column.id) ?? [],
  }));

  for (const status of PROJECT_BOARD_COLUMNS) {
    const list = unmappedByStatus.get(status);
    if (list && list.length > 0) {
      buckets.push({ kind: 'canonical', key: status, status, tasks: list });
    }
  }

  if (includeCancelled) {
    buckets.push({ kind: 'canonical', key: 'cancelled', status: 'cancelled', tasks: cancelled });
  }

  return buckets;
}

export function optimisticMoveColumn(
  tasks: readonly ProjectTaskCard[],
  taskId: string,
  targetColumn: Pick<ProjectColumn, 'id' | 'taskStatus'>,
  placement?: TaskPlacement,
): ProjectTaskCard[] {
  const moved = tasks.map((task) =>
    task.id === taskId ? { ...task, status: targetColumn.taskStatus, columnId: targetColumn.id } : task,
  );
  return placement ? optimisticReorderTask(moved, taskId, placement) : moved;
}

export function statusFilterIncludesCancelled(ast: FilterAst): boolean {
  return ast.all.some(
    (c) =>
      c.field === 'status' &&
      ((c.op === 'is' && c.value === 'cancelled') ||
        (c.op === 'in' && Array.isArray(c.value) && c.value.includes('cancelled'))),
  );
}

export function isTaskOverdue(task: Pick<ProjectTaskCard, 'due' | 'status'>, nowMs = Date.now()): boolean {
  if (task.due === null || task.status === 'done' || task.status === 'cancelled') return false;
  const dueMs = Date.parse(task.due);
  return !Number.isNaN(dueMs) && dueMs < nowMs;
}

export function projectCompletionPct(openTaskCount: number, doneTaskCount: number): number {
  const total = openTaskCount + doneTaskCount;
  if (total <= 0) return 0;
  return Math.round((doneTaskCount / total) * 100);
}

export function hasUnseatedTeamMembers(board: Pick<ProjectBoard, 'isTeamOrg' | 'viewerHasSeat' | 'members' | 'seats'>): boolean {
  if (!board.isTeamOrg) return false;
  if (!board.viewerHasSeat) return true;
  const seatedUserIds = new Set(
    board.seats.map((seat) => (seat.holder?.type === 'user' ? seat.holder.userId : null)).filter((id): id is string => id !== null),
  );
  return board.members.some((member) => member.role !== 'viewer' && !seatedUserIds.has(member.userId));
}

export function filterProjects<T extends Pick<ProjectSummary, 'name' | 'description' | 'ownerName'>>(
  projects: readonly T[],
  rawQuery: string,
): T[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...projects];
  return projects.filter(
    (project) =>
      project.name.toLowerCase().includes(q) ||
      (project.description ?? '').toLowerCase().includes(q) ||
      (project.ownerName ?? '').toLowerCase().includes(q),
  );
}

export function projectStatusVariant(status: ProjectStatus): 'brand' | 'warning' | 'success' | 'outline' {
  if (status === 'active') return 'brand';
  if (status === 'on_hold') return 'warning';
  if (status === 'done') return 'success';
  return 'outline';
}

export function projectHealthVariant(
  health: ProjectHealthStatus | null,
): 'success' | 'warning' | 'destructive' | 'outline' {
  if (health === 'on_track') return 'success';
  if (health === 'at_risk') return 'warning';
  if (health === 'off_track') return 'destructive';
  return 'outline';
}

export function taskStatusVariant(status: TaskStatus): 'brand' | 'success' | 'warning' | 'outline' | 'secondary' {
  if (status === 'in_progress') return 'brand';
  if (status === 'done') return 'success';
  if (status === 'waiting' || status === 'in_review') return 'warning';
  if (status === 'cancelled') return 'outline';
  return 'secondary';
}

export function taskProjectMap(entries: readonly ProjectTaskProjectEntry[]): Map<string, ProjectTaskRef> {
  return new Map(entries.map((entry) => [entry.taskId, entry.project]));
}

export function taskProjectOptions(
  projects: readonly Pick<ProjectSummary, 'id' | 'name'>[],
  entries: readonly ProjectTaskProjectEntry[],
): ProjectTaskRef[] {
  const byId = new Map<string, string>();
  for (const p of projects) {
    if (!byId.has(p.id)) byId.set(p.id, p.name);
  }
  for (const entry of entries) {
    if (!byId.has(entry.project.id)) byId.set(entry.project.id, entry.project.name);
  }
  return [...byId.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function filterTasksByProject<T extends { id: string }>(
  tasks: readonly T[],
  projectByTask: ReadonlyMap<string, ProjectTaskRef>,
  projectFilter: string,
): T[] {
  if (!projectFilter) return [...tasks];
  if (projectFilter === 'none') return tasks.filter((task) => !projectByTask.has(task.id));
  return tasks.filter((task) => projectByTask.get(task.id)?.id === projectFilter);
}

// Reuse cached board placeholder only within the same project so route transitions show the skeleton immediately (#2610).
export function boardPlaceholderForProject(previous: ProjectBoard | undefined, projectId: string): ProjectBoard | undefined {
  return previous?.project.id === projectId ? previous : undefined;
}

export interface BoardBatchState<TKey> {
  queryKey: TKey;
  pending: number;
  anySucceeded: boolean;
  rollback: ProjectBoard | undefined;
}

export interface BoardBatchEntry<TKey> {
  keyHash: string;
  state: BoardBatchState<TKey>;
}

/** Tracks optimistic rollback snapshots per serialized queryKey across queued board mutations (#2610). */
export function createBoardBatchTracker<TKey>() {
  const batches = new Map<string, BoardBatchState<TKey>>();
  let totalPending = 0;

  return {
    begin(keyHash: string, queryKey: TKey, snapshot: ProjectBoard | undefined): BoardBatchEntry<TKey> {
      let state = batches.get(keyHash);
      if (!state) {
        state = { queryKey, pending: 0, anySucceeded: false, rollback: snapshot };
        batches.set(keyHash, state);
      }
      state.pending += 1;
      totalPending += 1;
      return { keyHash, state };
    },
    markSucceeded(entry: BoardBatchEntry<TKey>): void {
      entry.state.anySucceeded = true;
    },
    // Restore the pre-batch snapshot only when the last pending call on this key failed and nothing in the batch succeeded.
    rollbackOnFailure(entry: BoardBatchEntry<TKey>): ProjectBoard | undefined {
      if (entry.state.pending === 1 && !entry.state.anySucceeded) {
        return entry.state.rollback;
      }
      return undefined;
    },
    finish(entry: BoardBatchEntry<TKey>): { queryDrained: boolean } {
      entry.state.pending -= 1;
      totalPending -= 1;
      if (entry.state.pending <= 0) {
        batches.delete(entry.keyHash);
      }
      return { queryDrained: totalPending <= 0 };
    },
  };
}

export interface BoardOrderClient {
  setTaskStatus: (input: { id: string; status: TaskStatus; idempotencyKey: string }) => Promise<unknown>;
  reorderTask: (input: {
    projectId: string;
    taskId: string;
    place: TaskPlacement['place'];
    anchorId: string;
    idempotencyKey: string;
  }) => Promise<unknown>;
  moveTaskColumn?: (input: {
    projectId: string;
    taskId: string;
    columnId: string;
    place?: TaskPlacement['place'];
    anchorId?: string;
    idempotencyKey: string;
  }) => Promise<unknown>;
}

/**
 * Runs a cross-column board drop, recording server commitment immediately after `setTaskStatus`
 * so a subsequent `reorderTask` failure does not roll the card back to its old status (#2610).
 */
export async function commitBoardStatusMove(
  orgClient: BoardOrderClient,
  input: { projectId: string; taskId: string; nextStatus: TaskStatus; placement?: TaskPlacement | undefined },
  markCommitted: () => void,
  createKey: () => string = () => crypto.randomUUID(),
): Promise<void> {
  await orgClient.setTaskStatus({ id: input.taskId, status: input.nextStatus, idempotencyKey: createKey() });
  markCommitted();
  if (input.placement) {
    await orgClient.reorderTask({
      projectId: input.projectId,
      taskId: input.taskId,
      place: input.placement.place,
      anchorId: input.placement.anchorId,
      idempotencyKey: createKey(),
    });
  }
}

export async function commitBoardColumnMove(
  orgClient: BoardOrderClient,
  input: {
    projectId: string;
    taskId: string;
    column: Pick<ProjectColumn, 'id' | 'taskStatus'>;
    placement?: TaskPlacement | undefined;
  },
  markCommitted: () => void,
  createKey: () => string = () => crypto.randomUUID(),
): Promise<void> {
  if (orgClient.moveTaskColumn) {
    await orgClient.moveTaskColumn({
      projectId: input.projectId,
      taskId: input.taskId,
      columnId: input.column.id,
      ...(input.placement ? { place: input.placement.place, anchorId: input.placement.anchorId } : {}),
      idempotencyKey: createKey(),
    });
    markCommitted();
    return;
  }
  await commitBoardStatusMove(
    orgClient,
    {
      projectId: input.projectId,
      taskId: input.taskId,
      nextStatus: input.column.taskStatus,
      placement: input.placement,
    },
    markCommitted,
    createKey,
  );
}

/** Serializes optimistic board mutations while binding each queued step to the slug that queued it (#2610). */
export function createBoardMutationQueue() {
  let queue: Promise<void> = Promise.resolve();
  const tracker = createBoardBatchTracker<readonly unknown[]>();

  return {
    enqueue(opts: {
      slug: string;
      projectId: string;
      queryKey: readonly unknown[];
      keyHash: string;
      clientForOrg: (slug: string) => BoardOrderClient;
      getBoard: (key: readonly unknown[]) => ProjectBoard | undefined;
      setBoard: (key: readonly unknown[], board: ProjectBoard) => void;
      cancelQueries: (key: readonly unknown[]) => void;
      refreshQueries: () => void;
      isActiveContext: (slug: string, projectId: string) => boolean;
      onStart?: () => void;
      onError: (err: unknown) => void;
      optimisticUpdate: (items: readonly ProjectTaskCard[]) => ProjectTaskCard[];
      mutationFn: (orgClient: BoardOrderClient, markCommitted: () => void) => Promise<void>;
    }): Promise<void> {
      opts.onStart?.();
      const snapshot = opts.getBoard(opts.queryKey);
      const entry = tracker.begin(opts.keyHash, opts.queryKey, snapshot);
      opts.cancelQueries(opts.queryKey);
      if (snapshot) {
        opts.setBoard(opts.queryKey, {
          ...snapshot,
          tasks: opts.optimisticUpdate(snapshot.tasks),
        });
      }
      queue = queue
        .catch(() => undefined)
        .then(async () => {
          const orgClient = opts.clientForOrg(opts.slug);
          try {
            await opts.mutationFn(orgClient, () => tracker.markSucceeded(entry));
            tracker.markSucceeded(entry);
          } catch (err) {
            const rollback = tracker.rollbackOnFailure(entry);
            if (rollback) {
              opts.setBoard(entry.state.queryKey, rollback);
            }
            if (opts.isActiveContext(opts.slug, opts.projectId)) {
              opts.onError(err);
            }
          } finally {
            const { queryDrained } = tracker.finish(entry);
            if (queryDrained) {
              opts.refreshQueries();
            }
          }
        });
      return queue;
    },
  };
}
