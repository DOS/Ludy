// SPDX-License-Identifier: AGPL-3.0-only
// Wave 16C Slice 1 (#8046, #8045): Todoist-grade compact 2-row chrome, unified workbar,
// instant search, upgraded week strip with month header, collapsible bucket sections,
// and Overdue Reschedule quick popover.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  addTodoLocalDays,
  type MyWork,
  type TodoListSummary,
  type TodoListsResponse,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  browserTimeZone,
  formatWeekStripMonth,
  matchesMyWorkSearchQuery,
  myWorkShortcut,
  thisWeekendFrom,
} from '../src/lib/my-work.ts';
import { MyWorkDayStrip } from '../src/components/my-work-day-strip.tsx';
import { OverdueRescheduleMenu, OverdueReschedulePopover } from '../src/components/my-work/overdue-reschedule-popover.tsx';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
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
  useLocation: () => ({ pathname: '/demo/my-work', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
}));

const { MyWorkToolbar } = await import('../src/components/my-work/my-work-toolbar.tsx');
const { MyWorkFiltersPanel } = await import('../src/components/my-work/my-work-filters-popover.tsx');
const { MyWorkDisplayPanel } = await import('../src/components/my-work/my-work-display-popover.tsx');
const { MyWorkPage } = await import('../src/routes/my-work.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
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

describe('Wave 16C Slice 1 (#8046, #8045): My Work chrome, instant search, week strip, and Overdue popover', () => {
  it('matches instant search queries across title, tags, list name, and project name with Vietnamese diacritic folding', () => {
    const todoTarget = {
      title: 'Đối chiếu công nợ tháng 12',
      tags: ['thue', 'khach-vip'],
      listName: 'Kế toán quý 4',
    };
    const taskTarget = {
      title: 'Ký hợp đồng thuê mặt bằng',
      projectName: 'Khai trương chi nhánh',
    };

    expect(matchesMyWorkSearchQuery(todoTarget, '')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, '   ')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'cong no')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'Đối chiếu')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, '#thue')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'khach-vip')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'ke toan')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'cong no ke toan')).toBe(true);
    expect(matchesMyWorkSearchQuery(todoTarget, 'hoa don')).toBe(false);

    expect(matchesMyWorkSearchQuery(taskTarget, 'khai truong')).toBe(true);
    expect(matchesMyWorkSearchQuery(taskTarget, 'hop dong chi nhanh')).toBe(true);
    expect(matchesMyWorkSearchQuery(taskTarget, 'thue mat bang #missing')).toBe(false);

    expect(
      myWorkShortcut({
        key: '/',
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        target: null,
      }),
    ).toBe('search');
  });

  it('computes weekend reschedule dates and renders week strip month header across week offsets', () => {
    // 2026-12-11 is Friday -> Saturday 2026-12-12
    expect(thisWeekendFrom('2026-12-11')).toBe('2026-12-12');
    // 2026-12-12 is Saturday -> next Saturday 2026-12-19
    expect(thisWeekendFrom('2026-12-12')).toBe('2026-12-19');
    // 2026-12-13 is Sunday -> next Saturday 2026-12-19
    expect(thisWeekendFrom('2026-12-13')).toBe('2026-12-19');

    expect(formatWeekStripMonth('2026-12-11', 'vi')).toBe('Tháng 12 2026');
    expect(formatWeekStripMonth('2026-12-11', 'en')).toBe('December 2026');
    expect(formatWeekStripMonth(addTodoLocalDays('2026-12-28', 7), 'vi')).toBe('Tháng 1 2027');

    const currentWeekHtml = renderWithIntl(
      'vi',
      <MyWorkDayStrip
        today="2026-12-11"
        weekAnchor="2026-12-11"
        selectedDay="2026-12-11"
        countsByDay={{ '2026-12-11': 3 }}
        locale="vi"
        onWeekAnchorChange={() => {}}
        onSelectDay={() => {}}
        onTodayClick={() => {}}
      />,
    );
    expect(currentWeekHtml).toContain('data-testid="my-work-day-strip"');
    expect(currentWeekHtml).toContain('data-testid="day-strip-month-label"');
    expect(currentWeekHtml).toContain('Tháng 12 2026');
    expect(currentWeekHtml).toContain('data-testid="day-strip-prev-week"');
    expect(currentWeekHtml).toContain('data-testid="day-strip-today"');
    expect(currentWeekHtml).toContain('data-testid="day-strip-next-week"');
    expect(currentWeekHtml).toContain('data-testid="day-strip-day-2026-12-11"');
    expect(currentWeekHtml).toContain('data-testid="day-strip-count-2026-12-11"');

    const nextWeekAnchor = addTodoLocalDays('2026-12-11', 7);
    const nextWeekHtml = renderWithIntl(
      'en',
      <MyWorkDayStrip
        today="2026-12-11"
        weekAnchor={nextWeekAnchor}
        selectedDay={null}
        countsByDay={{}}
        locale="en"
        onWeekAnchorChange={() => {}}
        onSelectDay={() => {}}
        onTodayClick={() => {}}
      />,
    );
    expect(nextWeekHtml).toContain('December 2026');
    expect(nextWeekHtml).toContain('data-testid="day-strip-day-2026-12-18"');
  });

  it('renders MyWorkToolbar 2-row chrome, instant search, lists strip, and role-gated actions in vi and en', () => {
    state.client.clear();
    const list: TodoListSummary = {
      id: 'list-1',
      name: 'Kế toán tháng 12',
      color: 'emerald',
      sections: [],
      sortKey: 'V',
      openCount: 2,
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const toolbarVi = renderWithIntl(
      'vi',
      <MyWorkToolbar
        slug="demo"
        today="2026-12-11"
        view="open"
        onViewChange={() => {}}
        layoutMode="table"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={false}
        onToggleSplitCalendar={() => {}}
        vyOpen={false}
        onToggleVy={() => {}}
        writer={true}
        onOpenFeedDialog={() => {}}
        onOpenImportDialog={() => {}}
        visibleCount={5}
        activeList={list}
        effectiveListFilter={list.id}
        onSelectListFilter={() => {}}
        personalLists={[list]}
        inboxCount={1}
        onCreateList={() => {}}
        onEditList={() => {}}
        searchQuery="thuế"
        onSearchQueryChange={() => {}}
        calendarMode="day"
        onCalendarModeChange={() => {}}
        calendarAnchor="2026-12-11"
        onCalendarAnchorChange={() => {}}
        horizon={7}
        onHorizonChange={() => {}}
        priorityFilter={null}
        onPriorityFilterChange={() => {}}
        projectsActive={true}
        projectOptions={[{ id: 'p-1', name: 'Quyết toán Q4' }]}
        effectiveProjectFilter=""
        onProjectFilterChange={() => {}}
        hasFilters={true}
        onClearFilters={() => {}}
        tagChips={[{ tag: 'thue', count: 2 }]}
        tagFilter=""
        onToggleTagFilter={() => {}}
        onClearTagFilter={() => {}}
      />,
    );

    expect(toolbarVi).toContain('data-testid="my-work-header"');
    expect(toolbarVi).toContain('Kế toán tháng 12');
    expect(toolbarVi).toContain('data-testid="my-work-header-count"');
    expect(toolbarVi).toContain('data-testid="my-work-display-trigger"');
    expect(toolbarVi).toContain('data-testid="my-work-more-menu-trigger"');
    expect(toolbarVi).toContain('data-testid="my-work-filters-trigger"');
    expect(toolbarVi).toContain('data-testid="my-work-workbar"');
    expect(toolbarVi).toContain('data-testid="my-work-search-input"');
    expect(toolbarVi).toContain('data-testid="my-work-search-clear"');
    expect(toolbarVi).toContain('data-testid="my-work-mobile-list-bar"');
    expect(toolbarVi).toContain('data-testid="selected-list-header"');
    expect(toolbarVi).toContain('data-testid="edit-selected-list-button"');
    expect(toolbarVi).toContain('data-testid="my-work-clear-list-filter"');
    expect(toolbarVi).not.toContain('data-testid="my-work-lists-sidebar"');
    expect(toolbarVi).not.toContain('data-testid="my-work-layout-table"');
    expect(toolbarVi).not.toContain('data-testid="my-work-split-calendar-toggle"');

    const filtersPanelVi = renderWithIntl(
      'vi',
      <MyWorkFiltersPanel
        priorityFilter={null}
        onPriorityFilterChange={() => {}}
        showProjectFilter={true}
        projectOptions={[{ id: 'p-1', name: 'Quyết toán Q4' }]}
        effectiveProjectFilter=""
        onProjectFilterChange={() => {}}
        tagChips={[{ tag: 'thue', count: 2 }]}
        tagFilter=""
        onToggleTagFilter={() => {}}
        onClearTagFilter={() => {}}
        showSmartFilters={true}
        savedSmartFilters={[]}
        activeSmartFilter={null}
        onSelectSmartFilter={() => {}}
        writer={true}
        onClearFilters={() => {}}
      />,
    );
    expect(filtersPanelVi).toContain('data-testid="my-work-priority-filter"');
    expect(filtersPanelVi).toContain('data-testid="my-work-project-filter"');
    expect(filtersPanelVi).toContain('data-testid="my-work-tag-bar"');
    expect(filtersPanelVi).toContain('data-testid="tag-filter-thue"');
    expect(filtersPanelVi).toContain('data-testid="my-work-smart-filters-strip"');

    const displayPanelVi = renderWithIntl(
      'vi',
      <MyWorkDisplayPanel
        prefs={{
          groupBy: 'due',
          sortBy: 'manual',
          showTeamTasks: true,
          showEmptyGroups: false,
          properties: {
            due: true,
            deadline: true,
            list: true,
            priority: true,
            tags: true,
            steps: true,
            timeblock: true,
          },
        }}
        onPrefsChange={() => {}}
        onReset={() => {}}
        layoutMode="table"
        onLayoutModeChange={() => {}}
        splitCalendarOpen={false}
        onSplitCalendarChange={() => {}}
      />,
    );
    expect(displayPanelVi).toContain('data-testid="my-work-display-layout-table"');
    expect(displayPanelVi).toContain('data-testid="my-work-display-layout-list"');
    expect(displayPanelVi).toContain('data-testid="my-work-display-split-calendar"');
  });

  it('renders Overdue Reschedule quick popover and collapsible bucket headers while dropping redundant overdue bars', () => {
    const popoverMenuVi = renderWithIntl(
      'vi',
      <OverdueRescheduleMenu
        today="2026-12-11"
        tomorrow="2026-12-12"
        thisWeekend="2026-12-12"
        nextMonday="2026-12-14"
        locale="vi"
        pending={false}
        onRescheduleTo={() => {}}
        onPickDate={() => {}}
      />,
    );
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-popover"');
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-today"');
    expect(popoverMenuVi).toContain('Hôm nay');
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-tomorrow"');
    expect(popoverMenuVi).toContain('Ngày mai');
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-weekend"');
    expect(popoverMenuVi).toContain('Cuối tuần này');
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-next-monday"');
    expect(popoverMenuVi).toContain('Thứ Hai tới');
    expect(popoverMenuVi).toContain('data-testid="overdue-reschedule-pick"');
    expect(popoverMenuVi).toContain('Chọn ngày...');

    const popoverTriggerEn = renderWithIntl(
      'en',
      <OverdueReschedulePopover
        today="2026-12-11"
        tomorrow="2026-12-12"
        thisWeekend="2026-12-12"
        nextMonday="2026-12-14"
        locale="en"
        pending={false}
        onRescheduleTo={() => {}}
        onPickDate={() => {}}
      />,
    );
    expect(popoverTriggerEn).toContain('data-testid="overdue-reschedule-popover-trigger"');
    expect(popoverTriggerEn).toContain('Reschedule');

    state.client.clear();
    const lists: TodoListsResponse = { inboxCount: 1, lists: [] };
    const myWork: MyWork = {
      todos: [
        makeTodo({
          id: 'todo-overdue-1',
          title: 'Gửi tờ khai thuế GTGT',
          dueOn: '2026-12-01',
          group: 'overdue',
          overdue: true,
          priority: 1,
        }),
        makeTodo({
          id: 'todo-today-1',
          title: 'Họp giao ban đầu ngày',
          dueOn: '2026-12-11',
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

    const pageHtmlVi = renderWithIntl('vi', <MyWorkPage />);
    expect(pageHtmlVi).toContain('data-testid="todo-group-toggle-overdue"');
    expect(pageHtmlVi).toContain('data-testid="todo-group-count-overdue"');
    expect(pageHtmlVi).toContain('data-testid="todo-group-toggle-today"');
    expect(pageHtmlVi).toContain('data-testid="overdue-reschedule-popover-trigger"');
    expect(pageHtmlVi).toContain('data-testid="todo-inline-due-trigger"');
    expect(pageHtmlVi).not.toContain('data-testid="overdue-bulk-bar"');
    expect(pageHtmlVi).not.toContain('data-testid="bulk-reschedule-today"');
    expect(pageHtmlVi).not.toContain('data-testid="todo-overdue-actions"');
    expect(pageHtmlVi).not.toContain('data-testid="todo-reschedule-tomorrow"');
  });
});
