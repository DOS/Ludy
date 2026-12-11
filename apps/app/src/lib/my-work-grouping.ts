// SPDX-License-Identifier: AGPL-3.0-only
// Pure grouping and sorting engine for /o/$slug/my-work (Wave 16C Slice 2, #8047, #8045).
import {
  DEFAULT_TIME_ZONE,
  TODO_DUE_GROUPS,
  TODO_PRIORITIES,
  type MyWorkTask,
  type TodoDueGroup,
  type TodoListColor,
  type TodoListSummary,
  type TodoPriority,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { groupTodos, localDueDayOfTask } from './my-work.ts';
import type { MyWorkGroupBy, MyWorkSortBy } from './my-work-display-prefs.ts';
import { taskTitleText } from './task-title.ts';

export interface MyWorkDisplayGroup {
  id: string;
  kind: 'due' | 'priority' | 'inbox' | 'list' | 'project' | 'team' | 'all';
  dueGroup?: TodoDueGroup | undefined;
  priority?: TodoPriority | undefined;
  label?: string | undefined;
  color?: TodoListColor | null | undefined;
  items: TodoSummary[];
  tasks: MyWorkTask[];
}

export interface BuildMyWorkGroupsInput {
  todos: readonly TodoSummary[];
  tasks: readonly MyWorkTask[];
  lists: readonly TodoListSummary[];
  groupBy: MyWorkGroupBy;
  sortBy: MyWorkSortBy;
  showTeamTasks: boolean;
  showEmptyGroups: boolean;
  locale: Locale;
  viewerTimeZone?: string | undefined;
}

function compareNullableAsc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function taskPriorityOf(task: MyWorkTask): TodoPriority {
  const raw = (task as MyWorkTask & { priority?: unknown }).priority;
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4) return raw;
  return 4;
}

export function sortMyWorkTodos(
  todos: readonly TodoSummary[],
  sortBy: MyWorkSortBy,
  locale: Locale,
): TodoSummary[] {
  if (sortBy === 'manual' || todos.length <= 1) return [...todos];
  const collatorLocale = FORMAT_LOCALE[locale];
  const indexed = todos.map((item, index) => ({ item, index }));
  indexed.sort((a, b) => {
    if (sortBy === 'priority') {
      const byPriority = a.item.priority - b.item.priority;
      if (byPriority !== 0) return byPriority;
      const byDue = compareNullableAsc(a.item.dueOn, b.item.dueOn);
      if (byDue !== 0) return byDue;
      return a.index - b.index;
    }
    if (sortBy === 'due_date') {
      const byDue = compareNullableAsc(a.item.dueOn, b.item.dueOn);
      if (byDue !== 0) return byDue;
      return a.index - b.index;
    }
    if (sortBy === 'deadline') {
      const byDeadline = compareNullableAsc(a.item.deadlineDate, b.item.deadlineDate);
      if (byDeadline !== 0) return byDeadline;
      return a.index - b.index;
    }
    const byTitle = a.item.title.localeCompare(b.item.title, collatorLocale, { sensitivity: 'base' });
    if (byTitle !== 0) return byTitle;
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.item);
}

function sortMyWorkTasks(
  tasks: readonly MyWorkTask[],
  sortBy: MyWorkSortBy,
  locale: Locale,
  viewerTimeZone: string,
): MyWorkTask[] {
  if (sortBy === 'manual' || tasks.length <= 1) return [...tasks];
  const collatorLocale = FORMAT_LOCALE[locale];
  const indexed = tasks.map((task, index) => ({
    task,
    index,
    dueDay:
      sortBy === 'due_date' || sortBy === 'deadline' || sortBy === 'priority'
        ? localDueDayOfTask(task, viewerTimeZone)
        : null,
    title: sortBy === 'title' ? taskTitleText(task) : '',
  }));
  indexed.sort((a, b) => {
    if (sortBy === 'priority') {
      const byPriority = taskPriorityOf(a.task) - taskPriorityOf(b.task);
      if (byPriority !== 0) return byPriority;
      const byDue = compareNullableAsc(a.dueDay, b.dueDay);
      if (byDue !== 0) return byDue;
      return a.index - b.index;
    }
    if (sortBy === 'due_date' || sortBy === 'deadline') {
      const byDue = compareNullableAsc(a.dueDay, b.dueDay);
      if (byDue !== 0) return byDue;
      return a.index - b.index;
    }
    const byTitle = a.title.localeCompare(b.title, collatorLocale, { sensitivity: 'base' });
    if (byTitle !== 0) return byTitle;
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.task);
}

export function buildMyWorkGroups(input: BuildMyWorkGroupsInput): MyWorkDisplayGroup[] {
  const viewerTz = input.viewerTimeZone ?? DEFAULT_TIME_ZONE;
  const visibleTasks = input.showTeamTasks ? input.tasks : [];

  const finalize = (groups: MyWorkDisplayGroup[]): MyWorkDisplayGroup[] => {
    const filtered = input.showEmptyGroups
      ? groups
      : groups.filter((g) => g.items.length > 0 || g.tasks.length > 0);
    return filtered.map((g) => ({
      ...g,
      items: sortMyWorkTodos(g.items, input.sortBy, input.locale),
      tasks: sortMyWorkTasks(g.tasks, input.sortBy, input.locale, viewerTz),
    }));
  };

  if (input.groupBy === 'none') {
    return finalize([
      {
        id: 'all',
        kind: 'all',
        items: [...input.todos],
        tasks: [...visibleTasks],
      },
    ]);
  }

  if (input.groupBy === 'due') {
    if (!input.showEmptyGroups) {
      return finalize(
        groupTodos(input.todos, visibleTasks).map((g) => ({
          id: g.id,
          kind: 'due',
          dueGroup: g.id,
          items: g.items,
          tasks: g.tasks,
        })),
      );
    }
    const groups: MyWorkDisplayGroup[] = TODO_DUE_GROUPS.map((dueGroup) => ({
      id: dueGroup,
      kind: 'due',
      dueGroup,
      items: input.todos.filter((item) => (item.group ?? 'none') === dueGroup),
      tasks: visibleTasks.filter((task) => task.group === dueGroup),
    }));
    return finalize(groups);
  }

  if (input.groupBy === 'priority') {
    const groups: MyWorkDisplayGroup[] = TODO_PRIORITIES.map((priority) => ({
      id: `p${priority}`,
      kind: 'priority',
      priority,
      items: input.todos.filter((item) => item.priority === priority),
      tasks: visibleTasks.filter((task) => taskPriorityOf(task) === priority),
    }));
    return finalize(groups);
  }

  // groupBy === 'list'
  const listById = new Map(input.lists.map((list) => [list.id, list]));
  const inboxItems: TodoSummary[] = [];
  const itemsByListId = new Map<string, TodoSummary[]>();
  for (const list of input.lists) {
    itemsByListId.set(list.id, []);
  }
  for (const todo of input.todos) {
    if (todo.listId && listById.has(todo.listId)) {
      itemsByListId.get(todo.listId)!.push(todo);
    } else {
      inboxItems.push(todo);
    }
  }

  const groups: MyWorkDisplayGroup[] = [
    {
      id: 'inbox',
      kind: 'inbox',
      items: inboxItems,
      tasks: [],
    },
    ...input.lists.map((list): MyWorkDisplayGroup => ({
      id: `list:${list.id}`,
      kind: 'list',
      label: list.name,
      color: list.color,
      items: itemsByListId.get(list.id) ?? [],
      tasks: [],
    })),
  ];

  const tasksByProjectId = new Map<string, { name: string; tasks: MyWorkTask[] }>();
  const unprojectedTasks: MyWorkTask[] = [];
  for (const task of visibleTasks) {
    if (task.project) {
      const existing = tasksByProjectId.get(task.project.id);
      if (existing) {
        existing.tasks.push(task);
      } else {
        tasksByProjectId.set(task.project.id, { name: task.project.name, tasks: [task] });
      }
    } else {
      unprojectedTasks.push(task);
    }
  }

  const collatorLocale = FORMAT_LOCALE[input.locale];
  const projectEntries = [...tasksByProjectId.entries()].sort((a, b) =>
    a[1].name.localeCompare(b[1].name, collatorLocale, { sensitivity: 'base' }) || a[0].localeCompare(b[0]),
  );
  for (const [projectId, entry] of projectEntries) {
    groups.push({
      id: `project:${projectId}`,
      kind: 'project',
      label: entry.name,
      items: [],
      tasks: entry.tasks,
    });
  }
  if (unprojectedTasks.length > 0) {
    groups.push({
      id: 'team-no-project',
      kind: 'team',
      items: [],
      tasks: unprojectedTasks,
    });
  }

  return finalize(groups);
}
