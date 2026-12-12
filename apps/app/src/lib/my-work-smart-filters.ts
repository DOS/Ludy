// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Smart Filter matching, built-in VN presets, and Weekly Completion Streak
// calculation for My Work (Wave 17C Slice 2, #8350, Refs #8339). Runs 100% deterministically with zero AI.
import {
  DEFAULT_TIME_ZONE,
  TODO_FILTER_COLORS,
  addTodoLocalDays,
  isTimeZone,
  zonedDate,
  type MyWorkTask,
  type TodoFilterColor,
  type TodoFilterCriteria,
  type TodoFilterPriority,
  type TodoPriority,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { localDueDayOfTask, matchesMyWorkSearchQuery } from './my-work.ts';
import { taskTitleText } from './task-title.ts';

export type BuiltinSmartFilterId = 'urgent_today' | 'overdue_team' | 'no_date';

export interface BuiltinSmartFilterPreset {
  readonly id: BuiltinSmartFilterId;
  readonly labelKey: 'presetUrgentToday' | 'presetOverdueTeam' | 'presetNoDate';
  readonly color: TodoFilterColor;
  readonly criteria: TodoFilterCriteria;
}

/** Zero-setup built-in VN Smart Filter presets available to every member out of the box. */
export const BUILTIN_SMART_FILTERS: readonly BuiltinSmartFilterPreset[] = [
  {
    id: 'urgent_today',
    labelKey: 'presetUrgentToday',
    color: 'rose',
    criteria: { priorities: ['p1', 'p2'], dueBucket: 'today' },
  },
  {
    id: 'overdue_team',
    labelKey: 'presetOverdueTeam',
    color: 'amber',
    criteria: { scope: 'team', dueBucket: 'overdue' },
  },
  {
    id: 'no_date',
    labelKey: 'presetNoDate',
    color: 'slate',
    criteria: { dueBucket: 'no_date' },
  },
] as const;

export const DEFAULT_SMART_FILTER_COLOR: TodoFilterColor = TODO_FILTER_COLORS[1];

export const SMART_FILTER_COLOR_DOT: Record<TodoFilterColor, string> = {
  slate: 'bg-muted-foreground',
  blue: 'bg-label-blue',
  emerald: 'bg-label-green',
  amber: 'bg-label-yellow',
  rose: 'bg-label-red',
  violet: 'bg-label-purple',
};

const PRIORITY_MAP: Record<TodoFilterPriority, TodoPriority> = {
  p1: 1,
  p2: 2,
  p3: 3,
  p4: 4,
};

export function todoPriorityToFilterKey(priority: TodoPriority): TodoFilterPriority {
  if (priority === 1) return 'p1';
  if (priority === 2) return 'p2';
  if (priority === 3) return 'p3';
  return 'p4';
}

export interface SmartFilterMatchOptions {
  readonly today: string;
  readonly timeZone: string;
  readonly listNamesById?: ReadonlyMap<string, string> | undefined;
}

function matchesTodoDueBucket(todo: TodoSummary, dueBucket: TodoFilterCriteria['dueBucket'], today: string): boolean {
  if (!dueBucket || dueBucket === 'all') return true;
  if (dueBucket === 'overdue') return todo.overdue || todo.group === 'overdue';
  if (dueBucket === 'today') return todo.group === 'today' || todo.dueOn === today;
  if (dueBucket === 'next7') {
    if (todo.group === 'today' || todo.group === 'next7') return true;
    if (todo.dueOn === null) return false;
    return todo.dueOn >= today && todo.dueOn <= addTodoLocalDays(today, 7);
  }
  return todo.dueOn === null || todo.group === 'none';
}

function matchesTaskDueBucket(task: MyWorkTask, dueBucket: TodoFilterCriteria['dueBucket'], today: string, timeZone: string): boolean {
  if (!dueBucket || dueBucket === 'all') return true;
  if (dueBucket === 'overdue') return task.overdue || task.group === 'overdue';
  const day = localDueDayOfTask(task, timeZone);
  if (dueBucket === 'today') return task.group === 'today' || day === today;
  if (dueBucket === 'next7') {
    if (task.group === 'today' || task.group === 'next7') return true;
    if (day === null) return false;
    return day >= today && day <= addTodoLocalDays(today, 7);
  }
  return task.due === null || task.group === 'none';
}

/**
 * Applies a built-in or saved Smart Filter's criteria deterministically to My Work personal to-dos and team tasks.
 */
export function applySmartFilterCriteria(
  todos: readonly TodoSummary[],
  tasks: readonly MyWorkTask[],
  criteria: TodoFilterCriteria | null | undefined,
  opts: SmartFilterMatchOptions,
): { todos: TodoSummary[]; tasks: MyWorkTask[] } {
  if (!criteria) return { todos: [...todos], tasks: [...tasks] };

  const scope = criteria.scope ?? 'all';
  const priorityNums =
    criteria.priorities && criteria.priorities.length > 0
      ? new Set(criteria.priorities.map((p) => PRIORITY_MAP[p]))
      : null;
  const requiredTags =
    criteria.tags && criteria.tags.length > 0
      ? criteria.tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean)
      : [];
  const hasListConstraint = criteria.listId !== undefined && criteria.listId !== null;
  const hasProjectConstraint = criteria.projectId !== undefined && criteria.projectId !== null;
  const query = criteria.query?.trim() ?? '';

  const includeTodos = scope !== 'team' && !hasProjectConstraint;
  const includeTasks =
    scope !== 'personal' && !hasListConstraint && priorityNums === null && requiredTags.length === 0;

  const matchedTodos = includeTodos
    ? todos.filter((todo) => {
        if (priorityNums !== null && !priorityNums.has(todo.priority)) return false;
        if (hasListConstraint) {
          if (criteria.listId === 'inbox') {
            if (todo.listId !== null) return false;
          } else if (todo.listId !== criteria.listId) {
            return false;
          }
        }
        if (requiredTags.length > 0) {
          const itemTags = new Set(todo.tags.map((t) => t.toLowerCase()));
          if (!requiredTags.every((tag) => itemTags.has(tag))) return false;
        }
        if (!matchesTodoDueBucket(todo, criteria.dueBucket, opts.today)) return false;
        if (query) {
          const listName = todo.listId ? (opts.listNamesById?.get(todo.listId) ?? null) : null;
          if (!matchesMyWorkSearchQuery({ title: todo.title, tags: todo.tags, listName }, query)) return false;
        }
        return true;
      })
    : [];

  const matchedTasks = includeTasks
    ? tasks.filter((task) => {
        if (hasProjectConstraint) {
          if (criteria.projectId === 'none') {
            if (task.project !== null) return false;
          } else if (task.project?.id !== criteria.projectId) {
            return false;
          }
        }
        if (!matchesTaskDueBucket(task, criteria.dueBucket, opts.today, opts.timeZone)) return false;
        if (query) {
          if (
            !matchesMyWorkSearchQuery(
              { title: taskTitleText(task), projectName: task.project?.name ?? null },
              query,
            )
          ) {
            return false;
          }
        }
        return true;
      })
    : [];

  return { todos: matchedTodos, tasks: matchedTasks };
}

/** Captures the active My Work toolbar filters as a starting criteria payload for the Save Filter dialog. */
export function buildCriteriaFromCurrentFilters(params: {
  priorityFilter: TodoPriority | null;
  tagFilter: string;
  listFilter: string;
  projectFilter: string;
  searchQuery: string;
}): TodoFilterCriteria {
  const criteria: TodoFilterCriteria = {};
  if (params.priorityFilter !== null) {
    criteria.priorities = [todoPriorityToFilterKey(params.priorityFilter)];
  }
  const tag = params.tagFilter.trim().toLowerCase();
  if (tag) criteria.tags = [tag];
  if (params.listFilter && params.listFilter !== 'all') {
    criteria.listId = params.listFilter;
  }
  if (params.projectFilter) {
    criteria.projectId = params.projectFilter;
  }
  const q = params.searchQuery.trim();
  if (q) criteria.query = q;
  return criteria;
}

export interface StreakDayPoint {
  readonly date: string;
  readonly count: number;
}

export interface WeeklyStreakSummary {
  readonly weeklyDoneCount: number;
  readonly todayDoneCount: number;
  readonly currentStreakDays: number;
  readonly days: readonly StreakDayPoint[];
}

/**
 * Computes deterministic 7-day completion count and consecutive daily streak from completed My Work items.
 * Counts backwards from today if today has >= 1 completion, or from yesterday if today has 0 so an active
 * streak stays intact during the day before the first task is completed.
 */
export function computeWeeklyStreak(
  doneItems: readonly { doneAt: string | null }[],
  today: string,
  timeZone: string,
): WeeklyStreakSummary {
  const tz = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const countsByDay = new Map<string, number>();

  for (const item of doneItems) {
    if (!item.doneAt) continue;
    const ms = Date.parse(item.doneAt);
    if (!Number.isFinite(ms)) continue;
    const day = zonedDate(tz, ms);
    if (day > today) continue;
    countsByDay.set(day, (countsByDay.get(day) ?? 0) + 1);
  }

  const days: StreakDayPoint[] = [];
  let weeklyDoneCount = 0;
  for (let offset = -6; offset <= 0; offset++) {
    const date = addTodoLocalDays(today, offset);
    const count = countsByDay.get(date) ?? 0;
    weeklyDoneCount += count;
    days.push({ date, count });
  }

  const todayDoneCount = countsByDay.get(today) ?? 0;
  const yesterday = addTodoLocalDays(today, -1);
  let cursor = todayDoneCount > 0 ? today : (countsByDay.get(yesterday) ?? 0) > 0 ? yesterday : null;
  let currentStreakDays = 0;
  // Bounded at 366 days to keep computation strictly O(1) bounded even on large histories.
  while (cursor !== null && currentStreakDays < 366 && (countsByDay.get(cursor) ?? 0) > 0) {
    currentStreakDays += 1;
    cursor = addTodoLocalDays(cursor, -1);
  }

  return {
    weeklyDoneCount,
    todayDoneCount,
    currentStreakDays,
    days,
  };
}
