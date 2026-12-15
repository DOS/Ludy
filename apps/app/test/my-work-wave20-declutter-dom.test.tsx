// SPDX-License-Identifier: AGPL-3.0-only
// Wave 20 Slice 1 (#9018, Refs #9017): Mounted FakeDom & SSR checks for /my-work 2-row declutter,
// Streak pill popover, unified Filters popover + active chips, overflow menu + live Focus pill,
// focus-revealed Quick Add hint, borderless single-table layout, and collapsed calendar sync bar.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type CalendarConnectionView,
  type MyWork,
  type TodoFilterSummary,
  type TodoListsResponse,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const testState = vi.hoisted(() => ({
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
  testState.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        staleTime: Infinity,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: testState.client,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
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
      return createElement('a', { href, ...anchor }, children);
    },
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => ({}),
    useLocation: () => ({ pathname: '/demo/my-work', searchStr: '' }),
    useNavigate: () => () => Promise.resolve(),
  };
});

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
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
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

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const MenuCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <MenuCtx.Provider value={{ open, setOpen }}>{children}</MenuCtx.Provider>;
    },
    DropdownMenuTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DropdownMenuContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return ctx.open ? <div role="menu" {...rest}>{children}</div> : null;
    },
    DropdownMenuItem: ({
      children,
      onClick,
      ...rest
    }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      return (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onClick?.();
            ctx.setOpen(false);
          }}
          {...rest}
        >
          {children}
        </button>
      );
    },
    DropdownMenuSeparator: () => <hr />,
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock-dialog="">{children}</div> : null),
  DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) => <h2 className={className}>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) => <div className={className}>{children}</div>,
  DialogClose: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => <>{render ?? children}</>,
}));

const { MyWorkPage } = await import('../src/routes/my-work.tsx');
const { MyWorkCalendarSyncBar } = await import('../src/components/my-work-calendar-sync-bar.tsx');
const { MyWorkShutdownModal } = await import('../src/components/my-work/my-work-shutdown-modal.tsx');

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

function seedPageData() {
  testState.client.clear();
  const listId = '11111111-1111-4111-8111-111111111111';
  const lists: TodoListsResponse = {
    inboxCount: 1,
    lists: [
      {
        id: listId,
        name: 'Thuế tháng 12',
        color: 'blue',
        sections: [],
        sortKey: 'V',
        openCount: 1,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  };
  const savedFilter: TodoFilterSummary = {
    id: 'flt-1',
    name: 'Thuế gấp',
    icon: null,
    color: 'rose',
    pinned: true,
    sortOrder: 0,
    criteria: { priorities: ['p1'], tags: ['thue'] },
    revision: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const myWork: MyWork = {
    todos: [
      makeTodo({
        id: 't-overdue',
        title: 'Nộp tờ khai GTGT',
        priority: 1,
        tags: ['thue'],
        listId,
        dueOn: '2026-12-01',
        group: 'overdue',
        overdue: true,
      }),
      makeTodo({
        id: 't-today',
        title: 'Gửi báo giá khách A',
        priority: 4,
        tags: ['banhang'],
        dueOn: '2026-12-15',
        group: 'today',
      }),
      makeTodo({
        id: 't-none',
        title: 'Dọn dẹp thư mục tài liệu',
        priority: 4,
        group: 'none',
      }),
    ],
    tasks: [],
    tasksTruncated: false,
    projectsAvailable: true,
    noSeatHint: false,
  };
  testState.client.setQueryData(['me', 'get'], {
    userId: 'u-1',
    email: 'owner@example.com',
    displayName: null,
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
  });
  testState.client.setQueryData(['notes', 'todos', 'lists', 'list', {}], lists);
  testState.client.setQueryData(['notes', 'todos', 'filters', 'list', {}], { filters: [savedFilter] });
  testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], myWork);
  testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone(), priority: 1 }], {
    ...myWork,
    todos: myWork.todos.filter((item) => item.priority === 1),
  });
  testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone(), priority: 1, tag: 'thue' }], {
    ...myWork,
    todos: myWork.todos.filter((item) => item.priority === 1 && item.tags.includes('thue')),
  });
  testState.client.setQueryData(['notes', 'todos', 'list', { view: 'done', limit: 100 }], [
    makeTodo({
      id: 't-done-1',
      title: 'Đã chốt công nợ',
      status: 'done',
      doneAt: new Date().toISOString(),
    }),
  ]);
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function setSelectValue(node: FakeDomNode | null, nextValue: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    for (const opt of node?.querySelectorAll('option') ?? []) {
      opt.selected = opt.value === nextValue;
    }
    if (node) node.value = nextValue;
    node?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

describe('Wave 20 Slice 1 (#9018): /my-work declutter DOM, progressive disclosure & i18n parity', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('mounts 2-row chrome, Streak pill popover, unified Filters + inline chips, overflow menu & live Focus pill, borderless single-table & focus-revealed hints', async () => {
    seedPageData();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <MyWorkPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // 1. Only 2 top chrome containers; no desktop list pill bar, no inline smart-filter strip, no inline streak card, no overdue bar, no day strip on default Open tab.
    expect(container.querySelector('[data-testid="my-work-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="my-work-workbar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="my-work-lists-sidebar"]')).toBeNull();
    expect(container.querySelector('[data-testid="my-work-smart-filters-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="my-work-streak-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="overdue-bulk-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="todo-overdue-actions"]')).toBeNull();
    expect(container.querySelector('[data-testid="my-work-day-strip"]')).toBeNull();
    expect(container.querySelector('[data-testid="my-work-active-filter-chips"]')).toBeNull();

    // 2. Single borderless table with ONE shared sticky header rowgroup across all groups, zero Card boxes, accessible hover/focus actions.
    expect(container.querySelectorAll('[data-testid="my-work-table"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="my-work-table-header"]')).toHaveLength(1);
    expect(container.querySelectorAll('[role="columnheader"]').length).toBeGreaterThanOrEqual(4);
    expect(container.querySelectorAll('[data-slot="card"]')).toHaveLength(0);
    const rowActionClasses = container.querySelector('[data-testid="todo-row-actions"]')?.className ?? '';
    expect(rowActionClasses).toContain('md:opacity-0');
    expect(rowActionClasses).toContain('md:group-hover:opacity-100');
    expect(rowActionClasses).toContain('md:group-focus-within:opacity-100');

    // 3. Streak pill opens MyWorkStreakCard + Shutdown CTA inside popover.
    await clickNode(container.querySelector('[data-testid="my-work-streak-pill"]'));
    expect(container.querySelector('[data-testid="my-work-streak-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="my-work-streak-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="my-work-streak-shutdown-btn"]')).not.toBeNull();
    await clickNode(container.querySelector('[data-testid="my-work-streak-pill"]'));
    expect(container.querySelector('[data-testid="my-work-streak-popover"]')).toBeNull();

    // 4. Unified Filters popover: select Priority P1 and Tag #thue -> inline chips render & clear resets.
    await clickNode(container.querySelector('[data-testid="my-work-filters-trigger"]'));
    const filtersPopover = container.querySelector('[data-testid="my-work-filters-popover"]');
    expect(filtersPopover).not.toBeNull();
    expect(filtersPopover?.querySelector('[data-testid="my-work-smart-filters-strip"]')).not.toBeNull();
    await setSelectValue(filtersPopover?.querySelector('[data-testid="my-work-priority-filter"]') ?? null, '1');
    await clickNode(filtersPopover?.querySelector('[data-testid="tag-filter-thue"]') ?? null);
    expect(container.querySelector('[data-testid="my-work-active-filter-chips"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="active-filter-chip-priority"]')?.textContent).toContain('P1');
    expect(container.querySelector('[data-testid="active-filter-chip-tag"]')?.textContent).toContain('#thue');
    expect(container.querySelector('[data-testid="my-work-filters-trigger"]')?.textContent).toContain('2');
    await clickNode(container.querySelector('[data-testid="clear-filters-button"]'));
    expect(container.querySelector('[data-testid="my-work-active-filter-chips"]')).toBeNull();

    // 5. Overflow menu holds Focus / Shutdown / Import CSV / ICS Feed / New List / Shortcuts; starting Focus turns header pill live.
    await clickNode(container.querySelector('[data-testid="my-work-more-menu-trigger"]'));
    const moreMenu = container.querySelector('[data-testid="my-work-more-menu"]');
    expect(moreMenu).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="my-work-toolbar-focus-btn"]')).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="my-work-shutdown-btn"]')).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="new-list-button"]')).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="my-work-import-csv-btn"]')).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="my-work-ics-feed-btn"]')).not.toBeNull();
    expect(moreMenu?.querySelector('[data-testid="my-work-shortcuts-button"]')).not.toBeNull();
    await clickNode(moreMenu?.querySelector('[data-testid="my-work-toolbar-focus-btn"]') ?? null);
    const livePill = container.querySelector('[data-testid="my-work-toolbar-focus-btn"][data-focus-live="true"]');
    expect(livePill).not.toBeNull();

    // 6. Quick Add hint stays accessible via aria-describedby, visually hidden until focusin, re-hidden on focusout.
    const quickInput = container.querySelector('[data-testid="todo-quick-add-input"]');
    const hint = container.querySelector('[data-testid="quick-add-hint"]');
    expect(quickInput?.getAttribute('aria-describedby')).toBe(hint?.id);
    expect(hint?.className).toContain('sr-only');
    await act(async () => {
      quickInput?.focus();
      quickInput?.dispatchEvent({ type: 'focusin', bubbles: true });
    });
    expect(container.querySelector('[data-testid="quick-add-hint"]')?.className).not.toContain('sr-only');
    await act(async () => {
      quickInput?.blur();
      quickInput?.dispatchEvent({ type: 'focusout', bubbles: true });
    });
    expect(container.querySelector('[data-testid="quick-add-hint"]')?.className).toContain('sr-only');
  });

  it('auto-expands calendar sync bar only when attention is needed and includes Streak inside Shutdown modal', async () => {
    const expiredConn: CalendarConnectionView = {
      id: 'c-exp',
      provider: 'google',
      displayName: 'expired@example.com',
      status: 'expired',
      statusReason: 'Token expired',
      lastSyncedAt: null,
      writeBack: false,
      canWriteBack: false,
      writeBackTodos: false,
      todoWriteBackTitles: false,
      readEvents: true,
      canReadEvents: true,
      connectedAt: '2026-12-01T00:00:00.000Z',
    };

    const collapsedHtml = renderToStaticMarkup(
      <IntlProvider locale="en" timeZone={DEFAULT_TIME_ZONE} messages={catalog('en')}>
        <MyWorkCalendarSyncBar
          slug="demo"
          connections={[]}
          feed={null}
          writer={true}
          onOpenFeedDialog={() => {}}
        />
      </IntlProvider>,
    );
    expect(collapsedHtml).toContain('data-testid="calendar-sync-status-trigger"');
    expect(collapsedHtml).not.toContain('data-testid="calendar-sync-warning-badge"');

    const attentionHtml = renderToStaticMarkup(
      <IntlProvider locale="en" timeZone={DEFAULT_TIME_ZONE} messages={catalog('en')}>
        <MyWorkCalendarSyncBar
          slug="demo"
          connections={[expiredConn]}
          feed={null}
          writer={true}
          onOpenFeedDialog={() => {}}
        />
      </IntlProvider>,
    );
    expect(attentionHtml).toContain('data-testid="calendar-sync-warning-badge"');
    expect(attentionHtml).toContain('data-testid="calendar-sync-manage-link"');

    const shutdownHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
          <MyWorkShutdownModal
          slug="demo"
          open
          onOpenChange={() => {}}
          viewerTz={DEFAULT_TIME_ZONE}
          today="2026-12-15"
          weeklyStreak={{
            weeklyDoneCount: 4,
            todayDoneCount: 1,
            currentStreakDays: 3,
            days: [
              { date: '2026-12-09', count: 0 },
              { date: '2026-12-10', count: 0 },
              { date: '2026-12-11', count: 1 },
              { date: '2026-12-12', count: 0 },
              { date: '2026-12-13', count: 1 },
              { date: '2026-12-14', count: 1 },
              { date: '2026-12-15', count: 1 },
            ],
          }}
          initialReview={{
            ai: 'off',
            tainted: false,
            runId: null,
            today: '2026-12-15',
            tomorrow: '2026-12-16',
            summary: 'Hôm nay đã xong 1 việc.',
            counts: {
              completedToday: 1,
              completedTodosToday: 1,
              completedTasksToday: 0,
              unfinishedToday: 0,
              overdue: 0,
            },
            completedToday: [
              {
                id: 'd1',
                kind: 'todo',
                title: 'Xong việc',
                priority: 4,
                tags: [],
                projectName: null,
                completedAt: '2026-12-15T05:00:00.000Z',
              },
            ],
            unfinished: [],
            tomorrowTop3: [],
            standupDraft: 'Hôm nay: 1 việc',
          }}
        />
      </IntlProvider>
      </QueryClientProvider>,
    );
    expect(shutdownHtml).toContain('data-testid="my-work-streak-card"');
    expect(shutdownHtml).toContain('Chuỗi 3 ngày');
  });

  it('maintains strict VI/EN i18n parity without em dashes or assistant wording for Wave 20 keys', () => {
    expect(Object.keys(viMessages.myWork.filters).sort()).toEqual(Object.keys(enMessages.myWork.filters).sort());
    expect(Object.keys(viMessages.myWork.moreMenu).sort()).toEqual(Object.keys(enMessages.myWork.moreMenu).sort());
    expect(Object.keys(viMessages.myWork.streak).sort()).toEqual(Object.keys(enMessages.myWork.streak).sort());

    const samples = [
      ...Object.values(viMessages.myWork.filters),
      ...Object.values(enMessages.myWork.filters),
      ...Object.values(viMessages.myWork.moreMenu),
      ...Object.values(enMessages.myWork.moreMenu),
      viMessages.myWork.table.colActions,
      enMessages.myWork.table.colActions,
      viMessages.myWork.listShowAll,
      enMessages.myWork.listShowAll,
      viMessages.myWork.syncBar.compactNotConnected,
      enMessages.myWork.syncBar.compactNotConnected,
      viMessages.myWork.syncBar.compactConnected,
      enMessages.myWork.syncBar.compactConnected,
    ];
    for (const copy of samples) {
      expect(copy).not.toMatch(/[\u2013\u2014]/);
      expect(copy.toLowerCase()).not.toContain('assistant');
      expect(copy.toLowerCase()).not.toContain('trợ lý');
    }
  });
});
