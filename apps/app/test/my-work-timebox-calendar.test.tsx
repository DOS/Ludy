// SPDX-License-Identifier: AGPL-3.0-only
// SSR/DOM rendering tests for MyWorkTimeboxCalendar (#8566, Epic #8564):
// verifies Timegrid (default) and Agenda layouts in vi/en, preserved legacy data-testid selectors,
// overlap conflict badges, Vietnamese public holiday headers, planned-hours meter, current-time line,
// overflow bucket, resize slider, keyboard slot picker, empty-slot panel, and viewer read-only gating.
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type MyWorkTask,
  type TodoSummary,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: String,
  takeOrgLeftNotice: () => null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="#mock-task" className={className}>
      {children}
    </a>
  ),
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (v: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        const renderEl = render as ReactElement<Record<string, unknown>>;
        return children === undefined
          ? cloneElement(renderEl, { ...rest, onClick })
          : cloneElement(renderEl, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

const { EmptySlotSchedulePanel, MyWorkTimeboxCalendar } = await import(
  '../src/components/my-work/my-work-timebox-calendar.tsx'
);
const { MyWorkSplitCalendarRail } = await import(
  '../src/components/my-work-split-calendar-rail.tsx'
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

const SPLIT_VN_HOURS: WorkingHours = {
  timeZone: DEFAULT_TIME_ZONE,
  windows: [1, 2, 3, 4, 5].flatMap((weekday) => [
    { weekday, start: 8 * 60, end: 12 * 60 },
    { weekday, start: 13 * 60 + 30, end: 17 * 60 + 30 },
  ]),
};

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

describe('MyWorkTimeboxCalendar & MyWorkSplitCalendarRail capacity UX and smart auto-place (#9783)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders daily capacity bars, warning/overload badges, holiday/weekend off badges, working-hours shading, and weekly summary strip in vi and en', () => {
    const weekDays = [
      '2026-04-27', // Mon: overloaded (9h / 8h)
      '2026-04-28', // Tue: tight (7h / 8h = 88%)
      '2026-04-29', // Wed: balanced (4h / 8h = 50%)
      '2026-04-30', // Thu: VN holiday (off_day)
      '2026-05-01', // Fri: VN holiday (off_day)
      '2026-05-02', // Sat: weekend (off_day)
      '2026-05-03', // Sun: weekend (off_day)
    ];
    const overloadedTodo = makeTodo({
      id: 'todo-over-1',
      title: 'Tổng hợp sổ sách tháng 4',
      dueOn: '2026-04-27',
      dueTime: '08:00',
      durationMinutes: 300,
    });
    const tightTodo = makeTodo({
      id: 'todo-tight-1',
      title: 'Rà soát hợp đồng nhà cung cấp',
      dueOn: '2026-04-28',
      dueTime: '08:00',
      durationMinutes: 420,
    });
    const balancedTodo = makeTodo({
      id: 'todo-bal-1',
      title: 'Lập kế hoạch bán hàng',
      dueOn: '2026-04-29',
      dueTime: '08:00',
      durationMinutes: 240,
    });
    const itemsByDay: Record<string, MyWorkCalendarItem[]> = {
      '2026-04-27': [
        {
          id: 'meeting:m-over',
          source: 'meeting',
          kind: 'meeting',
          day: '2026-04-27',
          startTime: '08:00',
          endTime: '12:00',
          startMin: 8 * 60,
          endMin: 12 * 60,
          durationMinutes: 240,
          title: 'Họp rà soát quý',
        },
        {
          id: 'todo:todo-over-1',
          source: 'todo',
          kind: 'todo',
          day: '2026-04-27',
          startTime: '13:30',
          endTime: '18:30',
          startMin: 13 * 60 + 30,
          endMin: 18 * 60 + 30,
          durationMinutes: 300,
          title: overloadedTodo.title,
          todo: overloadedTodo,
        },
      ],
      '2026-04-28': [
        {
          id: 'todo:todo-tight-1',
          source: 'todo',
          kind: 'todo',
          day: '2026-04-28',
          startTime: '08:00',
          endTime: '15:00',
          startMin: 8 * 60,
          endMin: 15 * 60,
          durationMinutes: 420,
          title: tightTodo.title,
          todo: tightTodo,
        },
      ],
      '2026-04-29': [
        {
          id: 'todo:todo-bal-1',
          source: 'todo',
          kind: 'todo',
          day: '2026-04-29',
          startTime: '08:00',
          endTime: '12:00',
          startMin: 8 * 60,
          endMin: 12 * 60,
          durationMinutes: 240,
          title: balancedTodo.title,
          todo: balancedTodo,
        },
      ],
    };

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <MyWorkTimeboxCalendar
          slug="demo"
          locale={locale}
          timeZone={DEFAULT_TIME_ZONE}
          today="2026-04-27"
          calendarMode="week"
          calendarAnchor="2026-04-27"
          days={weekDays}
          rangeLabel="Tuần 27/04/2026 đến 03/05/2026"
          itemsByDay={itemsByDay}
          unscheduledTodos={[
            makeTodo({
              id: 'todo-u1',
              title: 'Gửi hóa đơn điện tử',
              dueOn: '2026-04-29',
              dueTime: null,
              durationMinutes: 60,
              calendarEventId: null,
            }),
          ]}
          teamTasks={[makeTask({ id: 'task-u1', title: 'Duyệt đơn mua hàng' })]}
          workingHours={SPLIT_VN_HOURS}
          writer={true}
          projectsActive={true}
          timeblockPending={false}
          untimeblockPending={false}
          creatingMeetingPrepId={null}
          nowMs={Date.parse('2026-04-27T01:00:00.000Z')} // 08:00 VN
          onTimeblockTodo={() => {}}
          onUntimeblockTodo={() => {}}
          onCreateTimeblockedTodo={() => {}}
          onOpenEditTimeblock={() => {}}
          onScheduleTeamTask={() => {}}
          onOpenMeetingPrep={() => {}}
          onOpenVyPlanner={() => {}}
        />,
      );

      // Weekly summary strip + overloaded jump chip + @Vy planner button (no "Hỏi Ly")
      expect(html).toContain('data-testid="calendar-week-capacity-strip"');
      expect(html).toContain('data-testid="calendar-week-planned"');
      expect(html).toContain('data-testid="calendar-week-busy"');
      expect(html).toContain('data-testid="calendar-week-free"');
      expect(html).toContain('data-testid="calendar-overload-jump-2026-04-27"');
      expect(html).toContain('data-testid="calendar-week-vy-planner"');
      expect(html).toContain(locale === 'vi' ? 'Nhờ Vy sắp lịch tuần' : 'Plan week with Vy');
      expect(html).not.toContain('Hỏi Ly');

      // Daily capacity ratios, semantic tones, overload badge, holiday/weekend off badges
      expect(html).toContain('data-testid="calendar-capacity-meter-2026-04-27"');
      expect(html).toContain('data-capacity-status="overloaded"');
      expect(html).toContain('data-testid="calendar-overload-badge-2026-04-27"');
      expect(html).toContain(locale === 'vi' ? 'Quá tải' : 'Overloaded');
      expect(html).toContain(locale === 'vi' ? '9g / 8g' : '9h / 8h');
      expect(html).toContain('bg-destructive');

      expect(html).toContain('data-testid="calendar-capacity-meter-2026-04-28"');
      expect(html).toContain('data-capacity-status="tight"');
      expect(html).toContain(locale === 'vi' ? '7g / 8g' : '7h / 8h');
      expect(html).toContain('bg-warning');

      expect(html).toContain('data-testid="calendar-capacity-meter-2026-04-29"');
      expect(html).toContain('data-capacity-status="balanced"');
      expect(html).toContain(locale === 'vi' ? '4g / 8g' : '4h / 8h');
      expect(html).toContain('bg-primary');

      expect(html).toContain('data-testid="calendar-capacity-off-2026-04-30"');
      expect(html).toContain(locale === 'vi' ? 'Nghỉ lễ' : 'Off');
      expect(html).toContain('data-testid="calendar-capacity-off-2026-05-02"');

      // Working-hours shading: 07:00 before hours & 12:00 lunch shaded with bg-muted/35, 08:00 working unshaded
      expect(html).toMatch(/data-testid="timebox-slot-2026-04-28-07:00"[^>]*data-working-hour="false"/);
      expect(html).toMatch(/data-testid="timebox-slot-2026-04-28-12:00"[^>]*data-working-hour="false"/);
      expect(html).toMatch(/data-testid="timebox-slot-2026-04-28-08:00"[^>]*data-working-hour="true"/);
      expect(html).toMatch(/data-testid="timebox-slot-2026-04-30-09:00"[^>]*data-working-hour="false"/);
      expect(html).toContain('bg-muted/35');

      // 44px (min-h-11) smart auto-place buttons for todo and team task
      expect(html).toContain('data-testid="calendar-smart-schedule-todo-todo-u1"');
      expect(html).toContain('data-testid="calendar-smart-schedule-task-task-u1"');
      expect(html).toContain('min-h-11');
    }
  });

  it('mounts with FakeDomNode and runs 1-click smart auto-place, overloaded-day jump, @Vy trigger, and Split Rail capacity auto-place', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onTimeblockTodo = vi.fn();
    const onCreateTimeblockedTodo = vi.fn();
    const onOpenVyPlanner = vi.fn();
    const onSmartScheduleRail = vi.fn();

    const todoA = makeTodo({
      id: 'todo-smart-1',
      title: 'Gọi xác nhận lịch giao hàng',
      revision: 4,
      dueOn: '2026-04-28',
      dueTime: null,
      durationMinutes: 60,
      calendarEventId: null,
    });
    const teamTaskA = makeTask({ id: 'task-smart-1', title: 'Kiểm tra kho vận' });

    // On Tue 2026-04-28: 08:00-10:00 is blocked by a meeting, so next free 60m working slot is 10:00 (NOT hardcoded 09:00!)
    const itemsByDay: Record<string, MyWorkCalendarItem[]> = {
      '2026-04-27': [
        {
          id: 'meeting:m-mon',
          source: 'meeting',
          kind: 'meeting',
          day: '2026-04-27',
          startTime: '08:00',
          endTime: '12:00',
          startMin: 8 * 60,
          endMin: 12 * 60,
          durationMinutes: 240,
          title: 'Họp giao ban',
        },
        {
          id: 'todo:mon-heavy',
          source: 'todo',
          kind: 'todo',
          day: '2026-04-27',
          startTime: '13:30',
          endTime: '18:30',
          startMin: 13 * 60 + 30,
          endMin: 18 * 60 + 30,
          durationMinutes: 300,
          title: 'Việc nặng thứ 2',
          todo: makeTodo({ id: 'mon-heavy', dueOn: '2026-04-27', dueTime: '13:30', durationMinutes: 300 }),
        },
      ],
      '2026-04-28': [
        {
          id: 'meeting:m-tue',
          source: 'meeting',
          kind: 'meeting',
          day: '2026-04-28',
          startTime: '08:00',
          endTime: '10:00',
          startMin: 8 * 60,
          endMin: 10 * 60,
          durationMinutes: 120,
          title: 'Họp khách hàng sáng thứ 3',
        },
      ],
    };

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
          <div>
            <MyWorkTimeboxCalendar
              slug="demo"
              locale="vi"
              timeZone={DEFAULT_TIME_ZONE}
              today="2026-04-28"
              calendarMode="week"
              calendarAnchor="2026-04-28"
              days={['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03']}
              rangeLabel="Tuần 27/04/2026 đến 03/05/2026"
              itemsByDay={itemsByDay}
              unscheduledTodos={[todoA]}
              teamTasks={[teamTaskA]}
              workingHours={SPLIT_VN_HOURS}
              writer={true}
              projectsActive={true}
              timeblockPending={false}
              untimeblockPending={false}
              creatingMeetingPrepId={null}
              nowMs={Date.parse('2026-04-28T01:00:00.000Z')} // 08:00 VN on Tue
              onTimeblockTodo={onTimeblockTodo}
              onUntimeblockTodo={() => {}}
              onCreateTimeblockedTodo={onCreateTimeblockedTodo}
              onOpenEditTimeblock={() => {}}
              onScheduleTeamTask={() => {}}
              onOpenMeetingPrep={() => {}}
              onOpenVyPlanner={onOpenVyPlanner}
            />
            <MyWorkSplitCalendarRail
              day="2026-04-28"
              today="2026-04-28"
              dayHeading="Hôm nay, 28/04"
              items={itemsByDay['2026-04-28'] ?? []}
              unscheduledTodos={[todoA]}
              workingHours={SPLIT_VN_HOURS}
              timeZone={DEFAULT_TIME_ZONE}
              nowMs={Date.parse('2026-04-28T01:00:00.000Z')}
              loading={false}
              error={null}
              writer={true}
              vyOpen={false}
              onDayChange={() => {}}
              onOpenFullCalendar={() => {}}
              onOpenTodo={() => {}}
              onOpenTimeblock={() => {}}
              onQuickSchedule={() => {}}
              onSmartSchedule={onSmartScheduleRail}
              onOpenVyPlanner={onOpenVyPlanner}
            />
          </div>
        </IntlProvider>,
      );
    });

    // 1. 1-click "Tìm slot trống" for todo places at 10:00 (skipping 08:00-10:00 meeting) and has 44px min-h-11 + aria-label
    const smartTodoBtn = container.querySelector('[data-testid="calendar-smart-schedule-todo-todo-smart-1"]');
    expect(smartTodoBtn).not.toBeNull();
    expect(smartTodoBtn?.className).toContain('min-h-11');
    expect(smartTodoBtn?.getAttribute('aria-label')).toContain('Gọi xác nhận lịch giao hàng');
    await clickNode(smartTodoBtn);
    expect(onTimeblockTodo).toHaveBeenCalledWith({
      todoId: 'todo-smart-1',
      revision: 4,
      dueOn: '2026-04-28',
      dueTime: '10:00',
      durationMinutes: 60,
    });

    // 2. 1-click "Tìm slot trống" for team task creates a 30m focus block at 10:00 (not 09:00)
    const smartTaskBtn = container.querySelector('[data-testid="calendar-smart-schedule-task-task-smart-1"]');
    expect(smartTaskBtn).not.toBeNull();
    expect(smartTaskBtn?.className).toContain('min-h-11');
    await clickNode(smartTaskBtn);
    expect(onCreateTimeblockedTodo).toHaveBeenCalledWith({
      title: 'Kiểm tra kho vận',
      dueOn: '2026-04-28',
      dueTime: '10:00',
      durationMinutes: 30,
    });

    // 3. Clicking overloaded-day jump chip highlights Mon 2026-04-27 column header
    const jumpChip = container.querySelector('[data-testid="calendar-overload-jump-2026-04-27"]');
    await clickNode(jumpChip);
    const monHeader = container.querySelector('[data-testid="calendar-day-header-2026-04-27"]');
    expect(monHeader?.className).toContain('ring-destructive/60');

    // 4. Weekly @Vy planner button fires onOpenVyPlanner
    await clickNode(container.querySelector('[data-testid="calendar-week-vy-planner"]'));
    expect(onOpenVyPlanner).toHaveBeenCalledTimes(1);

    // 5. Split Calendar Rail shows 2g / 8g ratio and 1-click smart schedule places at 10:00
    expect(container.querySelector('[data-testid="split-rail-capacity-ratio"]')?.textContent).toBe('2g / 8g');
    const railSmartBtn = container.querySelector('[data-testid="split-rail-smart-schedule-todo-smart-1"]');
    expect(railSmartBtn?.className).toContain('min-h-11');
    await clickNode(railSmartBtn);
    expect(onSmartScheduleRail).toHaveBeenCalledWith({
      todo: todoA,
      dueOn: '2026-04-28',
      dueTime: '10:00',
      durationMinutes: 60,
    });
  });

  it('guards viewer read-only mode in week view, fires onNoFreeSlot on holiday-only view, preserves explicit dueOn on quick preset, and hides split-rail capacity while loading', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const onNoFreeSlot = vi.fn();
    const onOpenEditTimeblock = vi.fn();
    const onTimeblockTodo = vi.fn();
    const onSmartScheduleRail = vi.fn();

    const datedTodo = makeTodo({
      id: 'todo-dated-1',
      title: 'Ký biên bản bàn giao',
      revision: 3,
      dueOn: '2026-04-30', // Holiday (0 capacity)
      dueTime: null,
      durationMinutes: 30,
      calendarEventId: null,
    });

    // Viewer week mode hides @Vy planner and smart-schedule write controls
    const viewerHtml = renderWithIntl(
      'vi',
      <MyWorkTimeboxCalendar
        slug="demo"
        locale="vi"
        timeZone={DEFAULT_TIME_ZONE}
        today="2026-04-28"
        calendarMode="week"
        calendarAnchor="2026-04-28"
        days={['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30', '2026-05-01', '2026-05-02', '2026-05-03']}
        rangeLabel="Tuần 27/04/2026 đến 03/05/2026"
        itemsByDay={{}}
        unscheduledTodos={[datedTodo]}
        teamTasks={[makeTask({ id: 'task-v1' })]}
        workingHours={SPLIT_VN_HOURS}
        writer={false}
        projectsActive={true}
        timeblockPending={false}
        untimeblockPending={false}
        creatingMeetingPrepId={null}
        onTimeblockTodo={() => {}}
        onUntimeblockTodo={() => {}}
        onCreateTimeblockedTodo={() => {}}
        onOpenEditTimeblock={() => {}}
        onScheduleTeamTask={() => {}}
        onOpenMeetingPrep={() => {}}
        onOpenVyPlanner={() => {}}
      />,
    );
    expect(viewerHtml).toContain('data-testid="calendar-week-capacity-strip"');
    expect(viewerHtml).not.toContain('data-testid="calendar-week-vy-planner"');
    expect(viewerHtml).not.toContain('data-testid="calendar-smart-schedule-todo-todo-dated-1"');
    expect(viewerHtml).not.toContain('data-testid="calendar-smart-schedule-task-task-v1"');

    // Mounted holiday-only view: Smart Schedule calls onNoFreeSlot + falls back to edit dialog;
    // quick-preset 30p preserves explicit dueOn ('2026-04-30') without silently shifting day;
    // Split Rail hides capacity and ignores smart-schedule click while loading=true.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
          <div>
            <MyWorkTimeboxCalendar
              slug="demo"
              locale="vi"
              timeZone={DEFAULT_TIME_ZONE}
              today="2026-04-30"
              calendarMode="day"
              calendarAnchor="2026-04-30"
              days={['2026-04-30']}
              rangeLabel="Lịch ngày 30/04/2026"
              itemsByDay={{}}
              unscheduledTodos={[datedTodo]}
              workingHours={SPLIT_VN_HOURS}
              writer={true}
              projectsActive={true}
              timeblockPending={false}
              untimeblockPending={false}
              creatingMeetingPrepId={null}
              nowMs={Date.parse('2026-04-30T01:00:00.000Z')}
              onTimeblockTodo={onTimeblockTodo}
              onUntimeblockTodo={() => {}}
              onCreateTimeblockedTodo={() => {}}
              onOpenEditTimeblock={onOpenEditTimeblock}
              onScheduleTeamTask={() => {}}
              onOpenMeetingPrep={() => {}}
              onNoFreeSlot={onNoFreeSlot}
            />
            <MyWorkSplitCalendarRail
              day="2026-04-28"
              today="2026-04-28"
              dayHeading="Hôm nay, 28/04"
              items={[]}
              unscheduledTodos={[datedTodo]}
              workingHours={SPLIT_VN_HOURS}
              timeZone={DEFAULT_TIME_ZONE}
              loading={true}
              error={null}
              writer={true}
              vyOpen={false}
              onDayChange={() => {}}
              onOpenFullCalendar={() => {}}
              onOpenTodo={() => {}}
              onOpenTimeblock={() => {}}
              onQuickSchedule={() => {}}
              onSmartSchedule={onSmartScheduleRail}
              onOpenVyPlanner={() => {}}
            />
          </div>
        </IntlProvider>,
      );
    });

    await clickNode(container.querySelector('[data-testid="calendar-smart-schedule-todo-todo-dated-1"]'));
    expect(onNoFreeSlot).toHaveBeenCalledTimes(1);
    expect(onOpenEditTimeblock).toHaveBeenCalledWith(datedTodo, '2026-04-30', '09:00');

    await clickNode(container.querySelector('[data-testid="calendar-quick-preset-todo-dated-1-30"]'));
    expect(onTimeblockTodo).toHaveBeenCalledWith({
      todoId: 'todo-dated-1',
      revision: 3,
      dueOn: '2026-04-30',
      dueTime: '09:00',
      durationMinutes: 30,
    });

    // While loading=true, capacity bar is hidden and smart schedule button is disabled
    expect(container.querySelector('[data-testid="split-rail-capacity"]')).toBeNull();
    const loadingRailBtn = container.querySelector('[data-testid="split-rail-smart-schedule-todo-dated-1"]');
    expect(loadingRailBtn?.disabled).toBe(true);
    await clickNode(loadingRailBtn);
    expect(onSmartScheduleRail).not.toHaveBeenCalled();
  });
});

describe('MyWorkTimeboxCalendar obscured-slot WCAG target-size guard (#10941)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('disables obscured slot buttons behind short overflowing and fractional blocks while keeping open slots interactive', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const smartTodo = makeTodo({
      id: 'todo-smart-30',
      title: 'Rà soát hợp đồng W29A',
      dueOn: '2026-12-21',
      dueTime: '08:30',
      durationMinutes: 30,
    });
    const fractionalTodo = makeTodo({
      id: 'todo-frac-45',
      title: 'Kiểm tra ngân sách quý W29A',
      dueOn: '2026-12-21',
      dueTime: '15:00',
      durationMinutes: 45,
    });

    const itemsByDay: Record<string, MyWorkCalendarItem[]> = {
      '2026-12-21': [
        {
          id: 'todo:todo-smart-30',
          source: 'todo',
          kind: 'todo',
          day: '2026-12-21',
          startTime: '08:30',
          endTime: '09:00',
          startMin: 8 * 60 + 30,
          endMin: 9 * 60,
          durationMinutes: 30,
          title: smartTodo.title,
          todo: smartTodo,
        },
        {
          id: 'todo:todo-frac-45',
          source: 'todo',
          kind: 'todo',
          day: '2026-12-21',
          startTime: '15:00',
          endTime: '15:45',
          startMin: 15 * 60,
          endMin: 15 * 60 + 45,
          durationMinutes: 45,
          title: fractionalTodo.title,
          todo: fractionalTodo,
        },
      ],
    };

    const originalResizeObserver = globalThis.ResizeObserver;
    const resizeCallbacks: Array<() => void> = [];
    class MockResizeObserver {
      private readonly cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
        resizeCallbacks.push(this.cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;

    try {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <MyWorkTimeboxCalendar
              slug="demo"
              locale="vi"
              timeZone={DEFAULT_TIME_ZONE}
              today="2026-12-21"
              calendarMode="week"
              calendarAnchor="2026-12-21"
              days={['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']}
              rangeLabel="Tuần 21/12/2026 đến 27/12/2026"
              itemsByDay={itemsByDay}
              unscheduledTodos={[]}
              writer={true}
              projectsActive={true}
              timeblockPending={false}
              untimeblockPending={false}
              creatingMeetingPrepId={null}
              nowMs={Date.parse('2026-12-21T01:21:00.000Z')}
              onTimeblockTodo={() => {}}
              onUntimeblockTodo={() => {}}
              onCreateTimeblockedTodo={() => {}}
              onOpenEditTimeblock={() => {}}
              onScheduleTeamTask={() => {}}
              onOpenMeetingPrep={() => {}}
            />
          </IntlProvider>,
        );
      });

      const slot0800 = container.querySelector('[data-testid="timebox-slot-2026-12-21-08:00"]');
      const slot0830 = container.querySelector('[data-testid="timebox-slot-2026-12-21-08:30"]');
      const slot0900 = container.querySelector('[data-testid="timebox-slot-2026-12-21-09:00"]');
      const slot0930 = container.querySelector('[data-testid="timebox-slot-2026-12-21-09:30"]');
      const slot1500 = container.querySelector('[data-testid="timebox-slot-2026-12-21-15:00"]');
      const slot1530 = container.querySelector('[data-testid="timebox-slot-2026-12-21-15:30"]');
      const slot1600 = container.querySelector('[data-testid="timebox-slot-2026-12-21-16:00"]');

      // 08:30-09:00 interactive todo card obscures both 08:30 and 09:00; 15:00-15:45 obscures 15:00 and 15:30.
      expect(slot0800?.disabled).toBe(false);
      expect(slot0800?.getAttribute('data-slot-obscured')).toBeNull();
      expect(slot0830?.disabled).toBe(true);
      expect(slot0830?.getAttribute('data-slot-obscured')).toBe('true');
      expect(slot0900?.disabled).toBe(true);
      expect(slot0900?.getAttribute('data-slot-obscured')).toBe('true');
      expect(slot0900?.getAttribute('data-working-hour')).toBe('true');
      expect(slot0930?.disabled).toBe(false);
      expect(slot1500?.disabled).toBe(true);
      expect(slot1530?.disabled).toBe(true);
      expect(slot1600?.disabled).toBe(false);

      // Open slot 08:00 remains clickable and opens EmptySlotSchedulePanel.
      await clickNode(slot0800);
      expect(container.querySelector('[data-testid="timebox-slot-popover"]')).not.toBeNull();

      // Simulate real stacked browser layout where a wrapped card overflows >= 24px into 09:30 as well.
      const dayCol = container.querySelector('[data-testid="calendar-day-2026-12-21"]');
      const slotButtons = (dayCol?.querySelectorAll('button') ?? []).filter((btn) =>
        (btn.getAttribute('data-testid') ?? '').startsWith('timebox-slot-2026-12-21-'),
      );
      expect(slotButtons).toHaveLength(28);
      slotButtons.forEach((btn, idx) => {
        const top = idx * 44;
        btn.getBoundingClientRect = () => ({
          top,
          bottom: top + 44,
          left: 0,
          right: 160,
          width: 160,
          height: 44,
          x: 0,
          y: top,
        });
      });
      const cards = dayCol?.querySelectorAll('[data-timebox-block-card]') ?? [];
      expect(cards.length).toBe(2);
      // Slot index 3 = 08:30 (y=132..176), 4 = 09:00 (176..220), 5 = 09:30 (220..264).
      // Make first card tall (y=134..250 -> covers 30px of 09:30, leaving only 14px < 25px).
      cards[0]!.getBoundingClientRect = () => ({
        top: 134,
        bottom: 250,
        left: 2,
        right: 158,
        width: 156,
        height: 116,
        x: 2,
        y: 134,
      });
      // Second card at 15:00 (slot index 16, y=704..792): stays within 15:00-15:59, does not spill into 16:00.
      cards[1]!.getBoundingClientRect = () => ({
        top: 706,
        bottom: 786,
        left: 2,
        right: 158,
        width: 156,
        height: 80,
        x: 2,
        y: 706,
      });

      await act(async () => {
        for (const cb of resizeCallbacks) cb();
      });

      expect(slot0930?.disabled).toBe(true);
      expect(slot0930?.getAttribute('data-slot-obscured')).toBe('true');
      expect(slot1600?.disabled).toBe(false);
      expect(slot1600?.getAttribute('data-slot-obscured')).toBeNull();
    } finally {
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = originalResizeObserver;
    }
  });
});
