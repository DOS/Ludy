// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17C Slice 2 (#8350, Refs #8339): Built-in VN Smart Filter presets, custom Smart Filter
// matching, deterministic Weekly Completion Streak calculation, and SSR component verification.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type MyWorkTask,
  type TodoFilterSummary,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BUILTIN_SMART_FILTERS,
  applySmartFilterCriteria,
  buildCriteriaFromCurrentFilters,
  computeWeeklyStreak,
} from '../src/lib/my-work-smart-filters.ts';

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock="dialog">{children}</div> : null),
  DialogClose: ({ children }: { children?: ReactNode }) => <button type="button" data-mock="dialog-close">{children}</button>,
  DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div data-mock="dialog-content" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const { MyWorkSmartFilterDialog, MyWorkSmartFiltersStrip } = await import(
  '../src/components/my-work/my-work-smart-filters.tsx'
);
const { MyWorkStreakCard } = await import('../src/components/my-work/my-work-streak-card.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

const makeTodo = (overrides: Partial<TodoSummary> = {}): TodoSummary => ({
  id: '30000000-0000-4000-8000-000000000001',
  title: 'Gửi báo giá khách hàng',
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
  createdAt: '2026-12-01T01:00:00.000Z',
  updatedAt: '2026-12-01T01:00:00.000Z',
  doneAt: null,
  deletedAt: null,
  ...overrides,
});

const makeTask = (overrides: Partial<MyWorkTask> = {}): MyWorkTask => ({
  id: '40000000-0000-4000-8000-000000000001',
  title: 'Chốt hợp đồng dự án A',
  status: 'open',
  positionId: '50000000-0000-4000-8000-000000000001',
  due: '2026-12-10T09:00:00.000Z',
  group: 'overdue',
  overdue: true,
  tainted: false,
  project: { id: '60000000-0000-4000-8000-000000000001', name: 'Dự án A' },
  ...overrides,
});

describe('my-work-smart-filters pure matching', () => {
  const today = '2026-12-12';
  const listA = '70000000-0000-4000-8000-000000000001';
  const listNamesById = new Map<string, string>([[listA, 'Kế toán']]);

  const todos: TodoSummary[] = [
    makeTodo({
      id: 't-urgent-today',
      title: 'Ký tờ khai VAT tháng 11',
      priority: 1,
      tags: ['thue', 'gap'],
      listId: listA,
      dueOn: today,
      group: 'today',
    }),
    makeTodo({
      id: 't-p2-today',
      title: 'Gọi khách Minh',
      priority: 2,
      tags: ['khach-hang'],
      dueOn: today,
      group: 'today',
    }),
    makeTodo({
      id: 't-p4-today',
      title: 'Dọn dẹp ghi chú',
      priority: 4,
      dueOn: today,
      group: 'today',
    }),
    makeTodo({
      id: 't-no-date',
      title: 'Nghiên cứu quy trình mới',
      priority: 3,
      dueOn: null,
      group: 'none',
    }),
  ];

  const tasks: MyWorkTask[] = [
    makeTask({ id: 'task-overdue', title: 'Giao bản thiết kế', group: 'overdue', overdue: true }),
    makeTask({
      id: 'task-nodate',
      title: 'Cập nhật tài liệu nội bộ',
      due: null,
      group: 'none',
      overdue: false,
      project: null,
    }),
  ];

  it('applies the 3 built-in zero-setup VN Smart Filter presets accurately', () => {
    const urgentPreset = BUILTIN_SMART_FILTERS.find((p) => p.id === 'urgent_today')!;
    const urgent = applySmartFilterCriteria(todos, tasks, urgentPreset.criteria, {
      today,
      timeZone: DEFAULT_TIME_ZONE,
      listNamesById,
    });
    expect(urgent.todos.map((t) => t.id)).toEqual(['t-urgent-today', 't-p2-today']);
    expect(urgent.tasks).toEqual([]);

    const overdueTeamPreset = BUILTIN_SMART_FILTERS.find((p) => p.id === 'overdue_team')!;
    const overdueTeam = applySmartFilterCriteria(todos, tasks, overdueTeamPreset.criteria, {
      today,
      timeZone: DEFAULT_TIME_ZONE,
      listNamesById,
    });
    expect(overdueTeam.todos).toEqual([]);
    expect(overdueTeam.tasks.map((t) => t.id)).toEqual(['task-overdue']);

    const noDatePreset = BUILTIN_SMART_FILTERS.find((p) => p.id === 'no_date')!;
    const noDate = applySmartFilterCriteria(todos, tasks, noDatePreset.criteria, {
      today,
      timeZone: DEFAULT_TIME_ZONE,
      listNamesById,
    });
    expect(noDate.todos.map((t) => t.id)).toEqual(['t-no-date']);
    expect(noDate.tasks.map((t) => t.id)).toEqual(['task-nodate']);
  });

  it('applies custom filter combinations across tags, list, project, scope, and Vietnamese diacritic-insensitive query', () => {
    const byTagAndList = applySmartFilterCriteria(
      todos,
      tasks,
      { priorities: ['p1'], tags: ['thue', 'gap'], listId: listA, query: 'ke toan vat' },
      { today, timeZone: DEFAULT_TIME_ZONE, listNamesById },
    );
    expect(byTagAndList.todos.map((t) => t.id)).toEqual(['t-urgent-today']);
    expect(byTagAndList.tasks).toEqual([]);

    const byProjectNone = applySmartFilterCriteria(
      todos,
      tasks,
      { projectId: 'none', query: 'tai lieu' },
      { today, timeZone: DEFAULT_TIME_ZONE, listNamesById },
    );
    expect(byProjectNone.todos).toEqual([]);
    expect(byProjectNone.tasks.map((t) => t.id)).toEqual(['task-nodate']);

    const captured = buildCriteriaFromCurrentFilters({
      priorityFilter: 1,
      tagFilter: 'Gap',
      listFilter: 'inbox',
      projectFilter: '',
      searchQuery: '  hóa đơn  ',
    });
    expect(captured).toEqual({
      priorities: ['p1'],
      tags: ['gap'],
      listId: 'inbox',
      query: 'hóa đơn',
    });
  });
});

describe('computeWeeklyStreak deterministic calculation', () => {
  const today = '2026-12-12';

  it('computes 7-day completion count and consecutive daily streak ending today', () => {
    const summary = computeWeeklyStreak(
      [
        // Today (2026-12-12 VN): 2 items
        { doneAt: '2026-12-12T02:00:00.000Z' },
        { doneAt: '2026-12-12T08:30:00.000Z' },
        // Yesterday (2026-12-11 VN): 1 item
        { doneAt: '2026-12-11T04:00:00.000Z' },
        // 2 days ago (2026-12-10 VN): 1 item (23:30 VN = 16:30Z)
        { doneAt: '2026-12-10T16:30:00.000Z' },
        // Gap on 2026-12-09; item on 2026-12-07 still counts in 7-day window but not current streak
        { doneAt: '2026-12-07T03:00:00.000Z' },
        // Older than 7 days (2026-12-05 VN): excluded from 7-day window
        { doneAt: '2026-12-05T03:00:00.000Z' },
        // Null / invalid / future ignored
        { doneAt: null },
        { doneAt: 'not-a-date' },
        { doneAt: '2026-12-14T03:00:00.000Z' },
      ],
      today,
      DEFAULT_TIME_ZONE,
    );

    expect(summary.weeklyDoneCount).toBe(5);
    expect(summary.todayDoneCount).toBe(2);
    expect(summary.currentStreakDays).toBe(3);
    expect(summary.days).toHaveLength(7);
    expect(summary.days[0]?.date).toBe('2026-12-06');
    expect(summary.days[6]).toEqual({ date: '2026-12-12', count: 2 });
  });

  it('preserves active streak when today has 0 completions so far but yesterday had >= 1, and returns 0 when broken', () => {
    const preserved = computeWeeklyStreak(
      [
        { doneAt: '2026-12-11T05:00:00.000Z' },
        { doneAt: '2026-12-10T05:00:00.000Z' },
      ],
      today,
      DEFAULT_TIME_ZONE,
    );
    expect(preserved.todayDoneCount).toBe(0);
    expect(preserved.currentStreakDays).toBe(2);

    const broken = computeWeeklyStreak(
      [{ doneAt: '2026-12-09T05:00:00.000Z' }],
      today,
      DEFAULT_TIME_ZONE,
    );
    expect(broken.weeklyDoneCount).toBe(1);
    expect(broken.currentStreakDays).toBe(0);
  });
});

describe('MyWorkSmartFiltersStrip, MyWorkSmartFilterDialog & MyWorkStreakCard SSR', () => {
  const savedFilter: TodoFilterSummary = {
    id: '90000000-0000-4000-8000-000000000001',
    name: 'Việc P1 tuần này',
    icon: null,
    color: 'blue',
    pinned: true,
    sortOrder: 0,
    criteria: { priorities: ['p1'], dueBucket: 'next7' },
    revision: 1,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
  };

  it('renders VN presets, pinned saved filters, and writer controls in vi and en, and hides mutations for viewers', () => {
    const stripVi = renderWithIntl(
      'vi',
      <MyWorkSmartFiltersStrip
        savedFilters={[savedFilter]}
        activeFilter={{ kind: 'builtin', id: 'urgent_today' }}
        onSelectFilter={() => undefined}
        writer
        onOpenCreateDialog={() => undefined}
        onOpenEditDialog={() => undefined}
      />,
    );
    expect(stripVi).toContain('data-testid="my-work-smart-filters-strip"');
    expect(stripVi).toContain('Gấp hôm nay');
    expect(stripVi).toContain('Việc nhóm quá hạn');
    expect(stripVi).toContain('Không ngày hạn');
    expect(stripVi).toContain('Việc P1 tuần này');
    expect(stripVi).toContain('data-testid="smart-filter-save-btn"');
    expect(stripVi).toContain('data-testid="smart-filter-clear-btn"');

    const viewerHtml = renderWithIntl(
      'en',
      <MyWorkSmartFiltersStrip
        savedFilters={[savedFilter]}
        activeFilter={null}
        onSelectFilter={() => undefined}
        writer={false}
        onOpenCreateDialog={() => undefined}
        onOpenEditDialog={() => undefined}
      />,
    );
    expect(viewerHtml).toContain('Urgent today');
    expect(viewerHtml).not.toContain('data-testid="smart-filter-save-btn"');
    expect(viewerHtml).not.toContain(`data-testid="smart-filter-edit-${savedFilter.id}"`);
  });

  it('renders Smart Filter save modal with closeLabel and Weekly Streak card deterministically', () => {
    const dialogVi = renderWithIntl(
      'vi',
      <MyWorkSmartFilterDialog
        open
        mode="create"
        initialName=""
        initialColor="blue"
        initialPinned
        initialCriteria={{ priorities: ['p1'], dueBucket: 'today' }}
        pending={false}
        error={null}
        onOpenChange={() => undefined}
        onSubmit={() => undefined}
      />,
    );
    expect(dialogVi).toContain('data-testid="smart-filter-dialog"');
    expect(dialogVi).toContain('data-close-label="Đóng"');
    expect(dialogVi).toContain('Lưu bộ lọc thông minh');

    const streak = computeWeeklyStreak(
      [
        { doneAt: '2026-12-12T04:00:00.000Z' },
        { doneAt: '2026-12-11T04:00:00.000Z' },
      ],
      '2026-12-12',
      DEFAULT_TIME_ZONE,
    );
    const streakVi = renderWithIntl('vi', <MyWorkStreakCard summary={streak} today="2026-12-12" locale="vi" />);
    expect(streakVi).toContain('data-testid="my-work-streak-card"');
    expect(streakVi).toContain('Nhịp 7 ngày qua');
    expect(streakVi).toContain('2 việc xong');
    expect(streakVi).toContain('Chuỗi 2 ngày');
  });
});
