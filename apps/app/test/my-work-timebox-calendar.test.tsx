// SPDX-License-Identifier: AGPL-3.0-only
// SSR/DOM rendering tests for MyWorkTimeboxCalendar (#8566, Epic #8564):
// verifies Timegrid (default) and Agenda layouts in vi/en, preserved legacy data-testid selectors,
// overlap conflict badges, Vietnamese public holiday headers, planned-hours meter, current-time line,
// overflow bucket, resize slider, keyboard slot picker, empty-slot panel, and viewer read-only gating.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type MyWorkTask,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="#mock-task" className={className}>
      {children}
    </a>
  ),
}));

const { EmptySlotSchedulePanel, MyWorkTimeboxCalendar } = await import(
  '../src/components/my-work/my-work-timebox-calendar.tsx'
);

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

function makeTodo(overrides: Partial<TodoSummary> = {}): TodoSummary {
  return {
    id: 'todo-scheduled-1',
    title: 'Kiểm tra công nợ Q2',
    status: 'open',
    priority: 2,
    tags: [],
    listId: null,
    sectionId: null,
    dueOn: '2026-04-30',
    dueAt: '2026-04-30T02:00:00.000Z',
    dueTime: '09:00',
    deadlineDate: null,
    durationMinutes: 60,
    calendarEventId: 'cal-todo-1',
    timeZone: DEFAULT_TIME_ZONE,
    remindAt: null,
    group: 'today',
    overdue: false,
    steps: { done: 0, total: 0 },
    sourceNoteId: null,
    sourceNote: null,
    taskId: null,
    recurrence: null,
    seriesId: null,
    tainted: false,
    revision: 2,
    createdAt: '2026-04-29T01:00:00.000Z',
    updatedAt: '2026-04-29T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<MyWorkTask> = {}): MyWorkTask {
  return {
    id: 'task-team-1',
    title: 'Chốt hợp đồng đại lý',
    status: 'open',
    positionId: 'pos-1',
    due: '2026-04-30T07:00:00.000Z',
    group: 'today',
    overdue: false,
    tainted: false,
    project: { id: 'proj-1', name: 'Ra mắt Q2' },
    ...overrides,
  };
}

function makeSampleItems(): Record<string, MyWorkCalendarItem[]> {
  const conflictTodo = makeTodo({
    id: 'todo-conflict-1',
    title: 'Soạn báo cáo thuế',
    dueTime: '09:00',
    durationMinutes: 60,
  });
  const cleanTodo = makeTodo({
    id: 'todo-clean-2',
    title: 'Gọi xác nhận đơn hàng',
    dueTime: '14:00',
    durationMinutes: 30,
  });
  const earlyTodo = makeTodo({
    id: 'todo-early-3',
    title: 'Kiểm kho sáng sớm',
    dueTime: '05:30',
    durationMinutes: 30,
  });
  const teamTask = makeTask();

  return {
    '2026-04-30': [
      {
        id: 'todo:todo-early-3',
        source: 'todo',
        kind: 'todo',
        day: '2026-04-30',
        startTime: '05:30',
        endTime: '06:00',
        startMin: 330,
        endMin: 360,
        durationMinutes: 30,
        title: earlyTodo.title,
        todo: earlyTodo,
      },
      {
        id: 'todo:todo-conflict-1',
        source: 'todo',
        kind: 'todo',
        day: '2026-04-30',
        startTime: '09:00',
        endTime: '10:00',
        startMin: 540,
        endMin: 600,
        durationMinutes: 60,
        title: conflictTodo.title,
        todo: conflictTodo,
      },
      {
        id: 'meeting:m-1',
        source: 'meeting',
        kind: 'meeting',
        day: '2026-04-30',
        startTime: '09:30',
        endTime: '10:30',
        startMin: 570,
        endMin: 630,
        durationMinutes: 60,
        title: 'Họp giao ban tuần',
      },
      {
        id: 'todo:todo-clean-2',
        source: 'todo',
        kind: 'todo',
        day: '2026-04-30',
        startTime: '14:00',
        endTime: '14:30',
        startMin: 840,
        endMin: 870,
        durationMinutes: 30,
        title: cleanTodo.title,
        todo: cleanTodo,
      },
      {
        id: 'task:task-team-1',
        source: 'team_task',
        kind: 'team_task',
        day: '2026-04-30',
        startTime: '15:00',
        endTime: '15:30',
        startMin: 900,
        endMin: 930,
        durationMinutes: 30,
        title: teamTask.title,
        task: teamTask,
      },
    ],
  };
}

describe('MyWorkTimeboxCalendar SSR rendering (#8566)', () => {
  const unscheduled = [
    makeTodo({
      id: 'todo-unscheduled-1',
      title: 'Gửi báo giá khách B',
      dueTime: null,
      durationMinutes: null,
      calendarEventId: null,
    }),
  ];
  const teamTasks = [makeTask()];
  const noop = () => {};

  it('renders Timegrid default layout with VN holiday header, planned meter, conflict badge, resize slider, and preserved testids in vi and en', () => {
    const itemsByDay = makeSampleItems();

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderWithIntl(
        locale,
        <MyWorkTimeboxCalendar
          slug="demo"
          locale={locale}
          timeZone={DEFAULT_TIME_ZONE}
          today="2026-04-30"
          calendarMode="day"
          calendarAnchor="2026-04-30"
          days={['2026-04-30']}
          rangeLabel="Lịch ngày 30/04/2026"
          itemsByDay={itemsByDay}
          unscheduledTodos={unscheduled}
          teamTasks={teamTasks}
          writer={true}
          projectsActive={true}
          timeblockPending={false}
          untimeblockPending={false}
          creatingMeetingPrepId={null}
          nowMs={Date.parse('2026-04-30T04:00:00.000Z')} // 11:00 VN
          onTimeblockTodo={noop}
          onUntimeblockTodo={noop}
          onCreateTimeblockedTodo={noop}
          onOpenEditTimeblock={noop}
          onScheduleTeamTask={noop}
          onOpenMeetingPrep={noop}
        />,
      );

      // Layout switcher & timegrid
      expect(html).toContain('data-testid="calendar-range-label"');
      expect(html).toContain('data-testid="calendar-layout-switcher"');
      expect(html).toContain('data-testid="calendar-layout-timegrid"');
      expect(html).toContain('data-testid="calendar-layout-agenda"');
      expect(html).toContain('data-testid="calendar-timegrid"');
      expect(html).toContain('data-testid="calendar-day-2026-04-30"');
      expect(html).toContain('data-testid="timebox-slot-2026-04-30-07:00"');
      expect(html).toContain('data-testid="timebox-slot-2026-04-30-20:30"');

      // VN public holiday header + daily planned meter (30 + 60 + 30 = 120m = 2h) + current-time line
      expect(html).toContain('data-testid="calendar-holiday-badge-2026-04-30"');
      expect(html).toContain('Ngày Giải phóng miền Nam');
      expect(html).toContain('data-testid="calendar-planned-meter-2026-04-30"');
      expect(html).toContain(locale === 'vi' ? 'Đã xếp: 2g' : 'Planned: 2h');
      expect(html).toContain('data-testid="calendar-current-time-line"');

      // Overflow bucket for 05:30 item sits in its own dedicated row BEFORE calendar-hourly-body (keeps y=0 aligned with hour axis)
      expect(html).toContain('data-testid="calendar-overflow-row"');
      expect(html).toContain('data-testid="calendar-overflow-2026-04-30"');
      expect(html).toContain('Kiểm kho sáng sớm');
      const overflowRowIdx = html.indexOf('data-testid="calendar-overflow-row"');
      const overflowCellIdx = html.indexOf('data-testid="calendar-overflow-2026-04-30"');
      const hourlyBodyIdx = html.indexOf('data-testid="calendar-hourly-body"');
      const dayColumnIdx = html.indexOf('data-testid="calendar-day-2026-04-30"');
      expect(overflowRowIdx).toBeGreaterThan(-1);
      expect(overflowCellIdx).toBeGreaterThan(overflowRowIdx);
      expect(hourlyBodyIdx).toBeGreaterThan(overflowCellIdx);
      expect(dayColumnIdx).toBeGreaterThan(hourlyBodyIdx);

      // Conflict badge ONLY on conflicting to-do, NOT on non-conflicting to-do
      expect(html).toContain('data-testid="calendar-conflict-badge-todo-conflict-1"');
      expect(html).toContain(messages.myWork.calendar.conflictBadge);
      expect(html).not.toContain('data-testid="calendar-conflict-badge-todo-clean-2"');

      // Preserved legacy testids + resize handle & duration trigger
      expect(html).toContain('data-testid="calendar-item-todo"');
      expect(html).toContain('data-testid="calendar-item-meeting"');
      expect(html).toContain('data-testid="calendar-item-team_task"');
      expect(html).toContain('data-testid="calendar-duration-trigger-todo-conflict-1"');
      expect(html).toContain('data-testid="calendar-edit-timeblock-todo-conflict-1"');
      expect(html).toContain('data-testid="calendar-untimeblock-todo-conflict-1"');
      expect(html).toContain('data-testid="calendar-resize-handle-todo-conflict-1"');
      expect(html).toContain('role="slider"');
      expect(html).toContain('data-testid="calendar-focus-block-task-team-1"');
      expect(html).toContain('data-testid="calendar-meeting-prep-meeting:m-1"');

      // Unscheduled tray (personal to-dos + quick chips + keyboard slot picker + team tasks)
      expect(html).toContain('data-testid="calendar-unscheduled-queue"');
      expect(html).toContain('data-testid="calendar-unscheduled-todo-unscheduled-1"');
      expect(html).toContain('data-testid="calendar-quick-preset-todo-unscheduled-1-30"');
      expect(html).toContain('data-testid="calendar-quick-preset-todo-unscheduled-1-60"');
      expect(html).toContain('data-testid="calendar-open-timeblock-todo-unscheduled-1"');
      expect(html).toContain('data-testid="calendar-unscheduled-team-tasks"');
      expect(html).toContain('data-testid="calendar-quick-schedule-task-task-team-1"');
    }
  });

  it('renders Agenda layout preserving all legacy selectors, holiday badges, and conflict badges', () => {
    const html = renderWithIntl(
      'vi',
      <MyWorkTimeboxCalendar
        slug="demo"
        locale="vi"
        timeZone={DEFAULT_TIME_ZONE}
        today="2026-04-30"
        calendarMode="week"
        calendarAnchor="2026-04-30"
        days={['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03']}
        rangeLabel="Tuần 27/04/2026 đến 03/05/2026"
        itemsByDay={makeSampleItems()}
        unscheduledTodos={unscheduled}
        teamTasks={teamTasks}
        writer={true}
        projectsActive={true}
        timeblockPending={false}
        untimeblockPending={false}
        creatingMeetingPrepId={null}
        defaultLayout="agenda"
        onTimeblockTodo={noop}
        onUntimeblockTodo={noop}
        onCreateTimeblockedTodo={noop}
        onOpenEditTimeblock={noop}
        onScheduleTeamTask={noop}
        onOpenMeetingPrep={noop}
      />,
    );

    expect(html).toContain('data-testid="calendar-agenda-list"');
    expect(html).toContain('data-testid="calendar-day-2026-04-30"');
    expect(html).toContain('data-testid="calendar-day-2026-05-01"');
    expect(html).toContain('data-testid="calendar-holiday-badge-2026-04-30"');
    expect(html).toContain('data-testid="calendar-holiday-badge-2026-05-01"');
    expect(html).toContain('Ngày Quốc tế Lao động');
    expect(html).toContain('data-testid="calendar-conflict-badge-todo-conflict-1"');
    expect(html).toContain('data-testid="calendar-item-todo"');
    expect(html).toContain('data-testid="calendar-untimeblock-todo-conflict-1"');
  });

  it('hides write controls when writer is false (viewer read-only mode)', () => {
    const html = renderWithIntl(
      'vi',
      <MyWorkTimeboxCalendar
        slug="demo"
        locale="vi"
        timeZone={DEFAULT_TIME_ZONE}
        today="2026-04-30"
        calendarMode="day"
        calendarAnchor="2026-04-30"
        days={['2026-04-30']}
        rangeLabel="Lịch ngày 30/04/2026"
        itemsByDay={makeSampleItems()}
        unscheduledTodos={unscheduled}
        teamTasks={teamTasks}
        writer={false}
        projectsActive={true}
        timeblockPending={false}
        untimeblockPending={false}
        creatingMeetingPrepId={null}
        onTimeblockTodo={noop}
        onUntimeblockTodo={noop}
        onCreateTimeblockedTodo={noop}
        onOpenEditTimeblock={noop}
        onScheduleTeamTask={noop}
        onOpenMeetingPrep={noop}
      />,
    );

    expect(html).toContain('data-testid="calendar-timegrid"');
    expect(html).not.toContain('data-testid="calendar-edit-timeblock-todo-conflict-1"');
    expect(html).not.toContain('data-testid="calendar-untimeblock-todo-conflict-1"');
    expect(html).not.toContain('data-testid="calendar-resize-handle-todo-conflict-1"');
    expect(html).not.toContain('data-testid="calendar-quick-preset-todo-unscheduled-1-30"');
    expect(html).not.toContain('data-testid="calendar-open-timeblock-todo-unscheduled-1"');
    expect(html).not.toContain('data-testid="calendar-unscheduled-team-tasks"');
  });

  it('renders EmptySlotSchedulePanel with quick-create form, 6 duration pills, and unscheduled pick list in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <EmptySlotSchedulePanel
          day="2026-04-30"
          time="10:30"
          locale={locale}
          unscheduledTodos={unscheduled}
          pending={false}
          onPickTodo={noop}
          onCreateTodo={noop}
        />,
      );
      expect(html).toContain('data-testid="timebox-slot-popover"');
      expect(html).toContain('10:30');
      expect(html).toContain('data-testid="timebox-slot-create-input"');
      expect(html).toContain('data-testid="timebox-slot-create-submit"');
      expect(html).toContain('data-testid="timebox-slot-pick-todo-todo-unscheduled-1"');
      for (const mins of [15, 30, 45, 60, 90, 120]) {
        expect(html).toContain(`data-testid="timebox-slot-duration-${mins}"`);
      }
    }
  });
});
