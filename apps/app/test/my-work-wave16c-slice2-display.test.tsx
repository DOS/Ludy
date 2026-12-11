// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16C Slice 2 (#8047, #8045): Display & Grouping popover, per-org display prefs,
// pure grouping/sorting engine, and SSR rendering checks.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type MyWorkTask,
  type TodoListSummary,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEFAULT_MY_WORK_DISPLAY_PREFS,
  MY_WORK_DISPLAY_PROPERTIES,
  countMyWorkDisplayCustomizations,
  readMyWorkDisplayPrefs,
  writeMyWorkDisplayPrefs,
  type MyWorkDisplayPrefs,
} from '../src/lib/my-work-display-prefs.ts';
import { buildMyWorkGroups, sortMyWorkTodos } from '../src/lib/my-work-grouping.ts';
import {
  MyWorkDisplayPanel,
  MyWorkDisplayPopover,
} from '../src/components/my-work/my-work-display-popover.tsx';

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function makeTodo(overrides: Partial<TodoSummary> & { id: string; title: string }): TodoSummary {
  return {
    status: 'open',
    priority: 4,
    tags: [],
    listId: null,
    sectionId: null,
    dueOn: null,
    dueAt: null,
    dueTime: null,
    deadlineDate: null,
    durationMinutes: null,
    calendarEventId: null,
    timeZone: DEFAULT_TIME_ZONE,
    remindAt: null,
    group: 'none',
    overdue: false,
    steps: { done: 0, total: 0 },
    sourceNoteId: null,
    sourceNote: null,
    taskId: null,
    recurrence: null,
    seriesId: null,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-11T01:00:00.000Z',
    updatedAt: '2026-12-11T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<MyWorkTask> & { id: string; title: string }): MyWorkTask {
  return {
    status: 'open',
    positionId: 'pos-1',
    due: null,
    group: 'none',
    overdue: false,
    tainted: false,
    project: null,
    ...overrides,
  };
}

function makeList(overrides: Partial<TodoListSummary> & { id: string; name: string }): TodoListSummary {
  return {
    color: 'blue',
    sections: [],
    sortKey: 'V',
    openCount: 0,
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 16C Slice 2 (#8047, #8045): My Work display prefs, grouping engine, and popover', () => {
  it('persists per-org display prefs with safe fallback and counts customizations accurately', () => {
    const storage = makeMemoryStorage();

    expect(readMyWorkDisplayPrefs('demo', storage)).toEqual(DEFAULT_MY_WORK_DISPLAY_PREFS);
    expect(countMyWorkDisplayCustomizations(DEFAULT_MY_WORK_DISPLAY_PREFS)).toBe(0);
    expect(
      countMyWorkDisplayCustomizations(DEFAULT_MY_WORK_DISPLAY_PREFS, {
        layoutMode: 'table',
        splitCalendarOpen: false,
      }),
    ).toBe(0);

    const custom: MyWorkDisplayPrefs = {
      groupBy: 'priority',
      sortBy: 'deadline',
      showTeamTasks: false,
      showEmptyGroups: true,
      properties: {
        ...DEFAULT_MY_WORK_DISPLAY_PREFS.properties,
        deadline: false,
        tags: false,
      },
    };
    writeMyWorkDisplayPrefs('demo', custom, storage);

    expect(readMyWorkDisplayPrefs('demo', storage)).toEqual(custom);
    // Isolated per org slug.
    expect(readMyWorkDisplayPrefs('other-org', storage)).toEqual(DEFAULT_MY_WORK_DISPLAY_PREFS);
    expect(countMyWorkDisplayCustomizations(custom)).toBe(6);
    expect(
      countMyWorkDisplayCustomizations(custom, {
        layoutMode: 'list',
        splitCalendarOpen: true,
      }),
    ).toBe(8);

    // Malformed JSON falls back to defaults without throwing.
    storage.setItem('ludy:my-work:display-prefs:broken', '{bad json');
    expect(readMyWorkDisplayPrefs('broken', storage)).toEqual(DEFAULT_MY_WORK_DISPLAY_PREFS);

    // Partial or invalid enum values fall back cleanly.
    storage.setItem(
      'ludy:my-work:display-prefs:partial',
      JSON.stringify({ groupBy: 'invalid', sortBy: 'title', properties: { due: false } }),
    );
    const partial = readMyWorkDisplayPrefs('partial', storage);
    expect(partial.groupBy).toBe('due');
    expect(partial.sortBy).toBe('title');
    expect(partial.properties.due).toBe(false);
    expect(partial.properties.list).toBe(true);
  });

  it('groups items across all 4 groupBy modes with showTeamTasks and showEmptyGroups controls', () => {
    const lists = [
      makeList({ id: 'list-acct', name: 'Kế toán', color: 'emerald' }),
      makeList({ id: 'list-empty', name: 'Nhân sự', color: 'amber' }),
    ];
    const todos = [
      makeTodo({ id: 't1', title: 'Nộp tờ khai', group: 'overdue', overdue: true, priority: 1, dueOn: '2026-12-01', listId: 'list-acct' }),
      makeTodo({ id: 't2', title: 'Gọi khách hàng', group: 'today', priority: 3, dueOn: '2026-12-11', listId: null }),
    ];
    const tasks = [
      makeTask({
        id: 'k1',
        title: 'Duyệt ngân sách Q4',
        group: 'today',
        due: '2026-12-11T09:00:00.000Z',
        project: { id: 'proj-1', name: 'Tài chính Q4' },
      }),
      makeTask({
        id: 'k2',
        title: 'Kiểm tra kho',
        group: 'none',
        project: null,
      }),
    ];

    // 1. groupBy = 'due'
    const dueCompact = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'due',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(dueCompact.map((g) => g.id)).toEqual(['overdue', 'today', 'none']);
    expect(dueCompact.find((g) => g.id === 'today')?.tasks.map((t) => t.id)).toEqual(['k1']);

    const dueNoTeam = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'due',
      sortBy: 'manual',
      showTeamTasks: false,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(dueNoTeam.map((g) => g.id)).toEqual(['overdue', 'today']);
    expect(dueNoTeam.every((g) => g.tasks.length === 0)).toBe(true);

    const dueWithEmpty = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'due',
      sortBy: 'manual',
      showTeamTasks: false,
      showEmptyGroups: true,
      locale: 'vi',
    });
    expect(dueWithEmpty.map((g) => g.id)).toEqual(['overdue', 'today', 'next7', 'later', 'none']);

    // 2. groupBy = 'priority'
    const byPriority = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'priority',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(byPriority.map((g) => g.id)).toEqual(['p1', 'p3', 'p4']);
    expect(byPriority.find((g) => g.id === 'p1')?.items.map((i) => i.id)).toEqual(['t1']);
    expect(byPriority.find((g) => g.id === 'p4')?.tasks.map((t) => t.id)).toEqual(['k1', 'k2']);

    const byPriorityEmpty = buildMyWorkGroups({
      todos,
      tasks: [],
      lists,
      groupBy: 'priority',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: true,
      locale: 'vi',
    });
    expect(byPriorityEmpty.map((g) => g.id)).toEqual(['p1', 'p2', 'p3', 'p4']);

    // 3. groupBy = 'list'
    const byList = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'list',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(byList.map((g) => g.id)).toEqual(['inbox', 'list:list-acct', 'project:proj-1', 'team-no-project']);

    const byListWithEmpty = buildMyWorkGroups({
      todos,
      tasks: [],
      lists,
      groupBy: 'list',
      sortBy: 'manual',
      showTeamTasks: false,
      showEmptyGroups: true,
      locale: 'vi',
    });
    expect(byListWithEmpty.map((g) => g.id)).toEqual(['inbox', 'list:list-acct', 'list:list-empty']);

    // 4. groupBy = 'none'
    const flat = buildMyWorkGroups({
      todos,
      tasks,
      lists,
      groupBy: 'none',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(flat.map((g) => g.id)).toEqual(['all']);
    expect(flat[0]?.items.map((i) => i.id)).toEqual(['t1', 't2']);
    expect(flat[0]?.tasks.map((t) => t.id)).toEqual(['k1', 'k2']);

    const flatEmpty = buildMyWorkGroups({
      todos: [],
      tasks: [],
      lists,
      groupBy: 'none',
      sortBy: 'manual',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(flatEmpty).toEqual([]);
  });

  it('sorts todos across all 5 sortBy modes with stable tie-breaking and Vietnamese locale order', () => {
    const todos = [
      makeTodo({ id: 'a', title: 'Đóng bảo hiểm', priority: 3, dueOn: '2026-12-15', deadlineDate: null }),
      makeTodo({ id: 'b', title: 'Báo cáo tuần', priority: 1, dueOn: null, deadlineDate: '2026-12-18' }),
      makeTodo({ id: 'c', title: 'Chuyển lương', priority: 1, dueOn: '2026-12-12', deadlineDate: '2026-12-13' }),
      makeTodo({ id: 'd', title: 'Ăn trưa đối tác', priority: 4, dueOn: '2026-12-11', deadlineDate: '2026-12-12' }),
    ];

    expect(sortMyWorkTodos(todos, 'manual', 'vi').map((t) => t.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(sortMyWorkTodos(todos, 'priority', 'vi').map((t) => t.id)).toEqual(['c', 'b', 'a', 'd']);
    expect(sortMyWorkTodos(todos, 'due_date', 'vi').map((t) => t.id)).toEqual(['d', 'c', 'a', 'b']);
    expect(sortMyWorkTodos(todos, 'deadline', 'vi').map((t) => t.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(sortMyWorkTodos(todos, 'title', 'vi').map((t) => t.id)).toEqual(['d', 'b', 'c', 'a']);

    // Team tasks sort by due date under deadline ordering (earliest first, undated last, stable tie-breaker).
    const teamTasks = [
      makeTask({ id: 'k-none-1', title: 'Chưa có hạn 1', due: null }),
      makeTask({ id: 'k-late', title: 'Hạn muộn', due: '2026-12-20T09:00:00.000Z' }),
      makeTask({ id: 'k-early-1', title: 'Hạn sớm 1', due: '2026-12-12T09:00:00.000Z' }),
      makeTask({ id: 'k-early-2', title: 'Hạn sớm 2', due: '2026-12-12T15:00:00.000Z' }),
      makeTask({ id: 'k-none-2', title: 'Chưa có hạn 2', due: null }),
    ];
    const deadlineGroups = buildMyWorkGroups({
      todos: [],
      tasks: teamTasks,
      lists: [],
      groupBy: 'none',
      sortBy: 'deadline',
      showTeamTasks: true,
      showEmptyGroups: false,
      locale: 'vi',
    });
    expect(deadlineGroups[0]?.tasks.map((t) => t.id)).toEqual([
      'k-early-1',
      'k-early-2',
      'k-late',
      'k-none-1',
      'k-none-2',
    ]);
  });

  it('renders MyWorkDisplayPopover trigger and MyWorkDisplayPanel controls in vi and en', () => {
    const defaultTriggerVi = renderWithIntl(
      'vi',
      <MyWorkDisplayPopover
        prefs={DEFAULT_MY_WORK_DISPLAY_PREFS}
        onPrefsChange={() => {}}
        onReset={() => {}}
        layoutMode="table"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={false}
        onSplitCalendarChange={() => {}}
      />,
    );
    expect(defaultTriggerVi).toContain('data-testid="my-work-display-trigger"');
    expect(defaultTriggerVi).toContain('Hiển thị');
    expect(defaultTriggerVi).not.toContain('Hiển thị:');

    const customPrefs: MyWorkDisplayPrefs = {
      groupBy: 'list',
      sortBy: 'title',
      showTeamTasks: false,
      showEmptyGroups: true,
      properties: {
        ...DEFAULT_MY_WORK_DISPLAY_PREFS.properties,
        deadline: false,
      },
    };

    const customTriggerEn = renderWithIntl(
      'en',
      <MyWorkDisplayPopover
        prefs={customPrefs}
        onPrefsChange={() => {}}
        onReset={() => {}}
        layoutMode="list"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={true}
        onSplitCalendarChange={() => {}}
      />,
    );
    expect(customTriggerEn).toContain('data-testid="my-work-display-trigger"');
    expect(customTriggerEn).toContain('Display: 7');

    const panelVi = renderWithIntl(
      'vi',
      <MyWorkDisplayPanel
        prefs={customPrefs}
        onPrefsChange={() => {}}
        onReset={() => {}}
        layoutMode="table"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={false}
        onSplitCalendarChange={() => {}}
      />,
    );
    expect(panelVi).toContain('data-testid="my-work-display-reset"');
    expect(panelVi).toContain('Đặt lại mặc định');
    expect(panelVi).toContain('data-testid="my-work-display-group-by"');
    expect(panelVi).toContain('data-testid="my-work-display-sort-by"');
    expect(panelVi).toContain('data-testid="my-work-display-show-team"');
    expect(panelVi).toContain('data-testid="my-work-display-show-empty"');
    expect(panelVi).toContain('data-testid="my-work-display-split-calendar"');
    for (const prop of MY_WORK_DISPLAY_PROPERTIES) {
      expect(panelVi).toContain(`data-testid="my-work-display-prop-${prop}"`);
    }

    const defaultPanelEn = renderWithIntl(
      'en',
      <MyWorkDisplayPanel
        prefs={DEFAULT_MY_WORK_DISPLAY_PREFS}
        onPrefsChange={() => {}}
        onReset={() => {}}
        layoutMode="table"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={false}
        onSplitCalendarChange={() => {}}
      />,
    );
    expect(defaultPanelEn).not.toContain('data-testid="my-work-display-reset"');
    expect(defaultPanelEn).toContain('Display options');
    expect(defaultPanelEn).toContain('Group by');
    expect(defaultPanelEn).toContain('Ordering');
  });
});
