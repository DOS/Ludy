// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14C Slice 3 (#6951): Todoist-style 2-column Task Detail Modal and Full Split-View Calendar rail.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type MyWork,
  type Todo,
  type TodoListSummary,
  type TodoListsResponse,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone, type MyWorkCalendarItem } from '../src/lib/my-work.ts';
import { setMyWorkSplitCalendar } from '../src/lib/my-work-prefs.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/demo/my-work',
  searchStr: '',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/my-work-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/my-work-prefs.ts')>();
  return {
    ...actual,
    useMyWorkLayoutMode: () => [actual.getMyWorkLayoutMode(), actual.setMyWorkLayoutMode] as const,
    useMyWorkSplitCalendar: () => [actual.getMyWorkSplitCalendar(), actual.setMyWorkSplitCalendar] as const,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? '');
    if (params?.id) href = href.replace('$id', params.id);
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'demo' }),
  useLocation: () => ({ pathname: state.pathname, searchStr: state.searchStr }),
  useNavigate: () => () => Promise.resolve(),
}));

const { TodoDetailEditor } = await import('../src/components/todo-detail-modal.tsx');
const { MyWorkSplitCalendarRail } = await import('../src/components/my-work-split-calendar-rail.tsx');
const { MyWorkPage, TodoRecurrenceField, TodoSourceDetail } = await import('../src/routes/my-work.tsx');
const { renderLazyToStaticMarkup } = await import('./render-lazy.ts');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderLazyWithIntl(locale: 'vi' | 'en', node: ReactNode): Promise<string> {
  return renderLazyToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeTodoSummary(overrides: Partial<TodoSummary> & { id: string; title: string }): TodoSummary {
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
    createdAt: '2026-12-06T01:00:00.000Z',
    updatedAt: '2026-12-06T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeTodo(overrides: Partial<Todo> & { id: string; title: string }): Todo {
  return {
    ...makeTodoSummary(overrides),
    details: '',
    checklist: [],
    links: [],
    ...overrides,
  };
}

const originalWindow = globalThis.window;

afterEach(() => {
  vi.useRealTimers();
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
  } else {
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
  }
});

function installMockStorageWindow(): Map<string, string> {
  const store = new Map<string, string>();
  const mockWin = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    location: { search: '' },
  };
  Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true });
  return store;
}

describe('Wave 14C Slice 3 (#6951): 2-column Task Detail Modal and Split-View Calendar rail', () => {
  it('renders 2-column Task Detail Modal with main content, metadata rail, deadlineDate, priority, tags, recurrence, and timeblock in vi and en', () => {
    state.client.clear();
    const listId = '10000000-0000-4000-8000-000000000021';
    const lists: TodoListSummary[] = [
      {
        id: listId,
        name: 'Kế toán tháng 12',
        color: 'blue',
        sections: [{ id: 'sec-1', name: 'Đầu tuần' }],
        sortKey: 'V',
        openCount: 2,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const todo = makeTodo({
      id: 'todo-detail-1',
      title: 'Nộp tờ khai GTGT quý 4',
      details: 'Kiểm tra bảng kê hóa đơn đầu vào trước khi ký số.',
      checklist: [{ text: 'Đối chiếu hóa đơn mua vào', done: true }],
      priority: 1,
      tags: ['thue', 'gap'],
      listId,
      sectionId: 'sec-1',
      dueOn: '2026-12-07',
      dueTime: '09:00',
      deadlineDate: '2026-12-20',
      durationMinutes: 60,
      calendarEventId: 'ev-1',
      recurrence: { freq: 'monthly', interval: 1 },
      sourceNoteId: 'note-1',
      sourceNote: { id: 'note-1', title: 'Họp kế toán tuần 49', available: true },
      taskId: 'task-99',
    });

    const htmlVi = renderWithIntl(
      'vi',
      <TodoDetailEditor
        todo={todo}
        lists={lists}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );

    expect(htmlVi).toContain('data-testid="todo-editor"');
    expect(htmlVi).toContain('data-testid="todo-detail-modal-main"');
    expect(htmlVi).toContain('data-testid="todo-detail-modal-meta"');
    expect(htmlVi).toContain('Nộp tờ khai GTGT quý 4');
    expect(htmlVi).toContain('Đối chiếu hóa đơn mua vào');
    expect(htmlVi).toContain('Họp kế toán tuần 49');
    expect(htmlVi).toContain('data-testid="todo-editor-handed-over-link"');
    expect(htmlVi).toContain('data-testid="todo-editor-list"');
    expect(htmlVi).toContain('data-testid="todo-editor-section"');
    expect(htmlVi).toContain('Ngày đến hạn');
    expect(htmlVi).toContain('data-testid="todo-editor-deadline"');
    expect(htmlVi).toContain('Hạn chót');
    expect(htmlVi).toContain('data-testid="todo-editor-priority"');
    expect(htmlVi).toContain('data-testid="todo-editor-tags"');
    expect(htmlVi).toContain('#thue');
    expect(htmlVi).toContain('data-testid="todo-recurrence-field"');
    expect(htmlVi).toContain('data-testid="todo-editor-timeblock"');
    expect(htmlVi).toContain('Đặt khung giờ');
    expect(htmlVi).toContain('Đổi khung giờ');

    const htmlEn = renderWithIntl(
      'en',
      <TodoDetailEditor
        todo={todo}
        lists={lists}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );

    expect(htmlEn).toContain('data-testid="todo-detail-modal-main"');
    expect(htmlEn).toContain('data-testid="todo-detail-modal-meta"');
    expect(htmlEn).toContain('Due day');
    expect(htmlEn).toContain('Deadline');
    expect(htmlEn).toContain('Timeblock');
    expect(htmlEn).toContain('Edit timeblock');
  });

  it('renders Split-View Calendar rail with day nav, scheduled timeblocks, quick schedule, and Vy trigger in vi and en', () => {
    const scheduledTodo = makeTodoSummary({
      id: 'todo-tb-1',
      title: 'Lập báo cáo dòng tiền',
      dueOn: '2026-12-07',
      dueTime: '09:00',
      durationMinutes: 60,
      calendarEventId: 'ev-1',
    });
    const unscheduledTodo = makeTodoSummary({
      id: 'todo-open-2',
      title: 'Gửi đối soát khách B',
      dueOn: '2026-12-07',
    });
    const items: MyWorkCalendarItem[] = [
      {
        id: 'todo:todo-tb-1',
        source: 'todo',
        kind: 'todo',
        day: '2026-12-07',
        startTime: '09:00',
        endTime: '10:00',
        startMin: 540,
        endMin: 600,
        durationMinutes: 60,
        title: scheduledTodo.title,
        todo: scheduledTodo,
      },
      {
        id: 'ext:1',
        source: 'calendar',
        kind: 'google',
        day: '2026-12-07',
        startTime: '14:00',
        endTime: '15:00',
        startMin: 840,
        endMin: 900,
        durationMinutes: 60,
        title: null,
      },
    ];

    const railVi = renderWithIntl(
      'vi',
      <MyWorkSplitCalendarRail
        day="2026-12-07"
        today="2026-12-07"
        dayHeading="Hôm nay, 07/12"
        items={items}
        unscheduledTodos={[unscheduledTodo]}
        loading={false}
        error={null}
        writer={true}
        vyOpen={false}
        onDayChange={() => {}}
        onOpenFullCalendar={() => {}}
        onOpenTodo={() => {}}
        onOpenTimeblock={() => {}}
        onQuickSchedule={() => {}}
        onOpenVyPlanner={() => {}}
      />,
    );

    expect(railVi).toContain('data-testid="my-work-split-calendar-rail"');
    expect(railVi).toContain('data-testid="split-rail-prev"');
    expect(railVi).toContain('data-testid="split-rail-today"');
    expect(railVi).toContain('data-testid="split-rail-next"');
    expect(railVi).toContain('09:00-10:00');
    expect(railVi).toContain('Lập báo cáo dòng tiền');
    expect(railVi).toContain('Lịch ngoài (bận)');
    expect(railVi).toContain('data-testid="split-rail-quick-schedule"');
    expect(railVi).toContain('Gửi đối soát khách B');
    expect(railVi).toContain('data-testid="split-rail-vy-plan"');
    expect(railVi).toContain('Vy sắp lịch hôm nay');

    const railEn = renderWithIntl(
      'en',
      <MyWorkSplitCalendarRail
        day="2026-12-07"
        today="2026-12-07"
        dayHeading="Today, 07/12"
        items={[]}
        unscheduledTodos={[unscheduledTodo]}
        loading={false}
        error={null}
        writer={true}
        vyOpen={false}
        onDayChange={() => {}}
        onOpenFullCalendar={() => {}}
        onOpenTodo={() => {}}
        onOpenTimeblock={() => {}}
        onQuickSchedule={() => {}}
        onOpenVyPlanner={() => {}}
      />,
    );

    expect(railEn).toContain('data-testid="split-rail-empty"');
    expect(railEn).toContain('No timeblocks scheduled for this day.');
    expect(railEn).toContain('Quick schedule');
    expect(railEn).toContain('Plan today with Vy');
  });

  it('wires the upgraded Split-View Calendar rail inside MyWorkPage when enabled', async () => {
    installMockStorageWindow();
    setMyWorkSplitCalendar(true);
    state.client.clear();

    const lists: TodoListsResponse = { inboxCount: 1, lists: [] };
    const myWork: MyWork = {
      todos: [
        makeTodoSummary({
          id: 't-split-1',
          title: 'Kiểm tra sổ quỹ',
          dueOn: '2026-12-07',
          group: 'today',
        }),
      ],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    };

    state.client.setQueryData(['notes', 'todos', 'lists', 'list', {}], lists);
    state.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], myWork);
    state.client.setQueryData(['me', 'get'], {
      userId: 'u-1',
      email: 'owner@example.com',
      orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
    });

    const htmlVi = await renderLazyWithIntl('vi', <MyWorkPage />);
    expect(htmlVi).toContain('data-testid="my-work-split-calendar-rail"');
    expect(htmlVi).toContain('data-testid="split-rail-nav"');
    expect(htmlVi).toContain('data-testid="split-rail-vy-plan"');
    expect(htmlVi).toContain('Vy sắp lịch hôm nay');
  });

  it('renders custom reminder mode picker, date/time fields, presets, timezone label, and mobile 44px targets (#13815)', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T10:00:00.000Z') });
    state.client.clear();
    const customTodo = makeTodo({
      id: 'todo-custom-remind-1',
      title: 'Send client invoice',
      dueOn: '2026-12-30',
      dueAt: '2026-12-30T14:00:00.000Z',
      dueTime: '09:00',
      timeZone: 'America/New_York',
      remindAt: '2026-12-30T13:45:00.000Z',
    });

    const htmlEn = renderWithIntl(
      'en',
      <TodoDetailEditor
        todo={customTodo}
        lists={[]}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );

    expect(htmlEn).toContain('data-testid="todo-remind"');
    expect(htmlEn).toContain('role="radiogroup"');
    expect(htmlEn).toContain('data-testid="todo-remind-mode-off"');
    expect(htmlEn).toContain('data-testid="todo-remind-mode-auto"');
    expect(htmlEn).toContain('data-testid="todo-remind-mode-custom"');
    expect(htmlEn).toContain('data-testid="todo-remind-custom-fields"');
    expect(htmlEn).toContain('data-testid="todo-remind-custom-date"');
    expect(htmlEn).toContain('data-testid="todo-remind-custom-time"');
    expect(htmlEn).toContain('data-testid="todo-remind-presets"');
    expect(htmlEn).toContain('data-testid="todo-remind-preset-15"');
    expect(htmlEn).toContain('data-testid="todo-remind-preset-30"');
    expect(htmlEn).toContain('data-testid="todo-remind-preset-60"');
    expect(htmlEn).toContain('data-testid="todo-remind-timezone"');
    expect(htmlEn).toContain('Time zone: America/New_York');
    expect(htmlEn).toContain('30/12/2026');
    expect(htmlEn).toContain('08:45');
    // todo-remind-current renders in todo's active time zone (08:45 America/New_York), not browser/UTC default
    expect(htmlEn).toContain('data-testid="todo-remind-current"');
    expect(htmlEn).toContain('Reminds at 30/12/2026, 08:45');
    expect(htmlEn).toContain('min-h-11');
    expect(htmlEn).toContain('max-md:min-h-11');

    const htmlVi = renderWithIntl(
      'vi',
      <TodoDetailEditor
        todo={customTodo}
        lists={[]}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );

    expect(htmlVi).toContain('Tùy chỉnh');
    expect(htmlVi).toContain('Trước 15 phút');
    expect(htmlVi).toContain('Trước 30 phút');
    expect(htmlVi).toContain('Trước 1 giờ');
    expect(htmlVi).toContain('Múi giờ: America/New_York');
  });

  it('renders off mode when a due-dated to-do has remindAt null, and auto mode when undated (#13815)', () => {
    state.client.clear();
    const offTodo = makeTodo({
      id: 'todo-remind-off-1',
      title: 'Draft memo',
      dueOn: '2026-12-30',
      remindAt: null,
    });
    const htmlOff = renderWithIntl(
      'en',
      <TodoDetailEditor
        todo={offTodo}
        lists={[]}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );
    expect(htmlOff).toContain('data-testid="todo-remind-off-hint"');
    expect(htmlOff).not.toContain('data-testid="todo-remind-custom-fields"');

    const undatedTodo = makeTodo({
      id: 'todo-remind-undated-1',
      title: 'Read docs',
      dueOn: null,
      remindAt: null,
    });
    const htmlUndated = renderWithIntl(
      'en',
      <TodoDetailEditor
        todo={undatedTodo}
        lists={[]}
        writer={true}
        onClose={() => {}}
        onOpenTimeblock={() => {}}
        renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
        renderSourceDetail={({ sourceNote, slug }) => <TodoSourceDetail sourceNote={sourceNote} slug={slug} />}
      />,
    );
    expect(htmlUndated).toContain('data-testid="todo-remind-auto-hint"');
    expect(htmlUndated).toContain('Will remind automatically once you set a due day.');
    // Off option is disabled for an undated to-do with no reminder, matching backend null+no-due=auto semantics
    expect(htmlUndated).toMatch(/disabled=""[^>]*data-testid="todo-remind-mode-off"|data-testid="todo-remind-mode-off"[^>]*disabled=""/);
  });
});
