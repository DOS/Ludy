// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14C Slice 2 (#6950): full-bleed /my-work, nested My Work sidebar under Viec,
// my-work-prefs persistence & JSDOM safety, Todoist Table view default with deadlineDate,
// Table <-> List switch, 7-day strip, P1-P4 circular checkboxes, and Overdue bulk Reschedule.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, MODULE_SCREENS, type MyWork, type TodoListsResponse, type TodoSummary } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import { browserTimeZone, weekDaysStartingMonday } from '../src/lib/my-work.ts';
import {
  buildMyWorkHref,
  clearPendingMyWorkNav,
  getMyWorkLayoutMode,
  getMyWorkSidebarExpanded,
  getMyWorkSplitCalendar,
  parseMyWorkSearch,
  peekPendingMyWorkNav,
  setMyWorkLayoutMode,
  setMyWorkSidebarExpanded,
  setMyWorkSplitCalendar,
  setPendingMyWorkNav,
} from '../src/lib/my-work-prefs.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/demo/my-work',
  searchStr: '?bucket=inbox',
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

const { ShellNav } = await import('../src/components/app-nav.tsx');
const { MyWorkPage } = await import('../src/routes/my-work.tsx');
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
    createdAt: '2026-12-06T01:00:00.000Z',
    updatedAt: '2026-12-06T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const originalWindow = globalThis.window;

afterEach(() => {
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

describe('Wave 14C Slice 2 (#6950): full-bleed, prefs, nested sidebar, and Todoist Table/List My Work', () => {
  it('enables full-bleed for /$slug/my-work and Teamwork list routes while preserving non-full-bleed routes', () => {
    expect(isFullBleedWorkspacePath('/demo/my-work')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/my-work/')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/projects/p-1')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/projects')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/tasks')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/meetings')).toBe(true);
    expect(isFullBleedWorkspacePath('/demo/tasks/t-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/meetings/m-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/overview')).toBe(false);
    expect(isFullBleedWorkspacePath('/demo/settings')).toBe(false);
  });

  it('persists layout mode, split-calendar, and sidebar expansion safely even under bare window stubs', () => {
    // Bare window stub (common in SSR/unit tests): must never throw.
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    expect(getMyWorkLayoutMode()).toBe('table');
    expect(getMyWorkSplitCalendar()).toBe(false);
    expect(getMyWorkSidebarExpanded()).toBe(true);
    expect(() => setMyWorkLayoutMode('list')).not.toThrow();
    expect(() => setMyWorkSplitCalendar(true)).not.toThrow();
    expect(() => setMyWorkSidebarExpanded(false)).not.toThrow();

    // Full localStorage mock: persists across reads.
    installMockStorageWindow();
    expect(getMyWorkLayoutMode()).toBe('table');
    setMyWorkLayoutMode('list');
    expect(getMyWorkLayoutMode()).toBe('list');
    setMyWorkLayoutMode('table');
    expect(getMyWorkLayoutMode()).toBe('table');

    setMyWorkSplitCalendar(true);
    expect(getMyWorkSplitCalendar()).toBe(true);
    setMyWorkSidebarExpanded(false);
    expect(getMyWorkSidebarExpanded()).toBe(false);

    expect(parseMyWorkSearch('?bucket=inbox')).toEqual({ bucket: 'inbox' });
    expect(parseMyWorkSearch('?bucket=today')).toEqual({ bucket: 'today' });
    expect(parseMyWorkSearch('?bucket=upcoming')).toEqual({ bucket: 'upcoming' });
    expect(parseMyWorkSearch('?list=list-99')).toEqual({ bucket: 'list', listId: 'list-99' });
    expect(buildMyWorkHref('demo', { bucket: 'today' })).toBe('/demo/my-work?bucket=today');
    expect(buildMyWorkHref('demo', { bucket: 'list', listId: 'list-99' })).toBe('/demo/my-work?list=list-99');

    // peekPendingMyWorkNav must remain pure/idempotent across StrictMode double-renders until cleared.
    setPendingMyWorkNav({ bucket: 'upcoming' });
    expect(peekPendingMyWorkNav()).toEqual({ bucket: 'upcoming' });
    expect(peekPendingMyWorkNav()).toEqual({ bucket: 'upcoming' });
    clearPendingMyWorkNav();
    expect(peekPendingMyWorkNav()).toBeNull();

    expect(weekDaysStartingMonday('2026-12-06')).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
  });

  it('renders nested My Work buckets and personal lists directly underneath Viec in ShellNav', () => {
    state.pathname = '/demo/my-work';
    state.searchStr = '?bucket=inbox';
    const apps = installedApps(Object.keys(MODULE_SCREENS) as Array<keyof typeof MODULE_SCREENS>);
    const html = renderWithIntl(
      'vi',
      <ShellNav
        slug="demo"
        apps={apps}
        app="teamwork"
        badges={{}}
        notesEnabled={true}
        sidebarMyWork={{
          inboxCount: 4,
          lists: [{ id: 'list-tax', name: 'Thuế quý 4', color: 'blue', openCount: 3 }],
        }}
        orgs={[{ orgId: 'org-1', slug: 'demo', name: 'Demo Co' }]}
        email="owner@example.com"
        onOpenPalette={() => {}}
        paletteKeys="⌘ K"
      />,
    );

    expect(html).toContain('data-testid="sidebar-my-work-toggle"');
    expect(html).toContain('data-testid="sidebar-my-work-list"');
    expect(html).toContain('data-testid="sidebar-my-work-inbox"');
    expect(html).toContain('Hộp thư');
    expect(html).toContain('data-testid="sidebar-my-work-today"');
    expect(html).toContain('Hôm nay');
    expect(html).toContain('data-testid="sidebar-my-work-upcoming"');
    expect(html).toContain('Sắp tới');
    expect(html).toContain('data-testid="sidebar-my-work-list-list-tax"');
    expect(html).toContain('Thuế quý 4');
  });

  it('renders Todoist Table view by default with deadlineDate, 7-day strip, P1-P4 checkbox, Overdue Reschedule, and switches to List view', async () => {
    installMockStorageWindow();
    state.client.clear();

    const listId = '10000000-0000-4000-8000-000000000011';
    const lists: TodoListsResponse = {
      inboxCount: 1,
      lists: [
        {
          id: listId,
          name: 'Kế toán tháng 12',
          color: 'emerald',
          sections: [],
          sortKey: 'V',
          openCount: 1,
          revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    };
    const myWork: MyWork = {
      todos: [
        makeTodo({
          id: 't-overdue',
          title: 'Đối chiếu công nợ tháng 11',
          priority: 1,
          dueOn: '2026-11-28',
          deadlineDate: '2026-12-10',
          listId,
          group: 'overdue',
          overdue: true,
        }),
        makeTodo({
          id: 't-today',
          title: 'Gửi báo giá khách A',
          priority: 2,
          dueOn: '2026-12-06',
          deadlineDate: '2026-12-15',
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

    // 1. Default Table view in Vietnamese (shared borderless table, day strip hidden on open tab)
    const tableHtmlVi = renderWithIntl('vi', <MyWorkPage />);
    expect(tableHtmlVi).toContain('data-testid="my-work-table"');
    expect(tableHtmlVi).toContain('data-testid="my-work-table-header"');
    expect(tableHtmlVi).toContain('Ngày làm');
    expect(tableHtmlVi).toContain('Hạn chót');
    expect(tableHtmlVi).toContain('Danh sách');
    expect(tableHtmlVi).toContain('data-testid="todo-deadline"');
    expect(tableHtmlVi).toContain('data-testid="todo-priority-checkbox"');
    expect(tableHtmlVi).toContain('data-priority="1"');
    expect(tableHtmlVi).not.toContain('data-testid="my-work-day-strip"');
    expect(tableHtmlVi).not.toContain('data-testid="overdue-bulk-bar"');
    expect(tableHtmlVi).toContain('data-testid="overdue-reschedule-popover-trigger"');
    expect(tableHtmlVi).toContain('Dời lịch');
    expect(tableHtmlVi).toContain('Kế toán tháng 12');

    // 2. Switch to List view -> zero data loss
    setMyWorkLayoutMode('list');
    const listHtmlVi = renderWithIntl('vi', <MyWorkPage />);
    expect(listHtmlVi).toContain('data-testid="my-work-list"');
    expect(listHtmlVi).not.toContain('data-testid="my-work-table"');
    expect(listHtmlVi).toContain('Đối chiếu công nợ tháng 11');
    expect(listHtmlVi).toContain('data-testid="todo-deadline"');

    // 3. Split-View Calendar toggle renders split rail
    setMyWorkSplitCalendar(true);
    const splitHtmlEn = await renderLazyWithIntl('en', <MyWorkPage />);
    expect(splitHtmlEn).toContain('data-testid="my-work-split-calendar-rail"');
    expect(splitHtmlEn).toContain('Day schedule');
    expect(splitHtmlEn).toContain('Reschedule');
  });
});
