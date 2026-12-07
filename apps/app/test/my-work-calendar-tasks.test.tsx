// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15C Slice 2 (#7085, Refs #7083): Project/Team Tasks on My Work Calendar & Split Calendar Rail,
// 1-click personal focus block defaults, and Apple Calendar onboarding polish in ExternalCalendars.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  TODO_TITLE_MAX,
  type CalendarConnectionView,
  type MyWorkTask,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  focusBlockDefaultsForTask,
  mergeMyWorkCalendarItems,
  type MyWorkCalendarItem,
} from '../src/lib/my-work.ts';

const apiState = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: apiState.qc,
    getCurrentOrg: () => 'demo-org',
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/components/linked-meetings.tsx', () => ({
  meetingsInstalled: () => false,
}));

const { MyWorkSplitCalendarRail } = await import('../src/components/my-work-split-calendar-rail.tsx');
const { ExternalCalendars } = await import('../src/routes/calendar-connections.tsx');

function makeTask(over: Partial<MyWorkTask> = {}): MyWorkTask {
  return {
    id: 'task-1',
    title: 'Chốt bảng giá quý 4',
    status: 'open',
    positionId: 'pos-1',
    due: '2026-12-07T07:00:00.000Z', // 14:00 in Asia/Ho_Chi_Minh
    group: 'today',
    overdue: false,
    tainted: false,
    project: { id: 'proj-1', name: 'Ra mắt Q4' },
    ...over,
  };
}

function makeTodo(over: Partial<TodoSummary> = {}): TodoSummary {
  return {
    id: 'todo-1',
    title: 'Kiểm tra công nợ',
    status: 'open',
    priority: 3,
    tags: [],
    listId: null,
    sectionId: null,
    dueOn: '2026-12-07',
    dueAt: null,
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
    revision: 1,
    createdAt: '2026-12-06T01:00:00.000Z',
    updatedAt: '2026-12-06T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...over,
  };
}

function renderExternalCalendars(
  opts: {
    providers?: string[];
    caldavAvailable?: boolean;
    connections?: CalendarConnectionView[];
    canEdit?: boolean;
    locale?: 'vi' | 'en';
  } = {},
): string {
  const {
    providers = ['google_calendar', 'microsoft_calendar'],
    caldavAvailable = true,
    connections = [],
    canEdit = true,
    locale = 'vi',
  } = opts;
  apiState.qc.setQueryData(['calendar', 'providers'], providers);
  apiState.qc.setQueryData(['calendar', 'caldavAvailable'], caldavAvailable);
  apiState.qc.setQueryData(['calendar', 'connections'], connections);
  return renderToStaticMarkup(
    <QueryClientProvider client={apiState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <ExternalCalendars canEdit={canEdit} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('mergeMyWorkCalendarItems with team tasks (#7085)', () => {
  it('merges assigned team tasks with due timestamps chronologically alongside personal to-dos', () => {
    const personalTodo = makeTodo();
    const dueTask = makeTask();
    const undatedTask = makeTask({ id: 'task-nodue', title: 'Việc không hạn', due: null });
    const otherDayTask = makeTask({ id: 'task-other', title: 'Việc ngày khác', due: '2026-12-09T03:00:00.000Z' });

    const byDay = mergeMyWorkCalendarItems({
      days: ['2026-12-07', '2026-12-08'],
      timeZone: DEFAULT_TIME_ZONE,
      todos: [personalTodo],
      tasks: [dueTask, undatedTask, otherDayTask],
      events: [],
      agendaEvents: [],
    });

    const items = byDay['2026-12-07'] ?? [];
    expect(items).toHaveLength(2);
    expect(items[0]?.source).toBe('todo');
    expect(items[1]).toMatchObject({
      id: 'task:task-1',
      source: 'team_task',
      kind: 'team_task',
      day: '2026-12-07',
      startTime: '14:00',
      endTime: '14:30',
      durationMinutes: 30,
      title: 'Chốt bảng giá quý 4',
    });
    expect(items[1]?.task?.project?.name).toBe('Ra mắt Q4');
    expect(byDay['2026-12-08']).toEqual([]);
  });

  it('remains backwards compatible when tasks is omitted and marks hidden chars on tainted tasks', () => {
    const withoutTasks = mergeMyWorkCalendarItems({
      days: ['2026-12-07'],
      timeZone: DEFAULT_TIME_ZONE,
      todos: [makeTodo()],
      events: [],
      agendaEvents: [],
    });
    expect(withoutTasks['2026-12-07']).toHaveLength(1);

    const taintedTask = makeTask({ id: 'task-tainted', title: 'Báo cáo\u202Eẩn', tainted: true });
    const withTainted = mergeMyWorkCalendarItems({
      days: ['2026-12-07'],
      timeZone: DEFAULT_TIME_ZONE,
      todos: [],
      tasks: [taintedTask],
      events: [],
      agendaEvents: [],
    });
    expect(withTainted['2026-12-07']?.[0]?.title).toContain('U+202E');
  });

  it('builds clean personal focus block defaults from team task calendar items', () => {
    const task = makeTask();
    const item: MyWorkCalendarItem = {
      id: 'task:task-1',
      source: 'team_task',
      kind: 'team_task',
      day: '2026-12-07',
      startTime: '14:00',
      endTime: '14:30',
      startMin: 840,
      endMin: 870,
      durationMinutes: 30,
      title: task.title,
      task,
    };
    expect(focusBlockDefaultsForTask(item)).toEqual({
      title: 'Chốt bảng giá quý 4',
      dueOn: '2026-12-07',
      dueTime: '14:00',
      durationMinutes: 30,
    });

    // Midnight or end-of-day deadlines fall back to 09:00 so the dialog opens in working hours.
    expect(focusBlockDefaultsForTask({ ...item, startTime: '00:00' }).dueTime).toBe('09:00');
    expect(focusBlockDefaultsForTask({ ...item, startTime: '23:59' }).dueTime).toBe('09:00');

    const longTitle = 'A'.repeat(TODO_TITLE_MAX + 40);
    expect(focusBlockDefaultsForTask({ ...item, task: makeTask({ title: longTitle }), title: longTitle }).title).toHaveLength(TODO_TITLE_MAX);
  });
});

describe('MyWorkSplitCalendarRail team tasks rendering (#7085)', () => {
  it('renders team task badge, project badge, and 1-click focus block trigger in vi and en', () => {
    const task = makeTask();
    const items = mergeMyWorkCalendarItems({
      days: ['2026-12-07'],
      timeZone: DEFAULT_TIME_ZONE,
      todos: [makeTodo()],
      tasks: [task],
      events: [],
      agendaEvents: [],
    })['2026-12-07'] ?? [];

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <MyWorkSplitCalendarRail
            day="2026-12-07"
            today="2026-12-07"
            dayHeading="07/12"
            items={items}
            unscheduledTodos={[]}
            loading={false}
            error={null}
            writer={true}
            vyOpen={false}
            onDayChange={() => {}}
            onOpenFullCalendar={() => {}}
            onOpenTodo={() => {}}
            onOpenTimeblock={() => {}}
            onQuickSchedule={() => {}}
            onScheduleTeamTask={() => {}}
            onOpenVyPlanner={() => {}}
          />
        </IntlProvider>,
      );

      expect(html).toContain('data-testid="split-rail-item-todo"');
      expect(html).toContain('data-testid="split-rail-item-team-task"');
      expect(html).toContain('data-testid="split-rail-team-task-badge"');
      expect(html).toContain(`data-testid="split-rail-project-${task.id}"`);
      expect(html).toContain(`data-testid="split-rail-focus-block-${task.id}"`);
      expect(html).toContain(messages.myWork.teamTask);
      expect(html).toContain('Ra mắt Q4');
      expect(html).toContain(messages.myWork.calendar.scheduleFocusBlock);
      expect(html).toContain('max-md:min-h-11');
    }

    // Viewers do not see the 1-click focus block creation button.
    const viewerHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <MyWorkSplitCalendarRail
          day="2026-12-07"
          today="2026-12-07"
          dayHeading="07/12"
          items={items}
          unscheduledTodos={[]}
          loading={false}
          error={null}
          writer={false}
          vyOpen={false}
          onDayChange={() => {}}
          onOpenFullCalendar={() => {}}
          onOpenTodo={() => {}}
          onOpenTimeblock={() => {}}
          onQuickSchedule={() => {}}
          onScheduleTeamTask={() => {}}
          onOpenVyPlanner={() => {}}
        />
      </IntlProvider>,
    );
    expect(viewerHtml).toContain('data-testid="split-rail-item-team-task"');
    expect(viewerHtml).not.toContain(`data-testid="split-rail-focus-block-${task.id}"`);
  });
});

describe('ExternalCalendars Apple Calendar guidance & webcal shortcut (#7085)', () => {
  beforeEach(() => apiState.qc.clear());

  it('renders both 1-tap webcal:// feed and iCloud/Nextcloud CalDAV guidance in vi and en with 44px touch targets', () => {
    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderExternalCalendars({ locale, canEdit: true, caldavAvailable: true });
      expect(html).toContain('data-testid="apple-calendar-guidance"');
      expect(html).toContain('data-testid="apple-calendar-webcal-option"');
      expect(html).toContain('data-testid="apple-calendar-caldav-option"');
      expect(html).toContain('data-testid="apple-calendar-open-feed"');
      expect(html).toContain('data-testid="apple-calendar-open-caldav"');
      expect(html).toContain(messages.workingHours.appleCalendarFastTitle);
      expect(html).toContain(messages.workingHours.appleCalendarCaldavTitle);
      expect(html).toContain('appleid.apple.com');
      expect(html).toContain('webcal://');
      expect(html).toContain('max-md:min-h-11');
    }
  });

  it('still shows the 1-tap webcal:// shortcut when OAuth and CalDAV are off, and hides edit buttons for viewers', () => {
    const noProvidersHtml = renderExternalCalendars({
      providers: [],
      caldavAvailable: false,
      connections: [],
      canEdit: true,
      locale: 'vi',
    });
    expect(noProvidersHtml).toContain('data-testid="apple-calendar-guidance"');
    expect(noProvidersHtml).toContain('data-testid="apple-calendar-open-feed"');
    expect(noProvidersHtml).not.toContain('data-testid="apple-calendar-open-caldav"');

    const viewerHtml = renderExternalCalendars({
      providers: ['google_calendar'],
      caldavAvailable: true,
      connections: [],
      canEdit: false,
      locale: 'vi',
    });
    expect(viewerHtml).toContain('data-testid="apple-calendar-guidance"');
    expect(viewerHtml).not.toContain('data-testid="apple-calendar-open-feed"');
    expect(viewerHtml).not.toContain('data-testid="apple-calendar-open-caldav"');
  });
});
