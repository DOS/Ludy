// SPDX-License-Identifier: AGPL-3.0-only
// Pure O(n) grouping, filtering, and swimlane helpers for Projects Board & List views (Wave 16B Slice 2, #7976).
import {
  PROJECT_TASK_ISSUE_TYPES,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import type { TaskStatus } from './agents.ts';
import type { ProjectGroupBy, ProjectSwimlaneBy } from './project-display-prefs.ts';

export type GroupSeedStatus = Exclude<TaskStatus, 'cancelled'>;

export interface TaskGroupSeedPatch {
  status?: GroupSeedStatus | undefined;
  priority?: ProjectTaskPriority | undefined;
  assigneePositionId?: string | null | undefined;
  milestoneId?: string | null | undefined;
  issueType?: ProjectTaskIssueType | undefined;
}

export interface TaskGroupBucket {
  key: string;
  label: string;
  dotClass?: string | undefined;
  tasks: ProjectTaskCard[];
  seedPatch: TaskGroupSeedPatch;
  readOnly?: boolean | undefined;
}

export interface BoardSwimlane {
  key: string;
  label: string;
  dotClass?: string | undefined;
  tasks: ProjectTaskCard[];
  seedPatch: TaskGroupSeedPatch;
  readOnly?: boolean | undefined;
}

export interface TaskGroupingLabels {
  status: Record<TaskStatus, string>;
  priority: Record<ProjectTaskPriority, string>;
  issueType: Record<ProjectTaskIssueType, string>;
  unassigned: string;
  noMilestone: string;
  allTasks: string;
  seatLabel?: ((seat: ProjectSeat) => string) | undefined;
}

export interface TaskGroupingContext {
  seats: readonly ProjectSeat[];
  milestones: readonly ProjectMilestone[];
  includeCancelled?: boolean | undefined;
  showEmptyCols?: boolean | undefined;
  showCompleted?: boolean | undefined;
  labels: TaskGroupingLabels;
}

const PRIORITY_GROUP_ORDER: readonly ProjectTaskPriority[] = ['urgent', 'high', 'medium', 'low', 'none'];

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  todo: 'bg-muted-foreground/50',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/30',
};

const PRIORITY_DOT_CLASS: Record<ProjectTaskPriority, string> = {
  urgent: 'bg-destructive',
  high: 'bg-warning',
  medium: 'bg-primary',
  low: 'bg-muted-foreground/60',
  none: 'bg-muted-foreground/30',
};

const ISSUE_TYPE_DOT_CLASS: Record<ProjectTaskIssueType, string> = {
  task: 'bg-muted-foreground/50',
  bug: 'bg-destructive',
  feature: 'bg-primary',
  improvement: 'bg-proposal',
};

const UNASSIGNED_KEY = 'unassigned';
const NO_MILESTONE_KEY = 'no_milestone';
const ALL_TASKS_KEY = 'all';

function defaultSeatLabel(seat: ProjectSeat): string {
  if (seat.holder?.type === 'agent') {
    const who = seat.holder.name?.trim();
    return who ? `${seat.title} · ${who}` : seat.title;
  }
  if (seat.holder?.type === 'user') {
    const who = seat.holder.displayName?.trim() || seat.holder.email?.trim();
    return who ? `${seat.title} · ${who}` : seat.title;
  }
  return seat.title;
}

export function filterVisibleProjectTasks(
  tasks: readonly ProjectTaskCard[],
  opts: {
    showCompleted: boolean;
    includeCancelled?: boolean | undefined;
    showSubIssues?: boolean | undefined;
  },
): ProjectTaskCard[] {
  return tasks.filter((task) => {
    if (!opts.showCompleted && task.status === 'done') return false;
    if (opts.includeCancelled === false && task.status === 'cancelled') return false;
    if (opts.showSubIssues === false && Boolean(task.parentTaskId)) return false;
    return true;
  });
}

function finalizeBuckets(buckets: TaskGroupBucket[], showEmptyCols: boolean): TaskGroupBucket[] {
  return showEmptyCols ? buckets : buckets.filter((b) => b.tasks.length > 0);
}

export function groupTasksByField(
  tasks: readonly ProjectTaskCard[],
  groupBy: ProjectGroupBy,
  context: TaskGroupingContext,
): TaskGroupBucket[] {
  const showEmptyCols = context.showEmptyCols !== false;
  const includeCancelled = context.includeCancelled === true;
  const showCompleted = context.showCompleted !== false;

  if (groupBy === 'none') {
    const bucket: TaskGroupBucket = {
      key: ALL_TASKS_KEY,
      label: context.labels.allTasks,
      tasks: [...tasks],
      seedPatch: {},
    };
    return finalizeBuckets([bucket], showEmptyCols);
  }

  if (groupBy === 'status') {
    const statuses: TaskStatus[] = ['todo', 'in_progress', 'waiting', 'in_review'];
    if (showCompleted) statuses.push('done');
    if (includeCancelled) statuses.push('cancelled');

    const map = new Map<TaskStatus, ProjectTaskCard[]>();
    for (const status of statuses) map.set(status, []);
    for (const task of tasks) {
      const list = map.get(task.status);
      if (list) list.push(task);
    }

    const buckets: TaskGroupBucket[] = statuses.map((status) => ({
      key: status,
      label: context.labels.status[status],
      dotClass: STATUS_DOT_CLASS[status],
      tasks: map.get(status) ?? [],
      seedPatch: status === 'cancelled' ? {} : { status },
    }));
    return finalizeBuckets(buckets, showEmptyCols);
  }

  if (groupBy === 'priority') {
    const map = new Map<ProjectTaskPriority, ProjectTaskCard[]>();
    for (const priority of PRIORITY_GROUP_ORDER) map.set(priority, []);
    for (const task of tasks) {
      const priority: ProjectTaskPriority = task.priority ?? 'none';
      const list = map.get(priority);
      if (list) list.push(task);
      else map.get('none')?.push(task);
    }

    const buckets: TaskGroupBucket[] = PRIORITY_GROUP_ORDER.map((priority) => ({
      key: priority,
      label: context.labels.priority[priority],
      dotClass: PRIORITY_DOT_CLASS[priority],
      tasks: map.get(priority) ?? [],
      seedPatch: { priority },
    }));
    return finalizeBuckets(buckets, showEmptyCols);
  }

  if (groupBy === 'issueType') {
    const map = new Map<ProjectTaskIssueType, ProjectTaskCard[]>();
    for (const kind of PROJECT_TASK_ISSUE_TYPES) map.set(kind, []);
    for (const task of tasks) {
      const kind: ProjectTaskIssueType = task.issueType ?? 'task';
      const list = map.get(kind);
      if (list) list.push(task);
      else map.get('task')?.push(task);
    }

    const buckets: TaskGroupBucket[] = PROJECT_TASK_ISSUE_TYPES.map((kind) => ({
      key: kind,
      label: context.labels.issueType[kind],
      dotClass: ISSUE_TYPE_DOT_CLASS[kind],
      tasks: map.get(kind) ?? [],
      seedPatch: { issueType: kind },
    }));
    return finalizeBuckets(buckets, showEmptyCols);
  }

  if (groupBy === 'assignee') {
    const formatSeat = context.labels.seatLabel ?? defaultSeatLabel;
    const assignedSeatIds = new Set<string>();
    for (const task of tasks) {
      if (task.assigneePositionId) assignedSeatIds.add(task.assigneePositionId);
    }

    const visibleSeats = context.seats
      .filter((seat) => seat.status !== 'archived' || assignedSeatIds.has(seat.id))
      .map((seat) => ({ seat, label: formatSeat(seat) }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));

    const map = new Map<string, ProjectTaskCard[]>();
    for (const entry of visibleSeats) map.set(entry.seat.id, []);
    const unassignedTasks: ProjectTaskCard[] = [];

    for (const task of tasks) {
      if (!task.assigneePositionId) {
        unassignedTasks.push(task);
        continue;
      }
      const list = map.get(task.assigneePositionId);
      if (list) {
        list.push(task);
      } else {
        unassignedTasks.push(task);
      }
    }

    const buckets: TaskGroupBucket[] = visibleSeats.map(({ seat, label }) => {
      const archived = seat.status === 'archived';
      return {
        key: seat.id,
        label,
        dotClass: seat.holder?.type === 'agent' ? 'bg-primary' : 'bg-muted-foreground/60',
        tasks: map.get(seat.id) ?? [],
        seedPatch: archived ? {} : { assigneePositionId: seat.id },
        ...(archived ? { readOnly: true } : {}),
      };
    });

    buckets.push({
      key: UNASSIGNED_KEY,
      label: context.labels.unassigned,
      dotClass: 'bg-muted-foreground/30',
      tasks: unassignedTasks,
      seedPatch: { assigneePositionId: null },
    });

    return finalizeBuckets(buckets, showEmptyCols);
  }

  // groupBy === 'milestone'
  const sortedMilestones = [...context.milestones].sort((a, b) => {
    if (a.targetOn && b.targetOn && a.targetOn !== b.targetOn) {
      return a.targetOn.localeCompare(b.targetOn);
    }
    if (a.targetOn && !b.targetOn) return -1;
    if (!a.targetOn && b.targetOn) return 1;
    if (a.sortKey !== b.sortKey) {
      return a.sortKey.localeCompare(b.sortKey);
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const map = new Map<string, ProjectTaskCard[]>();
  for (const ms of sortedMilestones) map.set(ms.id, []);
  const archivedMilestones = new Map<string, { label: string; tasks: ProjectTaskCard[] }>();
  const noMilestoneTasks: ProjectTaskCard[] = [];

  for (const task of tasks) {
    if (!task.milestoneId) {
      noMilestoneTasks.push(task);
      continue;
    }
    const list = map.get(task.milestoneId);
    if (list) {
      list.push(task);
    } else {
      const existing = archivedMilestones.get(task.milestoneId);
      if (existing) {
        existing.tasks.push(task);
      } else {
        archivedMilestones.set(task.milestoneId, {
          label: task.milestoneName?.trim() || task.milestoneId,
          tasks: [task],
        });
      }
    }
  }

  const buckets: TaskGroupBucket[] = sortedMilestones.map((ms) => ({
    key: ms.id,
    label: ms.name,
    dotClass: ms.status === 'completed' ? 'bg-success' : 'bg-primary',
    tasks: map.get(ms.id) ?? [],
    seedPatch: { milestoneId: ms.id },
  }));

  for (const [msId, archived] of archivedMilestones.entries()) {
    buckets.push({
      key: msId,
      label: archived.label,
      dotClass: 'bg-muted-foreground/40',
      tasks: archived.tasks,
      seedPatch: {},
      readOnly: true,
    });
  }

  buckets.push({
    key: NO_MILESTONE_KEY,
    label: context.labels.noMilestone,
    dotClass: 'bg-muted-foreground/30',
    tasks: noMilestoneTasks,
    seedPatch: { milestoneId: null },
  });

  return finalizeBuckets(buckets, showEmptyCols);
}

export function buildBoardSwimlanes(
  tasks: readonly ProjectTaskCard[],
  swimlaneBy: ProjectSwimlaneBy,
  context: TaskGroupingContext,
): BoardSwimlane[] {
  if (swimlaneBy === 'none') return [];
  return groupTasksByField(tasks, swimlaneBy, context);
}

export function taskGroupKeyForField(
  task: ProjectTaskCard,
  field: Exclude<ProjectGroupBy, 'none'>,
  knownSeatIds?: ReadonlySet<string> | undefined,
): string {
  if (field === 'status') return task.status;
  if (field === 'priority') return task.priority ?? 'none';
  if (field === 'issueType') return task.issueType ?? 'task';
  if (field === 'assignee') {
    if (!task.assigneePositionId) return UNASSIGNED_KEY;
    if (knownSeatIds && !knownSeatIds.has(task.assigneePositionId)) return UNASSIGNED_KEY;
    return task.assigneePositionId;
  }
  if (!task.milestoneId) return NO_MILESTONE_KEY;
  return task.milestoneId;
}
