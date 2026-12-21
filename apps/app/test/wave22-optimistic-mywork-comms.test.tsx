// SPDX-License-Identifier: AGPL-3.0-only
// Wave 22 Slice 2 (#9215, Refs #9213): Unit & mounted DOM tests for 0ms Optimistic UI + rollback,
// keepPreviousData transition stability, TanStack Router hover preloading, and content-visibility classes
// across My Work (/my-work, TodoQuickAddBar) and Project Comms.
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  MODULE_SCREENS,
  addTodoLocalDays,
  todoDueInstant,
  todoStanding,
  zonedDate,
  type contract,
  type MyCalendar,
  type MyWork,
  type ProjectCommsChannelItem,
  type ProjectCommsInboxItem,
  type ProjectCommsMessageItem,
  type ProjectCommsThreadGetResult,
  type ProjectCommsThreadItem,
  type ProjectMemberView,
  type Todo,
  type TodoListsResponse,
  type TodoPriority,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { browserTimeZone } from '../src/lib/my-work.ts';
import { currentToasts, dismissToast, runToastAction } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  slug: 'demo-org',
  modules: [] as string[],
  calls: [] as Array<{ route: string; input: unknown; orgSlug: string | null }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  prefetchedQueries: [] as Array<{ route: string; input: unknown }>,
}));

testState.modules = Object.keys(MODULE_SCREENS);

function invokeMutationRoute(route: string, input: unknown, orgSlug?: string | null): Promise<unknown> {
  testState.calls.push({ route, input, orgSlug: orgSlug ?? testState.currentOrg });
  const handler = testState.mutationHandlers.get(route);
  if (handler) return handler(input);
  return Promise.resolve({});
}

function invokeQueryRoute(route: string, input: unknown, queryKey: unknown[]): Promise<unknown> {
  testState.prefetchedQueries.push({ route, input });
  const handler = testState.queryHandlers.get(route);
  if (handler) return handler(input);
  const cached = testState.client.getQueryData(queryKey);
  if (cached !== undefined) return Promise.resolve(cached);
  return Promise.resolve({});
}

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: testState.modules,
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
  accessToken: async () => 'test-token',
  auth: () => ({ signOut: async () => undefined }),
  needsSecondFactor: async () => false,
  needsSecondFactorNow: async () => false,
  passwordResetBlocked: () => false,
  peekCallbackNotice: () => null,
  setCallbackNotice: () => undefined,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/media.ts', () => ({
  SM_UP: '(min-width: 40rem)',
  SPLIT_UP: '(min-width: 84rem)',
  INBOX_SPLIT_UP: '(min-width: 80rem)',
  scrollBehavior: () => 'auto',
  useMediaQuery: (query: string) => query === '(min-width: 64rem)',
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
      mutations: { retry: false },
    },
  });
  const makeNode = (path: string[], orgSlug?: string): unknown =>
    new Proxy((vars?: unknown) => invokeMutationRoute(path.join('.'), vars, orgSlug), {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const input = opts && 'input' in opts ? opts.input : undefined;
            const queryKey = opts && 'input' in opts ? [...path, opts.input] : [...path];
            return {
              queryKey,
              queryFn: () => invokeQueryRoute(path.join('.'), input, queryKey),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutationRoute(path.join('.'), vars, orgSlug),
          });
        }
        if (prop === 'call') {
          return (vars?: unknown) => invokeMutationRoute(path.join('.'), vars, orgSlug);
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : [...path]);
        }
        return makeNode([...path, prop], orgSlug);
      },
    });
  const api = makeNode([]);
  return {
    orpc: api,
    client: api,
    clientForOrg: (slug: string) => makeNode([], slug),
    queryClient: testState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => testState.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      testState.currentOrg = slug;
    },
    isUnauthenticated: () => false,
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
    useParams: () => ({ slug: testState.slug, id: '00000000-0000-4000-8000-000000000001' }),
    useSearch: () => ({}),
    useLocation: () => ({ pathname: '/demo-org/my-work', searchStr: '' }),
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
      onClick,
      ...rest
    }: { render?: ReactNode; children?: ReactNode; onClick?: (e: unknown) => void } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const isDisabled =
        Boolean(rest.disabled) || (isValidElement(render) && Boolean((render.props as { disabled?: boolean }).disabled));
      const handleClick = (e: unknown) => {
        if (isDisabled) return;
        onClick?.(e);
        ctx.setOpen(!ctx.open);
      };
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick: handleClick }, children);
      }
      return (
        <button type="button" onClick={handleClick} {...rest}>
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
      onClick,
      ...rest
    }: { render?: ReactNode; children?: ReactNode; onClick?: (e: unknown) => void } & Record<string, unknown>) => {
      const ctx = useContext(MenuCtx);
      const isDisabled =
        Boolean(rest.disabled) || (isValidElement(render) && Boolean((render.props as { disabled?: boolean }).disabled));
      const handleClick = (e: unknown) => {
        if (isDisabled) return;
        onClick?.(e);
        ctx.setOpen(!ctx.open);
      };
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick: handleClick }, children);
      }
      return (
        <button type="button" onClick={handleClick} {...rest}>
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
    DropdownMenuLinkItem: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <a {...rest}>{children}</a>
    ),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuRadioItem: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <button type="button" {...rest}>
        {children}
      </button>
    ),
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

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext, useState } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: (v: string) => void }>({ value: '' });
  return {
    Tabs: ({
      value,
      defaultValue,
      onValueChange,
      children,
    }: {
      value?: string;
      defaultValue?: string;
      onValueChange?: (v: string) => void;
      children?: ReactNode;
    }) => {
      const [internal, setInternal] = useState(defaultValue ?? '');
      const current = value ?? internal;
      return (
        <TabsCtx.Provider
          value={{
            value: current,
            onValueChange: (next) => {
              if (value === undefined) setInternal(next);
              onValueChange?.(next);
            },
          }}
        >
          <div data-slot="tabs">{children}</div>
        </TabsCtx.Provider>
      );
    },
    TabsList: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div role="tablist" {...rest}>
        {children}
      </div>
    ),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return (
        <button
          type="button"
          role="tab"
          aria-selected={ctx.value === value}
          onClick={() => ctx.onValueChange?.(value)}
          {...rest}
        >
          {children}
        </button>
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? <div role="tabpanel" {...rest}>{children}</div> : null;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MyWorkPage } = await import('../src/routes/my-work.tsx');
// Pre-warm lazy MyWorkPage sub-chunks so React.lazy resolves deterministically during mounted DOM tests (#10089).
await import('../src/components/my-work-calendar-sync-bar.tsx');
await import('../src/components/my-work/my-work-timebox-calendar.tsx');
await import('../src/components/todo-detail-modal.tsx');
const { TodoQuickAddBar } = await import('../src/components/todo-quick-add.tsx');
const { ProjectCommsWorkspace, ProjectCommsInboxPanel } = await import(
  '../src/components/projects/project-comms-workspace.tsx'
);
const {
  applyOptimisticTodoComplete,
  applyOptimisticTodoCreate,
  applyOptimisticTodoQuickUpdate,
  applyOptimisticTodoReschedule,
  buildOptimisticTodoFromCreate,
  enqueueTodoTx,
  readFreshCachedTodoForQuickUpdate,
  reconcileOptimisticTodoId,
  rollbackTodoTx,
  settleTodoTx,
  updateTodoTx,
} = await import('../src/lib/my-work-optimistic.ts');
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');
const {
  bumpCacheEpoch,
  createOptimisticTxStore,
  createOrgScopedKeepPreviousData,
  getCacheEpoch,
  invalidateQueriesWithOptimisticGuard,
  matchesQueryKeyPrefix,
} = await import('../src/lib/cache-epoch.ts');
const { invalidateHint } = await import('../src/lib/stream.ts');
const {
  applyOptimisticCommsMarkRead,
  enqueueCommsTx,
  rollbackCommsTx,
} = await import('../src/lib/comms-optimistic.ts');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
  });
}

async function flushLazy(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
  await flushMicrotasks();
}

function clearAllToasts(): void {
  for (const item of currentToasts()) dismissToast(item.id);
}

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000011';
const THREAD_1_ID = '00000000-0000-4000-8000-000000000021';
const THREAD_2_ID = '00000000-0000-4000-8000-000000000022';
const MSG_1_ID = '00000000-0000-4000-8000-000000000031';
const MSG_2_ID = '00000000-0000-4000-8000-000000000032';
const USER_1_ID = '00000000-0000-4000-8000-000000000055';
const USER_2_ID = '00000000-0000-4000-8000-000000000056';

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
    timeZone: browserTimeZone(),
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
    createdAt: '2026-12-15T01:00:00.000Z',
    updatedAt: '2026-12-15T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    ...overrides,
  };
}

const TEST_TODAY = zonedDate(browserTimeZone(), Date.now());
const TEST_TOMORROW = addTodoLocalDays(TEST_TODAY, 1);

function seedMyWork(overrides: Partial<MyWork> = {}): void {
  const lists: TodoListsResponse = {
    inboxCount: 2,
    lists: [
      {
        id: 'list-1',
        name: 'Kế toán',
        color: 'blue',
        sections: [],
        sortKey: 'V',
        openCount: 2,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  };
  const myWork: MyWork = {
    todos: [
      makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY }),
      makeTodo({ id: 'todo-2', title: 'Gọi khách hàng', priority: 3, group: 'today', dueOn: TEST_TODAY }),
    ],
    tasks: [],
    tasksTruncated: false,
    projectsAvailable: true,
    noSeatHint: false,
    ...overrides,
  };
  testState.client.setQueryData(['me', 'get'], {
    userId: USER_1_ID,
    email: 'owner@example.com',
    displayName: 'Minh',
    orgs: [{ orgId: 'org-1', slug: 'demo-org', name: 'Demo', role: 'owner' }],
  });
  testState.client.setQueryData(['notes', 'todos', 'lists', 'list', {}], lists);
  testState.client.setQueryData(['notes', 'todos', 'filters', 'list', {}], { filters: [] });
  testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], myWork);
  testState.client.setQueryData(['notes', 'todos', 'list', { view: 'done', limit: 100 }], [
    makeTodo({
      id: 'todo-done-1',
      title: 'Việc đã xong mẫu',
      status: 'done',
      group: null,
      doneAt: '2026-12-15T10:00:00.000Z',
    }),
  ]);
}

function wrapApp(node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale="vi" timeZone={browserTimeZone()} messages={catalog('vi')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('Wave 22 Slice 2 (#9215): My Work 0ms optimistic UI, rollback & keepPreviousData', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    clearAllToasts();
    testState.calls = [];
    testState.mutationHandlers.clear();
    testState.queryHandlers.clear();
    testState.prefetchedQueries = [];
    testState.currentOrg = 'demo-org';
    testState.slug = 'demo-org';
    testState.modules = Object.keys(MODULE_SCREENS);
    testState.client.clear();
  });

  afterEach(async () => {
    setCurrentOrg(null);
    await domHarness.teardownScopedDom();
    clearAllToasts();
  });

  it('completes todo at 0ms with immediate Undo toast and reopens at 0ms; rolls back and shows error toast on RPC failure', async () => {
    seedMyWork();
    const firstComplete = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const firstReopen = createDeferred<{ status: 'open' }>();
    testState.mutationHandlers.set('notes.todos.complete', () => firstComplete.promise);
    testState.mutationHandlers.set('notes.todos.reopen', () => firstReopen.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    expect(container.querySelector('[data-todo-id="todo-1"]')).not.toBeNull();
    const groupContainer = container.querySelector('[data-testid="todo-group-today"]');
    expect(groupContainer?.className).toContain('ludy-cv-group');
    expect(container.querySelector('[data-todo-id="todo-1"]')?.className).toContain('ludy-cv-row');

    // Click complete checkbox while RPC is unresolved -> 0ms removal + Undo toast immediately.
    const chk = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]') ?? null;
    expect(chk).not.toBeNull();
    await act(async () => {
      chk!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();
    const cachedAfterComplete = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(cachedAfterComplete?.todos.map((t) => t.id)).toEqual(['todo-2']);

    const undoToast = currentToasts().find((t) => t.action?.label === 'Hoàn tác');
    expect(undoToast).toBeDefined();
    expect(undoToast?.tone).toBe('success');

    // Resolve complete and click Undo -> todo restores at 0ms even while reopen is still pending.
    await act(async () => {
      firstComplete.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();

    await act(async () => {
      runToastAction(undoToast!.id);
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-1"]')).not.toBeNull();
    expect(testState.calls.some((c) => c.route === 'notes.todos.reopen')).toBe(true);

    await act(async () => {
      firstReopen.resolve({ status: 'open' });
    });
    await flushMicrotasks();

    // Now test failure rollback: complete rejects -> rolls back todo-2, removes Undo toast, shows error toast.
    clearAllToasts();
    const failingComplete = createDeferred<{ status: 'done'; nextTodoId: null }>();
    testState.mutationHandlers.set('notes.todos.complete', () => failingComplete.promise);
    const chk2 = container.querySelector('[data-todo-id="todo-2"]')?.querySelector('[data-testid="todo-priority-checkbox"]') ?? null;
    await act(async () => {
      chk2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-todo-id="todo-2"]')).toBeNull();
    expect(currentToasts().some((t) => t.action?.label === 'Hoàn tác')).toBe(true);

    await act(async () => {
      failingComplete.reject(new Error('Complete failed'));
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-2"]')).not.toBeNull();
    expect(currentToasts().some((t) => t.action?.label === 'Hoàn tác')).toBe(false);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Complete failed'))).toBe(true);
  });

  it('inserts optimistic Quick Add item and clears input at 0ms; swaps real ID on success and restores input + rolls back on error', async () => {
    seedMyWork();
    const createOk = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', () => createOk.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    const input = container.querySelector('[data-testid="todo-quick-add-input"]')!;
    const form = input.closest('form')!;
    await act(async () => {
      setFakeInputValue(input, 'Mua giấy in P1 #ops');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Input cleared and optimistic row visible before create settles.
    expect(input.value).toBe('');
    const findOptimisticRow = () =>
      container.querySelectorAll('[data-todo-id]').find((el) => el.getAttribute('data-todo-id')?.startsWith('optimistic-todo-')) ?? null;
    const optimisticRow = findOptimisticRow();
    expect(optimisticRow).not.toBeNull();
    expect(optimisticRow?.textContent).toContain('Mua giấy in');

    await act(async () => {
      createOk.resolve({ todoId: 'real-todo-999', revision: 1 });
    });
    await flushMicrotasks();

    const cachedAfterOk = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(cachedAfterOk?.todos.some((t) => t.id === 'real-todo-999')).toBe(true);
    expect(cachedAfterOk?.todos.some((t) => t.id.startsWith('optimistic-todo-'))).toBe(false);

    // Rejection case: restores input text, rolls back optimistic row, raises error toast.
    clearAllToasts();
    const createFail = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', () => createFail.promise);

    await act(async () => {
      setFakeInputValue(input, 'Việc thất bại');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(input.value).toBe('');
    expect(findOptimisticRow()).not.toBeNull();

    await act(async () => {
      createFail.reject(new Error('Create RPC timeout'));
    });
    await flushMicrotasks();

    expect(input.value).toBe('Việc thất bại');
    expect(findOptimisticRow()).toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Create RPC timeout'))).toBe(true);
  });

  it('skips todos.get during quickUpdate when cached detail matches revision, updates at 0ms, and rolls back reschedule/update errors', async () => {
    seedMyWork();
    const detailTodo: Todo = {
      ...makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY, revision: 1 }),
      details: 'Kiểm tra phụ lục',
      checklist: [],
      links: [],
    };
    testState.client.setQueryData(['notes', 'todos', 'get', { todoId: 'todo-1' }], detailTodo);

    const updateDeferred = createDeferred<{ todo: Todo }>();
    testState.mutationHandlers.set('notes.todos.update', () => updateDeferred.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    // Open priority popover on todo-1 and pick P2 while update is unresolved.
    const prioTrigger = container.querySelector('[data-testid="todo-inline-priority-trigger-todo-1"]');
    expect(prioTrigger).not.toBeNull();
    await act(async () => {
      prioTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const pickP2 = container.querySelector('[data-testid="todo-inline-priority-option-2"]');
    expect(pickP2).not.toBeNull();
    await act(async () => {
      pickP2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Verify 0ms priority update in cache & DOM without calling notes.todos.get.
    expect(testState.calls.some((c) => c.route === 'notes.todos.get')).toBe(false);
    expect(testState.calls.some((c) => c.route === 'notes.todos.update')).toBe(true);
    const updatedChk = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]') ?? null;
    expect(updatedChk?.getAttribute('data-priority')).toBe('2');

    // Reject update -> rolls back priority to 1 + error toast.
    await act(async () => {
      updateDeferred.reject(new Error('Update failed'));
    });
    await flushMicrotasks();
    expect(
      container
        .querySelector('[data-todo-id="todo-1"]')
        ?.querySelector('[data-testid="todo-priority-checkbox"]')
        ?.getAttribute('data-priority'),
    ).toBe('1');
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Update failed'))).toBe(true);

    // Switch Upcoming -> move next day optimistically + rollback on error.
    clearAllToasts();
    const reschedDeferred = createDeferred<{ todoIds: string[] }>();
    testState.mutationHandlers.set('notes.todos.reschedule', () => reschedDeferred.promise);
    const upcomingTab = container.querySelector('[data-testid="my-work-tab-upcoming"]');
    await act(async () => {
      upcomingTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const moveNextBtn = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-move-next-day"]') ?? null;
    expect(moveNextBtn).not.toBeNull();
    await act(async () => {
      moveNextBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const cachedResched = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(cachedResched?.todos.find((t) => t.id === 'todo-1')?.dueOn).toBe(TEST_TOMORROW);

    await act(async () => {
      reschedDeferred.reject(new Error('Reschedule failed'));
    });
    await flushMicrotasks();
    const rolledBack = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(rolledBack?.todos.find((t) => t.id === 'todo-1')?.dueOn).toBe(TEST_TODAY);
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Reschedule failed'))).toBe(true);
  });

  it('never flashes ListSkeleton when switching Done/Upcoming/filters via keepPreviousData', async () => {
    seedMyWork();
    const pendingDoneList = createDeferred<TodoSummary[]>();
    testState.queryHandlers.set('notes.todos.list', () => pendingDoneList.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    // Switch to Done while full limit=500 fetch is unresolved -> streakDoneQuery placeholder prevents skeleton flash.
    const doneTab = container.querySelector('[data-testid="my-work-tab-done"]');
    await act(async () => {
      doneTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.textContent).toContain('Việc đã xong mẫu');

    await act(async () => {
      pendingDoneList.resolve([
        makeTodo({ id: 'todo-done-1', title: 'Việc đã xong mẫu', status: 'done', group: null, doneAt: '2026-12-15T10:00:00.000Z' }),
      ]);
    });
    await flushMicrotasks();

    // Switch back to Open and change Priority filter while new myWork fetch is unresolved -> keepPreviousData preserves rows with zero skeleton and locks row mutations.
    const pendingFiltered = createDeferred<MyWork>();
    testState.queryHandlers.set('notes.todos.myWork', () => pendingFiltered.promise);
    const openTab = container.querySelector('[data-testid="my-work-tab-open"]');
    await act(async () => {
      openTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const filtersTrigger = container.querySelector('[data-testid="my-work-filters-trigger"]')!;
    await act(async () => {
      filtersTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const prioFilterSelect = container.querySelector('[data-testid="my-work-priority-filter"]')!;
    await act(async () => {
      for (const opt of prioFilterSelect.querySelectorAll('option')) opt.selected = opt.value === '1';
      prioFilterSelect.value = '1';
      prioFilterSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelector('[data-todo-id="todo-1"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-timeblock-trigger"]')?.disabled).toBe(true);

    await act(async () => {
      pendingFiltered.resolve({ todos: [], tasks: [], tasksTruncated: false, projectsAvailable: true, noSeatHint: false });
    });
    await flushMicrotasks();

    // Switch to Upcoming with overdue todo A (P3), then change Priority filter to P4 while fetch B is unresolved -> bulk overdue reschedule MUST stay locked on placeholder data!
    const yesterday = addTodoLocalDays(TEST_TODAY, -1);
    const upcomingOverdueA = makeTodo({
      id: 'todo-overdue-a',
      title: 'Việc quá hạn danh sách A',
      priority: 3,
      group: 'overdue',
      overdue: true,
      dueOn: yesterday,
    });
    const upcomingOverdueB = makeTodo({
      id: 'todo-overdue-b',
      title: 'Việc quá hạn danh sách B',
      priority: 4,
      group: 'overdue',
      overdue: true,
      dueOn: yesterday,
    });
    const pendingUpcomingB = createDeferred<MyWork>();
    testState.queryHandlers.set('notes.todos.myWork', (raw) => {
      const inp = raw as { priority?: number } | undefined;
      if (inp?.priority === 4) return pendingUpcomingB.promise;
      if (inp?.priority === 3) {
        return Promise.resolve({
          todos: [upcomingOverdueA],
          tasks: [],
          tasksTruncated: false,
          projectsAvailable: true,
          noSeatHint: false,
        } satisfies MyWork);
      }
      return Promise.resolve({ todos: [], tasks: [], tasksTruncated: false, projectsAvailable: true, noSeatHint: false });
    });

    const prioSelectP3 = container.querySelector('[data-testid="my-work-priority-filter"]')!;
    await act(async () => {
      for (const opt of prioSelectP3.querySelectorAll('option')) opt.selected = opt.value === '3';
      prioSelectP3.value = '3';
      prioSelectP3.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const upcomingTab = container.querySelector('[data-testid="my-work-tab-upcoming"]')!;
    await act(async () => {
      upcomingTab.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-todo-id="todo-overdue-a"]')).not.toBeNull();

    // Now switch filter to P4 while upcoming P4 fetch is pending -> keeps overdue A dimmed and locks bulk overdue reschedule & row buttons!
    testState.calls = [];
    const prioFilterUpcoming = container.querySelector('[data-testid="my-work-priority-filter"]')!;
    await act(async () => {
      for (const opt of prioFilterUpcoming.querySelectorAll('option')) opt.selected = opt.value === '4';
      prioFilterUpcoming.value = '4';
      prioFilterUpcoming.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelector('[data-testid="my-work-upcoming-agenda"]')?.className).toContain('opacity-70');
    expect(container.querySelector('[data-todo-id="todo-overdue-a"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="overdue-reschedule-popover-trigger"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-todo-id="todo-overdue-a"]')?.querySelector('[data-testid="todo-move-next-day"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-todo-id="todo-overdue-a"]')?.querySelector('[data-testid="todo-priority-checkbox"]')?.disabled).toBe(true);

    // Even if clicks are dispatched to disabled triggers/buttons during transition, zero reschedule/complete mutations fire.
    await act(async () => {
      container.querySelector('[data-testid="overdue-reschedule-popover-trigger"]')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      container.querySelector('[data-testid="overdue-reschedule-today"]')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
      container.querySelector('[data-todo-id="todo-overdue-a"]')?.querySelector('[data-testid="todo-move-next-day"]')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    expect(testState.calls.some((c) => c.route === 'notes.todos.reschedule')).toBe(false);

    // Resolve P4 upcoming fetch -> replaces overdue A with B and unlocks bulk reschedule targeting only B.
    testState.mutationHandlers.set('notes.todos.reschedule', () => Promise.resolve({ todoIds: ['todo-overdue-b'] }));
    await act(async () => {
      pendingUpcomingB.resolve({
        todos: [upcomingOverdueB],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-overdue-b"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-id="todo-overdue-a"]')).toBeNull();
    const unlockedOverdueTrigger = container.querySelector('[data-testid="overdue-reschedule-popover-trigger"]')!;
    expect(unlockedOverdueTrigger.disabled).toBeFalsy();
    await act(async () => {
      unlockedOverdueTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="overdue-reschedule-today"]')?.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    const rescheduledCall = testState.calls.find((c) => c.route === 'notes.todos.reschedule');
    expect((rescheduledCall?.input as { todoIds?: string[] } | undefined)?.todoIds).toEqual(['todo-overdue-b']);
  });

  it('guards cross-org rollback epochs, overlapping quickUpdate dirty details, and mid-flight Quick Capture drafts', async () => {
    // 1. Overlapping quickUpdate keeps second call from reusing uncommitted optimistic detail fields.
    seedMyWork();
    const cacheKeys = {
      myWorkKey: ['notes', 'todos', 'myWork'],
      listKey: ['notes', 'todos', 'list'],
      getKey: (todoId: string) => ['notes', 'todos', 'get', { todoId }],
    };
    const detailTodo: Todo = {
      ...makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY, revision: 1 }),
      details: '',
      checklist: [],
      links: [],
    };
    testState.client.setQueryData(cacheKeys.getKey('todo-1'), detailTodo);

    expect(readFreshCachedTodoForQuickUpdate(testState.client, cacheKeys, 'todo-1')?.priority).toBe(1);
    const tx1 = await enqueueTodoTx(testState.client, cacheKeys, {
      detailTodoIds: ['todo-1'],
      dirtyTodoIds: ['todo-1'],
      apply: () =>
        applyOptimisticTodoQuickUpdate(testState.client, cacheKeys, {
          todoId: 'todo-1',
          priority: 2,
          viewerTz: browserTimeZone(),
        }),
    });
    // In-flight dirty flag blocks reading uncommitted priority: 2 as server-confirmed base.
    expect(readFreshCachedTodoForQuickUpdate(testState.client, cacheKeys, 'todo-1')).toBeNull();
    settleTodoTx(testState.client, tx1, () => undefined);

    // 2. Cross-org queryClient.clear() invalidates prior snapshot epochs so delayed rollback cannot poison Org B.
    const snapA = await enqueueTodoTx(testState.client, cacheKeys, {
      detailTodoIds: ['todo-1'],
      dirtyTodoIds: ['todo-1'],
      apply: () => applyOptimisticTodoComplete(testState.client, cacheKeys, 'todo-1'),
    });
    testState.client.clear();
    const orgBData: MyWork = {
      todos: [makeTodo({ id: 'org-b-1', title: 'Việc của tổ chức B', priority: 4, group: 'today', dueOn: TEST_TODAY })],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    };
    testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], orgBData);
    expect(rollbackTodoTx(testState.client, snapA)).toBe(false);
    const currentAfterClear = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(currentAfterClear?.todos.map((t) => t.id)).toEqual(['org-b-1']);

    // 3. TodoQuickAddBar reports cleared: false if user starts typing a new draft while create is pending.
    testState.client.clear();
    seedMyWork();
    const pendingCreate = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', () => pendingCreate.promise);
    const onCreatedCalls: Array<{ title: string; cleared: boolean }> = [];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <TodoQuickAddBar
            onCreated={(title, meta) => {
              onCreatedCalls.push({ title, cleared: meta.cleared });
            }}
          />,
        ),
      );
    });

    const input = container.querySelector('[data-testid="todo-quick-add-input"]')!;
    const form = input.closest('form')!;
    await act(async () => {
      setFakeInputValue(input, 'Việc thứ nhất');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(input.value).toBe('');

    // User immediately types next item before first create settles.
    await act(async () => {
      setFakeInputValue(input, 'Đang gõ việc thứ hai');
    });
    await act(async () => {
      pendingCreate.resolve({ todoId: 'todo-new-1', revision: 1 });
    });
    await flushMicrotasks();

    expect(onCreatedCalls).toEqual([{ title: 'Việc thứ nhất', cleared: false }]);
    expect(input.value).toBe('Đang gõ việc thứ hai');
  });

  it('rolls back only the failed concurrent todo mutation without reverting sibling in-flight or succeeded operations', async () => {
    // Part 1: Complete todo-1 and todo-2 concurrently; todo-1 fails while todo-2 is still pending -> todo-2 stays completed!
    seedMyWork();
    const pendingComplete1 = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const pendingComplete2 = createDeferred<{ status: 'done'; nextTodoId: null }>();
    testState.mutationHandlers.set('notes.todos.complete', (raw) => {
      const inp = raw as { todoId: string };
      if (inp.todoId === 'todo-1') return pendingComplete1.promise;
      if (inp.todoId === 'todo-2') return pendingComplete2.promise;
      return Promise.resolve({ status: 'done', nextTodoId: null });
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    const chk1 = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    const chk2 = container.querySelector('[data-todo-id="todo-2"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    expect(chk1).not.toBeNull();
    expect(chk2).not.toBeNull();

    await act(async () => {
      chk1!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      chk2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();
    expect(container.querySelector('[data-todo-id="todo-2"]')).toBeNull();

    // todo-1 fails while todo-2 is still pending: only todo-1 rolls back; todo-2 remains completed.
    await act(async () => {
      pendingComplete1.reject(new Error('Complete A failed'));
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-todo-id="todo-1"]')).not.toBeNull();
    expect(container.querySelector('[data-todo-id="todo-2"]')).toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Complete A failed'))).toBe(true);

    await act(async () => {
      pendingComplete2.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();

    // Part 2: Complete todo-1 and todo-2 concurrently; todo-2 SUCCEEDS first, then todo-1 fails -> todo-2 still stays completed!
    await domHarness.teardownScopedDom();
    clearAllToasts();
    testState.client.clear();
    seedMyWork();
    const pendingComplete1b = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const pendingComplete2b = createDeferred<{ status: 'done'; nextTodoId: null }>();
    testState.mutationHandlers.set('notes.todos.complete', (raw) => {
      const inp = raw as { todoId: string };
      if (inp.todoId === 'todo-1') return pendingComplete1b.promise;
      return pendingComplete2b.promise;
    });

    const body2 = domHarness.installScopedDom();
    const container2 = new FakeDomNode(1, 'div');
    body2.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    domHarness.setMountedRoot(root2);

    await act(async () => {
      root2.render(wrapApp(<MyWorkPage />));
    });

    const chk1b = container2.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    const chk2b = container2.querySelector('[data-todo-id="todo-2"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    await act(async () => {
      chk1b!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      chk2b!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    await act(async () => {
      pendingComplete2b.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();
    await act(async () => {
      pendingComplete1b.reject(new Error('Complete A delayed failure'));
    });
    await flushMicrotasks();

    expect(container2.querySelector('[data-todo-id="todo-1"]')).not.toBeNull();
    expect(container2.querySelector('[data-todo-id="todo-2"]')).toBeNull();

    // Part 3: Concurrent Quick Add: item 1 succeeds + reconciles real ID, then item 2 fails -> item 1 stays with real ID and item 2 restores draft.
    const create1 = createDeferred<{ todoId: string; revision: number }>();
    const create2 = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', (raw) => {
      const inp = raw as { title: string };
      return inp.title === 'Việc thành công' ? create1.promise : create2.promise;
    });
    const input = container2.querySelector('[data-testid="todo-quick-add-input"]')!;
    const form = input.closest('form')!;

    await act(async () => {
      setFakeInputValue(input, 'Việc thành công');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    await act(async () => {
      setFakeInputValue(input, 'Việc bị lỗi');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    await act(async () => {
      create1.resolve({ todoId: 'real-todo-keep-1', revision: 1 });
    });
    await flushMicrotasks();
    await act(async () => {
      create2.reject(new Error('Create B failed'));
    });
    await flushMicrotasks();

    const finalWork = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(finalWork?.todos.some((t) => t.id === 'real-todo-keep-1' && t.title === 'Việc thành công')).toBe(true);
    expect(finalWork?.todos.some((t) => t.title === 'Việc bị lỗi')).toBe(false);
    expect(input.value).toBe('Việc bị lỗi');

    // Part 4: Failed Quick Add while user is actively typing new text preserves new text AND offers Restore draft toast action.
    clearAllToasts();
    const createFailMidTyping = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', () => createFailMidTyping.promise);
    await act(async () => {
      setFakeInputValue(input, 'Việc bị rớt mạng A');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    await act(async () => {
      setFakeInputValue(input, 'Đang soạn việc B');
    });
    await act(async () => {
      createFailMidTyping.reject(new Error('Network offline'));
    });
    await flushMicrotasks();

    expect(input.value).toBe('Đang soạn việc B');
    const restoreTodoToast = currentToasts().find(
      (toastItem) => toastItem.tone === 'error' && toastItem.action?.label === 'Khôi phục bản nháp',
    );
    expect(restoreTodoToast).toBeDefined();
    await act(async () => {
      runToastAction(restoreTodoToast!.id);
    });
    expect(input.value).toBe('Việc bị rớt mạng A');

    // Part 5: Serializes overlapping quickUpdate mutations per todoId so the second waits for the first commit before calling todos.get.
    clearAllToasts();
    testState.calls = [];
    testState.prefetchedQueries = [];
    const detailForSerialize: Todo = {
      ...makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY, revision: 1 }),
      details: '',
      checklist: [],
      links: [],
    };
    testState.client.setQueryData(['notes', 'todos', 'get', { todoId: 'todo-1' }], detailForSerialize);
    const updateA = createDeferred<{ todo: Todo }>();
    const updateB = createDeferred<{ todo: Todo }>();
    testState.mutationHandlers.set('notes.todos.update', (raw) => {
      const inp = raw as { priority: TodoPriority; revision: number };
      return inp.priority === 2 ? updateA.promise : updateB.promise;
    });
    testState.mutationHandlers.set('notes.todos.get', () =>
      Promise.resolve({ ...detailForSerialize, priority: 2, revision: 2 }),
    );

    const prioTrigger = container2.querySelector('[data-testid="todo-inline-priority-trigger-todo-1"]')!;
    await act(async () => {
      prioTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container2.querySelector('[data-testid="todo-inline-priority-option-2"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    await act(async () => {
      prioTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container2.querySelector('[data-testid="todo-inline-priority-option-3"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    // While update A (rev 1 -> 2) is in flight, update B has NOT called todos.get yet!
    expect(testState.calls.some((c) => c.route === 'notes.todos.get')).toBe(false);

    await act(async () => {
      updateA.resolve({ todo: { ...detailForSerialize, priority: 2, revision: 2 } });
    });
    await flushMicrotasks();

    // After A commits rev 2, B fetches server-confirmed rev 2 via todos.get and sends update with rev 2!
    expect(testState.calls.some((c) => c.route === 'notes.todos.get')).toBe(true);
    const updateCalls = testState.calls.filter((c) => c.route === 'notes.todos.update');
    expect(updateCalls).toHaveLength(2);
    expect((updateCalls[1]?.input as { revision?: number; priority?: number } | undefined)?.revision).toBe(2);
    expect((updateCalls[1]?.input as { revision?: number; priority?: number } | undefined)?.priority).toBe(3);

    await act(async () => {
      updateB.resolve({ todo: { ...detailForSerialize, priority: 3, revision: 3 } });
    });
    await flushMicrotasks();

    // Part 6: Replay during rollback never duplicates reconciled items onto newly-loaded queries not captured before tx1.
    await domHarness.teardownScopedDom();
    clearAllToasts();
    testState.client.clear();
    seedMyWork();
    const replayKeys = {
      myWorkKey: ['notes', 'todos', 'myWork'],
      listKey: ['notes', 'todos', 'list'],
      getKey: (todoId: string) => ['notes', 'todos', 'get', { todoId }],
    };
    const newItem = buildOptimisticTodoFromCreate(
      { title: 'Việc mới P1', priority: 1, tags: [] },
      'optimistic-todo-reconcile-check',
      browserTimeZone(),
    );
    const createTx = await enqueueTodoTx(testState.client, replayKeys, {
      apply: () => applyOptimisticTodoCreate(testState.client, replayKeys, newItem),
    });
    const failTx = await enqueueTodoTx(testState.client, replayKeys, {
      detailTodoIds: ['todo-1'],
      dirtyTodoIds: ['todo-1'],
      apply: () => applyOptimisticTodoComplete(testState.client, replayKeys, 'todo-1'),
    });
    updateTodoTx(testState.client, createTx, () =>
      reconcileOptimisticTodoId(testState.client, replayKeys, 'optimistic-todo-reconcile-check', 'real-todo-p1', 1),
    );
    settleTodoTx(testState.client, createTx, () => undefined);
    // Simulate switching filter to load a fresh query containing real-todo-p1 from server while failTx is still running.
    const freshP1Key = ['notes', 'todos', 'myWork', { timeZone: browserTimeZone(), priority: 1 }];
    testState.client.setQueryData<MyWork>(freshP1Key, {
      todos: [makeTodo({ id: 'real-todo-p1', title: 'Việc mới P1', priority: 1, group: 'today', dueOn: TEST_TODAY })],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    expect(rollbackTodoTx(testState.client, failTx)).toBe(true);
    settleTodoTx(testState.client, failTx, () => undefined);
    const p1AfterRollback = testState.client.getQueryData<MyWork>(freshP1Key);
    expect(p1AfterRollback?.todos.filter((t) => t.id === 'real-todo-p1')).toHaveLength(1);

    // Part 7: Serializes complete -> reopen status transitions on the same todoId and omits optimistic IDs from bulk overdue reschedule.
    clearAllToasts();
    testState.calls = [];
    testState.client.clear();
    const yesterday = addTodoLocalDays(TEST_TODAY, -1);
    seedMyWork({
      todos: [
        makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY }),
        makeTodo({ id: 'todo-overdue-real', title: 'Việc quá hạn thật', priority: 2, group: 'overdue', overdue: true, dueOn: yesterday }),
        makeTodo({ id: 'optimistic-todo-overdue', title: 'Việc quá hạn tạm', priority: 2, group: 'overdue', overdue: true, dueOn: yesterday }),
      ],
    });
    testState.client.setQueryData(['notes', 'todos', 'list', { view: 'done', limit: 500 }], []);
    const slowComplete = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const fastReopen = createDeferred<{ status: 'open' }>();
    const okReschedule = createDeferred<{ todoIds: string[] }>();
    testState.mutationHandlers.set('notes.todos.complete', () => slowComplete.promise);
    testState.mutationHandlers.set('notes.todos.reopen', () => fastReopen.promise);
    testState.mutationHandlers.set('notes.todos.reschedule', () => okReschedule.promise);

    const body3 = domHarness.installScopedDom();
    const container3 = new FakeDomNode(1, 'div');
    body3.appendChild(container3);
    const root3 = createRoot(container3 as unknown as Element);
    domHarness.setMountedRoot(root3);
    await act(async () => {
      root3.render(wrapApp(<MyWorkPage />));
    });

    const overdueTrigger = container3.querySelector('[data-testid="overdue-reschedule-popover-trigger"]')!;
    await act(async () => {
      overdueTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const overdueTodayBtn = container3.querySelector('[data-testid="overdue-reschedule-today"]')!;
    await act(async () => {
      overdueTodayBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const bulkReschedCall = testState.calls.find((c) => c.route === 'notes.todos.reschedule');
    expect((bulkReschedCall?.input as { todoIds?: string[] } | undefined)?.todoIds).toEqual(['todo-overdue-real']);

    await act(async () => {
      okReschedule.resolve({ todoIds: ['todo-overdue-real'] });
    });
    await flushMicrotasks();

    // Start complete on todo-1 (slowComplete unresolved), switch to Done tab, click reopen -> reopen MUST wait for slowComplete!
    const chkTodo1 = container3.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    await act(async () => {
      chkTodo1!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const doneTab3 = container3.querySelector('[data-testid="my-work-tab-done"]')!;
    await act(async () => {
      doneTab3.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const reopenTodo1Btn = container3.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    expect(reopenTodo1Btn).not.toBeNull();
    await act(async () => {
      reopenTodo1Btn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(testState.calls.some((c) => c.route === 'notes.todos.reopen')).toBe(false);

    // Switching active org mid-queue MUST still send the queued reopen to origin org 'demo-org', NOT 'org-b'!
    testState.currentOrg = 'org-b';
    await act(async () => {
      slowComplete.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();

    const reopenCall = testState.calls.find((c) => c.route === 'notes.todos.reopen');
    expect(reopenCall).toBeDefined();
    expect(reopenCall?.orgSlug).toBe('demo-org');
    await act(async () => {
      fastReopen.resolve({ status: 'open' });
    });
    await flushMicrotasks();

    // Part 8: Rapid consecutive Next-Day reschedule clicks on same todoId serialize D+1 then D+2 in order.
    testState.currentOrg = 'demo-org';
    testState.calls = [];
    testState.client.clear();
    seedMyWork();
    const resched1 = createDeferred<{ todoIds: string[] }>();
    const resched2 = createDeferred<{ todoIds: string[] }>();
    testState.mutationHandlers.set('notes.todos.reschedule', (raw) => {
      const inp = raw as { dueOn: string };
      return inp.dueOn === TEST_TOMORROW ? resched1.promise : resched2.promise;
    });
    const upcomingBtn = container3.querySelector('[data-testid="my-work-tab-upcoming"]')!;
    await act(async () => {
      upcomingBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const moveNextBtn1 = container3.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-move-next-day"]');
    expect(moveNextBtn1).not.toBeNull();
    await act(async () => {
      moveNextBtn1!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const moveNextBtn2 = container3.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-move-next-day"]');
    expect(moveNextBtn2).not.toBeNull();
    await act(async () => {
      moveNextBtn2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // While first reschedule (D+1) is in flight, second reschedule (D+2) must stay queued locally!
    const dayAfterTomorrow = addTodoLocalDays(TEST_TODAY, 2);
    expect(testState.calls.filter((c) => c.route === 'notes.todos.reschedule')).toHaveLength(1);
    const optimisticWork = testState.client.getQueryData<MyWork>([
      'notes',
      'todos',
      'myWork',
      { timeZone: browserTimeZone() },
    ]);
    expect(optimisticWork?.todos.find((t) => t.id === 'todo-1')?.dueOn).toBe(dayAfterTomorrow);

    await act(async () => {
      resched1.resolve({ todoIds: ['todo-1'] });
    });
    await flushMicrotasks();

    const reschedCalls = testState.calls.filter((c) => c.route === 'notes.todos.reschedule');
    expect(reschedCalls).toHaveLength(2);
    expect((reschedCalls[1]?.input as { dueOn?: string } | undefined)?.dueOn).toBe(dayAfterTomorrow);

    await act(async () => {
      resched2.resolve({ todoIds: ['todo-1'] });
    });
    await flushMicrotasks();

    // Part 9: Manual reorder skips optimistic anchors, and mid-flight timeblock -> untimeblock serializes & fetches fresh revision.
    await domHarness.teardownScopedDom();
    clearAllToasts();
    testState.calls = [];
    testState.prefetchedQueries = [];
    testState.client.clear();
    const t1Base = makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY, revision: 1 });
    seedMyWork({
      todos: [
        t1Base,
        makeTodo({ id: 'optimistic-todo-mid', title: 'Việc tạm ở giữa', priority: 2, group: 'today', dueOn: TEST_TODAY }),
        makeTodo({ id: 'todo-2', title: 'Gọi khách hàng', priority: 3, group: 'today', dueOn: TEST_TODAY, revision: 1 }),
      ],
    });
    const reorderDefer = createDeferred<{ ok: boolean }>();
    const timeblockDefer = createDeferred<{ todoId: string; revision: number }>();
    const untimeblockDefer = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.reorder', () => reorderDefer.promise);
    testState.mutationHandlers.set('notes.todos.timeblock', () => timeblockDefer.promise);
    testState.mutationHandlers.set('notes.todos.untimeblock', () => untimeblockDefer.promise);
    testState.mutationHandlers.set('notes.todos.get', () =>
      Promise.resolve({
        ...t1Base,
        revision: 2,
        dueTime: '09:00',
        durationMinutes: 30,
        details: '',
        checklist: [],
        links: [],
      }),
    );
    testState.queryHandlers.set('calendar.get', () => Promise.resolve({ events: [] }));
    testState.queryHandlers.set('calendar.connections', () => Promise.resolve([]));
    testState.queryHandlers.set('notes.todos.feed.get', () => Promise.resolve(null));
    testState.queryHandlers.set('meetings.agenda.list', () => Promise.resolve({ events: [] }));

    const body4 = domHarness.installScopedDom();
    const container4 = new FakeDomNode(1, 'div');
    body4.appendChild(container4);
    const root4 = createRoot(container4 as unknown as Element);
    domHarness.setMountedRoot(root4);
    await act(async () => {
      root4.render(wrapApp(<MyWorkPage />));
    });

    const todo2UpBtn = container4
      .querySelector('[data-todo-id="todo-2"]')
      ?.querySelectorAll('button')
      .find((b) => b.textContent.trim() === '↑');
    expect(todo2UpBtn).toBeDefined();
    await act(async () => {
      todo2UpBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const reorderCall = testState.calls.find((c) => c.route === 'notes.todos.reorder');
    expect(reorderCall?.input).toEqual({ todoId: 'todo-2', place: 'before', anchorId: 'todo-1' });
    await act(async () => {
      reorderDefer.resolve({ ok: true });
    });
    await flushMicrotasks();

    // Timeblock todo-1, then immediately untimeblock before timeblock finishes -> untimeblock waits, fetches revision 2, and sends rev 2!
    const timeblockTrigger = container4
      .querySelector('[data-todo-id="todo-1"]')
      ?.querySelector('[data-testid="todo-timeblock-trigger"]');
    expect(timeblockTrigger).not.toBeNull();
    await act(async () => {
      timeblockTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const timeblockSaveBtn = container4.querySelector('[data-testid="timeblock-save-btn"]');
    expect(timeblockSaveBtn).not.toBeNull();
    await act(async () => {
      timeblockSaveBtn!.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const untimeblockBtn = container4
      .querySelector('[data-todo-id="todo-1"]')
      ?.querySelector('[data-testid="todo-untimeblock-btn"]');
    expect(untimeblockBtn).not.toBeNull();
    await act(async () => {
      untimeblockBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(testState.calls.some((c) => c.route === 'notes.todos.untimeblock')).toBe(false);
    await act(async () => {
      timeblockDefer.resolve({ todoId: 'todo-1', revision: 2 });
    });
    await flushMicrotasks();

    const untimeblockCall = testState.calls.find((c) => c.route === 'notes.todos.untimeblock');
    expect((untimeblockCall?.input as { revision?: number } | undefined)?.revision).toBe(2);
    await act(async () => {
      untimeblockDefer.resolve({ todoId: 'todo-1', revision: 3 });
    });
    await flushMicrotasks();

    // Optimistic quick-add todo on Calendar locks timeblock controls until server assigns a real UUID.
    const calTab = container4.querySelector('[data-testid="my-work-tab-calendar"]');
    expect(calTab).not.toBeNull();
    await act(async () => {
      calTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushLazy();
    const optQuickPreset = container4.querySelector('[data-testid="calendar-quick-preset-optimistic-todo-mid-30"]');
    const optSlotOpen = container4.querySelector('[data-testid="calendar-open-timeblock-optimistic-todo-mid"]');
    const realQuickPreset = container4.querySelector('[data-testid="calendar-quick-preset-todo-1-30"]');
    expect(optQuickPreset?.disabled).toBe(true);
    expect(optSlotOpen?.disabled).toBe(true);
    expect(realQuickPreset?.disabled).toBe(false);
    const timeblockCallsBefore = testState.calls.filter((c) => c.route === 'notes.todos.timeblock').length;
    await act(async () => {
      optQuickPreset?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const emptySlot09 =
      container4.querySelectorAll('button').find((btn) => {
        const testId = btn.getAttribute('data-testid') ?? '';
        return testId.startsWith('timebox-slot-') && testId.endsWith('-09:00');
      }) ?? null;
    expect(emptySlot09).not.toBeNull();
    await act(async () => {
      emptySlot09!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const pickOptTodo = container4.querySelector('[data-testid="timebox-slot-pick-todo-optimistic-todo-mid"]');
    const pickRealTodo = container4.querySelector('[data-testid="timebox-slot-pick-todo-todo-1"]');
    expect(pickOptTodo?.disabled).toBe(true);
    expect(pickRealTodo?.disabled).toBe(false);
    await act(async () => {
      pickOptTodo?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(testState.calls.filter((c) => c.route === 'notes.todos.timeblock')).toHaveLength(timeblockCallsBefore);

    // Part 10a: SSE stream invalidateHint defers watched todo queries while an optimistic tx is in flight, invalidates unrelated queries immediately, and flushes once drained.
    const streamQc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const orpcMyWorkKey = [['notes', 'todos', 'myWork'], { input: { timeZone: browserTimeZone() } }];
    const orpcPanelKey = [['notes', 'panel'], { input: { targetType: 'kernel.task', targetId: '00000000-0000-4000-8000-000000000001' } }];
    const streamKeys = {
      myWorkKey: [['notes', 'todos', 'myWork']],
      listKey: [['notes', 'todos', 'list']],
    };
    const dayPlus2 = addTodoLocalDays(TEST_TODAY, 2);
    streamQc.setQueryData<MyWork>(orpcMyWorkKey, {
      todos: [makeTodo({ id: 'todo-1', title: 'Việc D+0', group: 'today', dueOn: TEST_TODAY })],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    streamQc.setQueryData(orpcPanelKey, { notes: [] });
    const streamTx1 = await enqueueTodoTx(streamQc, streamKeys, {
      dirtyTodoIds: ['todo-1'],
      apply: () => applyOptimisticTodoReschedule(streamQc, streamKeys, ['todo-1'], TEST_TOMORROW),
    });
    const streamTx2 = await enqueueTodoTx(streamQc, streamKeys, {
      dirtyTodoIds: ['todo-1'],
      apply: () => applyOptimisticTodoReschedule(streamQc, streamKeys, ['todo-1'], dayPlus2),
    });
    settleTodoTx(streamQc, streamTx1, () => undefined);
    await invalidateHint(streamQc, { type: 'todo', id: '00000000-0000-4000-8000-000000000001' });
    expect(streamQc.getQueryState(orpcPanelKey)?.isInvalidated).toBe(true);
    expect(streamQc.getQueryState(orpcMyWorkKey)?.isInvalidated).toBe(false);
    expect(streamQc.getQueryData<MyWork>(orpcMyWorkKey)?.todos[0]?.dueOn).toBe(dayPlus2);
    // Watched query mounted after first invalidateHint pass but before store drains also gets invalidated on drain.
    const lateListKey = [['notes', 'todos', 'list'], { input: { view: 'done', limit: 100 } }];
    streamQc.setQueryData<TodoSummary[]>(lateListKey, []);
    expect(streamQc.getQueryState(lateListKey)?.isInvalidated).toBe(false);
    settleTodoTx(streamQc, streamTx2, () => undefined);
    expect(streamQc.getQueryState(orpcMyWorkKey)?.isInvalidated).toBe(true);
    expect(streamQc.getQueryState(lateListKey)?.isInvalidated).toBe(true);

    // Switching org / clearing cache while an optimistic tx is still in flight drops the stale stream guard immediately.
    const txOrgA = await enqueueTodoTx(streamQc, streamKeys, {
      dirtyTodoIds: ['todo-1'],
      apply: () => applyOptimisticTodoReschedule(streamQc, streamKeys, ['todo-1'], TEST_TOMORROW),
    });
    streamQc.clear();
    const orpcMyWorkOrgBKey = [['notes', 'todos', 'myWork'], { input: { timeZone: browserTimeZone(), org: 'b' } }];
    streamQc.setQueryData<MyWork>(orpcMyWorkOrgBKey, {
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    await invalidateHint(streamQc, { type: 'todo', id: '00000000-0000-4000-8000-000000000002' });
    expect(streamQc.getQueryState(orpcMyWorkOrgBKey)?.isInvalidated).toBe(true);
    settleTodoTx(streamQc, txOrgA, () => undefined);

    // Part 10b: Mid-flight server QueryCache update returning D+1 while tx2 (D+2) is pending keeps D+2 and updates rollback baseline to D+1.
    clearAllToasts();
    testState.calls = [];
    testState.queryHandlers.clear();
    testState.client.clear();
    seedMyWork();
    const myWorkRootKey = ['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }];
    const midTx1 = createDeferred<{ todoIds: string[] }>();
    const midTx2 = createDeferred<{ todoIds: string[] }>();
    testState.mutationHandlers.set('notes.todos.reschedule', (raw) => {
      const inp = raw as { dueOn: string };
      return inp.dueOn === TEST_TOMORROW ? midTx1.promise : midTx2.promise;
    });
    await domHarness.teardownScopedDom();
    const body5 = domHarness.installScopedDom();
    const container5 = new FakeDomNode(1, 'div');
    body5.appendChild(container5);
    const root5 = createRoot(container5 as unknown as Element);
    domHarness.setMountedRoot(root5);
    await act(async () => {
      root5.render(wrapApp(<MyWorkPage />));
    });
    await act(async () => {
      container5.querySelector('[data-testid="my-work-tab-upcoming"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    const mvBtn1 = container5.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-move-next-day"]');
    expect(mvBtn1).not.toBeNull();
    await act(async () => {
      mvBtn1!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const mvBtn2 = container5.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-move-next-day"]');
    expect(mvBtn2).not.toBeNull();
    await act(async () => {
      mvBtn2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    await act(async () => {
      midTx1.resolve({ todoIds: ['todo-1'] });
    });
    await flushMicrotasks();
    // Simulate polling/external fetch delivering D+1 from server while D+2 RPC is still in flight.
    testState.client.setQueryData<MyWork>(myWorkRootKey, {
      todos: [
        makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'next7', dueOn: TEST_TOMORROW }),
        makeTodo({ id: 'todo-2', title: 'Gọi khách hàng B', priority: 2, group: 'today', dueOn: TEST_TODAY }),
      ],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    expect(testState.client.getQueryData<MyWork>(myWorkRootKey)?.todos.find((t) => t.id === 'todo-1')?.dueOn).toBe(dayPlus2);
    // Reject D+2 -> must roll back to fresh server D+1 (TEST_TOMORROW), not stale D+0!
    await act(async () => {
      midTx2.reject(new Error('D+2 failed'));
    });
    await flushMicrotasks();
    expect(testState.client.getQueryData<MyWork>(myWorkRootKey)?.todos.find((t) => t.id === 'todo-1')?.dueOn).toBe(TEST_TOMORROW);

    // Part 10c: Unmounted Org A Undo toast after switching to Org B reopens todo in Org A via RPC without leaking Org A cache into Org B.
    clearAllToasts();
    testState.calls = [];
    testState.client.clear();
    setCurrentOrg('demo-org');
    testState.currentOrg = 'demo-org';
    seedMyWork();
    const slowCompleteCrossOrg = createDeferred<{ status: 'done'; nextTodoId: null }>();
    testState.mutationHandlers.set('notes.todos.complete', () => slowCompleteCrossOrg.promise);
    testState.mutationHandlers.set('notes.todos.reopen', () => Promise.resolve({ status: 'open' }));

    await domHarness.teardownScopedDom();
    const body6 = domHarness.installScopedDom();
    const container6 = new FakeDomNode(1, 'div');
    body6.appendChild(container6);
    const root6 = createRoot(container6 as unknown as Element);
    domHarness.setMountedRoot(root6);
    await act(async () => {
      root6.render(wrapApp(<MyWorkPage />));
    });
    const chk6 = container6.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    await act(async () => {
      chk6!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const undoToastOrgA = currentToasts().find((t) => t.action?.label === 'Hoàn tác');
    expect(undoToastOrgA).toBeDefined();

    // Unmount Org A page (leaving stale component activeSlugRef === 'demo-org') and enter Org B.
    await domHarness.teardownScopedDom();
    setCurrentOrg('org-b');
    testState.currentOrg = 'org-b';
    testState.client.clear();
    testState.client.setQueryData<MyWork>(myWorkRootKey, {
      todos: [makeTodo({ id: 'org-b-todo', title: 'Việc riêng của Org B', group: 'today', dueOn: TEST_TODAY })],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });

    await act(async () => {
      slowCompleteCrossOrg.resolve({ status: 'done', nextTodoId: null });
    });
    await act(async () => {
      runToastAction(undoToastOrgA!.id);
    });
    await flushMicrotasks();
    const crossOrgReopen = testState.calls.find((c) => c.route === 'notes.todos.reopen');
    expect(crossOrgReopen?.orgSlug).toBe('demo-org');
    expect(testState.client.getQueryData<MyWork>(myWorkRootKey)?.todos.map((t) => t.id)).toEqual(['org-b-todo']);

    // Part 10d: Concurrent K1/K2 isolated rollback when settled sibling op exists (keeps K1 settled todo-1 completed, restores K2 todo-2 cleanly).
    const k1Key = ['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }];
    const k2Key = ['notes', 'todos', 'myWork', { timeZone: browserTimeZone(), priority: 4 }];
    const isoKeys = { myWorkKey: ['notes', 'todos', 'myWork'], listKey: ['notes', 'todos', 'list'] };
    testState.client.clear();
    testState.client.setQueryData<MyWork>(k1Key, {
      todos: [
        makeTodo({ id: 'iso-1', title: 'Iso 1', priority: 1, group: 'today', dueOn: TEST_TODAY }),
        makeTodo({ id: 'iso-2', title: 'Iso 2', priority: 4, group: 'today', dueOn: TEST_TODAY }),
      ],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    const txIso1 = await enqueueTodoTx(testState.client, isoKeys, {
      dirtyTodoIds: ['iso-1'],
      apply: () => applyOptimisticTodoComplete(testState.client, isoKeys, 'iso-1'),
    });
    settleTodoTx(testState.client, txIso1, () => undefined);
    testState.client.setQueryData<MyWork>(k2Key, {
      todos: [makeTodo({ id: 'iso-2', title: 'Iso 2', priority: 4, group: 'today', dueOn: TEST_TODAY })],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    });
    const txIso2 = await enqueueTodoTx(testState.client, isoKeys, {
      dirtyTodoIds: ['iso-2'],
      apply: () => applyOptimisticTodoComplete(testState.client, isoKeys, 'iso-2'),
    });
    expect(rollbackTodoTx(testState.client, txIso2)).toBe(true);
    settleTodoTx(testState.client, txIso2, () => undefined);
    expect(testState.client.getQueryData<MyWork>(k1Key)?.todos.map((t) => t.id)).toEqual(['iso-2']);
    expect(testState.client.getQueryData<MyWork>(k2Key)?.todos.map((t) => t.id)).toEqual(['iso-2']);
  });

  it('locks Calendar controls and callbacks while list filter placeholderData transitions (#9215)', async () => {
    const tUnsched = makeTodo({
      id: 'todo-cal-unsched',
      title: 'Việc chưa xếp giờ A',
      priority: 2,
      group: 'today',
      dueOn: TEST_TODAY,
    });
    const tSched = makeTodo({
      id: 'todo-cal-sched',
      title: 'Việc đã xếp giờ A',
      priority: 1,
      group: 'today',
      dueOn: TEST_TODAY,
      dueTime: '09:00',
      durationMinutes: 30,
      calendarEventId: 'cal-evt-1',
    });
    seedMyWork({ todos: [tUnsched, tSched] });
    const list1Pending = createDeferred<MyWork>();
    testState.queryHandlers.set('notes.todos.myWork', (raw) => {
      const inp = raw as { listId?: string } | undefined;
      if (inp?.listId === 'list-1') return list1Pending.promise;
      return Promise.resolve({
        todos: [tUnsched, tSched],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      });
    });
    testState.queryHandlers.set('calendar.get', () => Promise.resolve({ events: [] }));
    testState.queryHandlers.set('calendar.connections', () => Promise.resolve([]));
    testState.queryHandlers.set('notes.todos.feed.get', () => Promise.resolve(null));
    testState.queryHandlers.set('meetings.agenda.list', () => Promise.resolve({ events: [] }));

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });
    await act(async () => {
      container.querySelector('[data-testid="my-work-tab-calendar"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushLazy();

    expect(container.querySelector('[data-testid="calendar-quick-preset-todo-cal-unsched-30"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="calendar-open-timeblock-todo-cal-unsched"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="calendar-duration-trigger-todo-cal-sched"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="calendar-edit-timeblock-todo-cal-sched"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="calendar-untimeblock-todo-cal-sched"]')?.disabled).toBe(false);

    // Switch to uncached list-1 while calendarQuery itself stays unchanged (not placeholder): list.isPlaceholderData must lock all calendar writes.
    const mobileListSelect = container.querySelector('[data-testid="my-work-mobile-list-select"]')!;
    await act(async () => {
      for (const opt of mobileListSelect.querySelectorAll('option')) opt.selected = opt.value === 'list-1';
      mobileListSelect.value = 'list-1';
      mobileListSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    const quickPresetBtn = container.querySelector('[data-testid="calendar-quick-preset-todo-cal-unsched-30"]');
    const slotOpenBtn = container.querySelector('[data-testid="calendar-open-timeblock-todo-cal-unsched"]');
    const durationBtn = container.querySelector('[data-testid="calendar-duration-trigger-todo-cal-sched"]');
    const editBtn = container.querySelector('[data-testid="calendar-edit-timeblock-todo-cal-sched"]');
    const untimeBtn = container.querySelector('[data-testid="calendar-untimeblock-todo-cal-sched"]');
    expect(quickPresetBtn?.disabled).toBe(true);
    expect(slotOpenBtn?.disabled).toBe(true);
    expect(durationBtn?.disabled).toBe(true);
    expect(editBtn?.disabled).toBe(true);
    expect(untimeBtn?.disabled).toBe(true);

    await act(async () => {
      quickPresetBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      editBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      untimeBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(testState.calls.some((c) => c.route === 'notes.todos.timeblock' || c.route === 'notes.todos.untimeblock')).toBe(false);

    const list1Todo = makeTodo({
      id: 'todo-cal-list1',
      title: 'Việc thuộc danh sách B',
      listId: 'list-1',
      priority: 2,
      group: 'today',
      dueOn: TEST_TODAY,
    });
    await act(async () => {
      list1Pending.resolve({
        todos: [list1Todo],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="calendar-quick-preset-todo-cal-unsched-30"]')).toBeNull();
    expect(container.querySelector('[data-testid="calendar-quick-preset-todo-cal-list1-30"]')?.disabled).toBe(false);
  });

  it('reserves Undo reopen queue slot synchronously so complete -> undo -> complete keeps FIFO server order (#9215)', async () => {
    const todo1 = makeTodo({ id: 'todo-1', title: 'Nộp tờ khai GTGT', priority: 1, group: 'today', dueOn: TEST_TODAY });
    const todo2 = makeTodo({ id: 'todo-2', title: 'Gọi khách hàng', priority: 3, group: 'today', dueOn: TEST_TODAY });
    seedMyWork({ todos: [todo1, todo2] });

    const comp1 = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const comp2 = createDeferred<{ status: 'done'; nextTodoId: null }>();
    const reopen1 = createDeferred<{ status: 'open' }>();
    let completeCount = 0;
    let serverTodo1Done = false;

    testState.mutationHandlers.set('notes.todos.complete', () => {
      completeCount += 1;
      const defer = completeCount === 1 ? comp1 : comp2;
      return defer.promise.then((res) => {
        serverTodo1Done = true;
        return res;
      });
    });
    testState.mutationHandlers.set('notes.todos.reopen', () =>
      reopen1.promise.then((res) => {
        serverTodo1Done = false;
        return res;
      }),
    );
    testState.queryHandlers.set('notes.todos.myWork', () =>
      Promise.resolve({
        todos: serverTodo1Done ? [todo2] : [todo1, todo2],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      }),
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    // 1) Click Complete #1 (stays in flight).
    const chk1 = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    expect(chk1).not.toBeNull();
    await act(async () => {
      chk1!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();
    expect(completeCount).toBe(1);

    const undoToast = currentToasts().find((t) => t.action?.label === 'Hoàn tác');
    expect(undoToast).toBeDefined();

    // 2) Click Undo while Complete #1 is still in flight -> restores row optimistically and reserves reopen queue slot immediately.
    await act(async () => {
      runToastAction(undoToast!.id);
    });
    await flushMicrotasks();
    const chk2 = container.querySelector('[data-todo-id="todo-1"]')?.querySelector('[data-testid="todo-priority-checkbox"]');
    expect(chk2).not.toBeNull();

    // 3) Click Complete #2 on the reopened row while Complete #1 is still pending -> must queue BEHIND Undo reopen!
    await act(async () => {
      chk2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();
    expect(testState.calls.map((c) => c.route)).toEqual(['notes.todos.complete']);

    // 4) Resolve Complete #1 -> Undo reopen fires next, while Complete #2 still waits behind Undo reopen!
    await act(async () => {
      comp1.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();
    expect(testState.calls.map((c) => c.route)).toEqual(['notes.todos.complete', 'notes.todos.reopen']);
    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();

    // 5) Resolve Undo reopen -> Complete #2 fires strictly last!
    await act(async () => {
      reopen1.resolve({ status: 'open' });
    });
    await flushMicrotasks();
    expect(testState.calls.map((c) => c.route)).toEqual([
      'notes.todos.complete',
      'notes.todos.reopen',
      'notes.todos.complete',
    ]);

    // 6) Resolve Complete #2 -> refresh confirms serverTodo1Done === true and todo-1 stays completed.
    await act(async () => {
      comp2.resolve({ status: 'done', nextTodoId: null });
    });
    await flushMicrotasks();
    expect(serverTodo1Done).toBe(true);
    expect(container.querySelector('[data-todo-id="todo-1"]')).toBeNull();
  });

  it('removes linked kind=todo calendar.get events on optimistic untimeblock (zero ghost blocks) and rolls back both on error (#9215)', async () => {
    const tSched = makeTodo({
      id: 'todo-cal-untime',
      title: 'Việc đã xếp giờ đồng bộ',
      priority: 1,
      group: 'today',
      dueOn: TEST_TODAY,
      dueTime: '09:00',
      durationMinutes: 30,
      calendarEventId: 'cal-evt-untime',
    });
    seedMyWork({ todos: [tSched] });

    const startInst = todoDueInstant(TEST_TODAY, '09:00', browserTimeZone())!;
    const calData: MyCalendar = {
      hours: DEFAULT_WORKING_HOURS,
      saved: true,
      events: [
        {
          id: 'cal-evt-untime',
          startsAt: startInst.toISOString(),
          endsAt: new Date(startInst.getTime() + 30 * 60_000).toISOString(),
          timeZone: browserTimeZone(),
          title: null,
          kind: 'todo',
        },
      ],
    };
    testState.queryHandlers.set('calendar.get', () => Promise.resolve(calData));
    testState.queryHandlers.set('calendar.connections', () => Promise.resolve([]));
    testState.queryHandlers.set('notes.todos.feed.get', () => Promise.resolve(null));
    testState.queryHandlers.set('meetings.agenda.list', () => Promise.resolve({ events: [] }));

    const untimeDefer = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.untimeblock', () => untimeDefer.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });
    await act(async () => {
      container.querySelector('[data-testid="my-work-tab-calendar"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    // Before untimeblock: linked event is deduped by mergeMyWorkCalendarItems -> 1 todo block, 0 generic calendar blocks.
    expect(container.querySelectorAll('[data-testid="calendar-item-todo"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="calendar-item-calendar"]')).toHaveLength(0);

    // Trigger untimeblock (pending RPC): BOTH todo block AND its calendar.get event vanish immediately (no ghost block).
    await act(async () => {
      container.querySelector('[data-testid="calendar-untimeblock-todo-cal-untime"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    expect(container.querySelectorAll('[data-testid="calendar-item-todo"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-testid="calendar-item-calendar"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="calendar-unscheduled-todo-cal-untime"]')).not.toBeNull();

    // Reject untimeblock -> rolls back BOTH todo schedule and calendar.get event cleanly.
    await act(async () => {
      untimeDefer.reject(new Error('Untimeblock calendar error'));
    });
    await flushMicrotasks();

    expect(container.querySelectorAll('[data-testid="calendar-item-todo"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="calendar-item-calendar"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="calendar-unscheduled-todo-cal-untime"]')).toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Untimeblock calendar error'))).toBe(true);
  });

  it('keeps day inline TodoQuickAddBar mounted when empty Upcoming day moves 0 -> 1 and restores failed draft (#9215)', async () => {
    // Seed an item on tomorrow so Upcoming renders day buckets while today remains an empty day bucket (0 -> 1 transition).
    seedMyWork({
      todos: [
        makeTodo({
          id: 'todo-tomorrow-anchor',
          title: 'Việc ngày mai neo lịch',
          priority: 2,
          group: 'next7',
          dueOn: TEST_TOMORROW,
        }),
      ],
    });
    const createFail = createDeferred<{ todoId: string; revision: number }>();
    testState.mutationHandlers.set('notes.todos.create', () => createFail.promise);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const body = domHarness.installScopedDom();
    type WindowPrefListener = ((e: Event) => void) | { handleEvent: (e: Event) => void };
    const origAddEventListener = window.addEventListener.bind(window);
    const origRemoveEventListener = window.removeEventListener.bind(window);
    const windowListeners = new Map<string, Set<WindowPrefListener>>();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal(
      'addEventListener',
      (type: string, fn: WindowPrefListener | null, opts?: boolean | AddEventListenerOptions) => {
        if (!fn) return;
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(fn);
        origAddEventListener(type, fn as EventListenerOrEventListenerObject, opts);
      },
    );
    vi.stubGlobal(
      'removeEventListener',
      (type: string, fn: WindowPrefListener | null, opts?: boolean | AddEventListenerOptions) => {
        if (!fn) return;
        windowListeners.get(type)?.delete(fn);
        origRemoveEventListener(type, fn as EventListenerOrEventListenerObject, opts);
      },
    );
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      for (const fn of windowListeners.get(event.type) ?? []) {
        if (typeof fn === 'function') fn(event);
        else fn.handleEvent(event);
      }
      return true;
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      const findOptimisticTodoRow = () =>
        container
          .querySelectorAll('[data-testid="todo-row"]')
          .find((node) => (node.getAttribute('data-todo-id') ?? '').startsWith('optimistic-todo-')) ?? null;

      await act(async () => {
        root.render(wrapApp(<MyWorkPage />));
      });
      await act(async () => {
        container.querySelector('[data-testid="my-work-tab-upcoming"]')!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      await flushMicrotasks();

      // Verify in default Table layout first: opening empty-day add bar, inserting optimistic item (0 -> 1) keeps exact same input node mounted and restores draft on error.
      const tableTrigger = container.querySelector(`[data-testid="day-bucket-quick-add-trigger-${TEST_TODAY}"]`);
      expect(tableTrigger).not.toBeNull();
      await act(async () => {
        tableTrigger!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      const tableDayInput = container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)!;
      expect(tableDayInput).not.toBeNull();
      await act(async () => {
        setFakeInputValue(tableDayInput, 'Việc ngày trống table');
      });
      await act(async () => {
        tableDayInput.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();

      // Optimistic item rendered (count 0 -> 1) AND exact same TodoQuickAddBar DOM node remained mounted!
      expect(container.querySelector(`[data-testid="upcoming-day-${TEST_TODAY}"]`)?.querySelector('h2')?.textContent).toContain('(1)');
      expect(findOptimisticTodoRow()?.textContent).toContain('Việc ngày trống table');
      expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(tableDayInput);
      expect(tableDayInput.value).toBe('');

      await act(async () => {
        createFail.reject(new Error('Empty day table failed'));
      });
      await flushMicrotasks();

      expect(findOptimisticTodoRow()).toBeNull();
      expect(container.querySelector(`[data-testid="upcoming-day-${TEST_TODAY}"]`)?.querySelector('h2')?.textContent).toContain('(0)');
      expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(tableDayInput);
      expect(tableDayInput.value).toBe('Việc ngày trống table');
      expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Empty day table failed'))).toBe(true);

      // Switch to List layout and repeat on empty Upcoming day -> also stays mounted across 0 -> 1 and restores draft on error.
      clearAllToasts();
      const createListFail = createDeferred<{ todoId: string; revision: number }>();
      testState.mutationHandlers.set('notes.todos.create', () => createListFail.promise);
      const displayTrigger = container.querySelector('[data-testid="my-work-display-trigger"]')!;
      expect(displayTrigger).not.toBeNull();
      await act(async () => {
        displayTrigger.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        container.querySelector('[data-testid="my-work-display-layout-list"]')!.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="my-work-table"]')).toBeNull();

      const listDayInput = container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)!;
      expect(listDayInput).not.toBeNull();
      await act(async () => {
        setFakeInputValue(listDayInput, 'Việc ngày trống list');
      });
      await act(async () => {
        listDayInput.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();

      expect(container.querySelector(`[data-testid="upcoming-day-${TEST_TODAY}"]`)?.querySelector('h2')?.textContent).toContain('(1)');
      expect(findOptimisticTodoRow()?.textContent).toContain('Việc ngày trống list');
      expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(listDayInput);
      expect(listDayInput.value).toBe('');

      await act(async () => {
        createListFail.reject(new Error('Empty day list failed'));
      });
      await flushMicrotasks();

      expect(findOptimisticTodoRow()).toBeNull();
      expect(container.querySelector(`[data-testid="upcoming-day-${TEST_TODAY}"]`)?.querySelector('h2')?.textContent).toContain('(0)');
      expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(listDayInput);
      expect(listDayInput.value).toBe('Việc ngày trống list');
      expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Empty day list failed'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps day inline TodoQuickAddBar open when A finishes while B is still pending and restores B on failure (#9215)', async () => {
    seedMyWork({
      todos: [
        makeTodo({
          id: 'todo-today-anchor',
          title: 'Việc hôm nay có sẵn',
          priority: 2,
          group: 'today',
          dueOn: TEST_TODAY,
        }),
      ],
    });
    const deferA = createDeferred<{ todoId: string; revision: number }>();
    const deferB = createDeferred<{ todoId: string; revision: number }>();
    let callCount = 0;
    testState.mutationHandlers.set('notes.todos.create', () => {
      callCount += 1;
      return callCount === 1 ? deferA.promise : deferB.promise;
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });
    await act(async () => {
      container.querySelector('[data-testid="my-work-tab-upcoming"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    await act(async () => {
      container.querySelector(`[data-testid="day-bucket-quick-add-trigger-${TEST_TODAY}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const dayInput = container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)!;
    expect(dayInput).not.toBeNull();
    const dayForm = dayInput.closest('form')!;

    // Submit A (remains pending).
    await act(async () => {
      setFakeInputValue(dayInput, 'Việc theo ngày A');
    });
    await act(async () => {
      dayForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(dayInput.value).toBe('');

    // Submit B while A is still pending (both pending).
    await act(async () => {
      setFakeInputValue(dayInput, 'Việc theo ngày B');
    });
    await act(async () => {
      dayForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(dayInput.value).toBe('');

    // Resolve A first while B is still pending -> inline quick-add stays mounted!
    await act(async () => {
      deferA.resolve({ todoId: 'todo-day-a', revision: 1 });
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(dayInput);

    // Reject B -> form is still mounted and restores B's exact draft + shows error toast!
    await act(async () => {
      deferB.reject(new Error('Create B failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="day-${TEST_TODAY}-todo-quick-add-input"]`)).toBe(dayInput);
    expect(dayInput.value).toBe('Việc theo ngày B');
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Create B failed'))).toBe(true);
  });

  it('keeps TodoDetailModal strictly server-confirmed and blocks Save while optimistic quickUpdate fails (#9215)', async () => {
    seedMyWork();
    const detailTodo: Todo = {
      ...makeTodo({
        id: 'todo-1',
        title: 'Nộp tờ khai GTGT',
        priority: 1,
        group: 'today',
        dueOn: TEST_TODAY,
        revision: 1,
      }),
      details: 'Chi tiết đã xác nhận',
      checklist: [],
      links: [],
    };
    testState.client.setQueryData(['notes', 'todos', 'get', { todoId: 'todo-1' }], detailTodo);
    testState.queryHandlers.set('chart.get', () => Promise.resolve({ positions: [] }));

    const quickUpdateDefer = createDeferred<{ todoId: string; revision: number }>();
    let savedPayloads: unknown[] = [];
    testState.mutationHandlers.set('notes.todos.update', (input) => {
      savedPayloads.push(input);
      return quickUpdateDefer.promise;
    });

    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as { querySelector: (selector: string) => FakeDomNode | null }).querySelector = (
      selector: string,
    ) => {
      const hit = body.querySelector(selector);
      if (hit && typeof (hit as unknown as { scrollIntoView?: unknown }).scrollIntoView !== 'function') {
        Object.assign(hit, { scrollIntoView: () => undefined });
      }
      return hit;
    };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    // 1) Trigger optimistic quickUpdate P1 -> P2 while RPC stays pending.
    await act(async () => {
      container.querySelector('[data-testid="todo-inline-priority-trigger-todo-1"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="todo-inline-priority-option-2"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();

    // List UI shows P2 at 0ms, while todos.get stays strictly server-confirmed at P1.
    expect(
      container
        .querySelector('[data-todo-id="todo-1"]')
        ?.querySelector('[data-testid="todo-priority-checkbox"]')
        ?.getAttribute('data-priority'),
    ).toBe('2');
    expect(testState.client.getQueryData<Todo>(['notes', 'todos', 'get', { todoId: 'todo-1' }])?.priority).toBe(1);

    // 2) Open TodoDetailModal while quickUpdate is in-flight -> sees confirmed P1 and disables Save until settled.
    await act(async () => {
      container.querySelector('[data-todo-id="todo-1"]')!.querySelector('[data-testid="todo-title"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushLazy();

    const editor = container.querySelector('[data-testid="todo-editor"]');
    expect(editor).not.toBeNull();
    expect(editor!.querySelector('[data-testid="todo-editor-priority"]')?.value).toBe('1');
    const saveBtn = editor!.querySelector('[data-testid="todo-editor-save"]')!;
    expect(saveBtn.disabled).toBe(true);

    // Submitting form while quickUpdate is in-flight must not issue a second todos.update.
    await act(async () => {
      editor!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(savedPayloads).toHaveLength(1);

    // 3) Reject quickUpdate -> list rolls back to P1 and Save re-enables with confirmed P1.
    await act(async () => {
      quickUpdateDefer.reject(new Error('Priority change failed'));
    });
    await flushMicrotasks();

    expect(saveBtn.disabled).toBe(false);
    expect(editor!.querySelector('[data-testid="todo-editor-priority"]')?.value).toBe('1');
    expect(
      container
        .querySelector('[data-todo-id="todo-1"]')
        ?.querySelector('[data-testid="todo-priority-checkbox"]')
        ?.getAttribute('data-priority'),
    ).toBe('1');

    // 4) Edit only title and save -> submits confirmed priority=1 (never failed priority=2).
    savedPayloads = [];
    testState.mutationHandlers.set('notes.todos.update', (input) => {
      savedPayloads.push(input);
      return Promise.resolve({ todoId: 'todo-1', revision: 2 });
    });
    const titleInput = editor!.querySelector('input')!;
    await act(async () => {
      setFakeInputValue(titleInput, 'Tiêu đề đã sửa an toàn');
    });
    await act(async () => {
      editor!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(savedPayloads).toHaveLength(1);
    expect(savedPayloads[0]).toMatchObject({
      todoId: 'todo-1',
      revision: 1,
      title: 'Tiêu đề đã sửa an toàn',
      priority: 1,
    });
  });

  it('queues clicking optimistic Quick Add todo-title and opens TodoDetailModal once create reconciles (#9215)', async () => {
    seedMyWork();
    testState.queryHandlers.set('chart.get', () => Promise.resolve({ positions: [] }));
    const realDetail: Todo = {
      ...makeTodo({
        id: 'todo-reconciled-open',
        title: 'Mở ngay lúc đang lưu',
        priority: 4,
        group: 'today',
        dueOn: TEST_TODAY,
        revision: 1,
      }),
      details: '',
      checklist: [],
      links: [],
    };
    const requestedGetIds: string[] = [];
    testState.queryHandlers.set('notes.todos.get', (input) => {
      const id = (input as { todoId?: string } | undefined)?.todoId ?? '';
      requestedGetIds.push(id);
      if (id === 'todo-reconciled-open') return Promise.resolve(realDetail);
      return Promise.reject(new Error(`Unexpected todos.get for ${id}`));
    });

    const createDefer = createDeferred<{ todoId: string; revision: number }>();
    const failDefer = createDeferred<{ todoId: string; revision: number }>();
    let createCallCount = 0;
    testState.mutationHandlers.set('notes.todos.create', () => {
      createCallCount += 1;
      return createCallCount === 1 ? createDefer.promise : failDefer.promise;
    });

    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as { querySelector: (selector: string) => FakeDomNode | null }).querySelector = (
      selector: string,
    ) => {
      const hit = body.querySelector(selector);
      if (hit && typeof (hit as unknown as { scrollIntoView?: unknown }).scrollIntoView !== 'function') {
        Object.assign(hit, { scrollIntoView: () => undefined });
      }
      return hit;
    };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });

    const addInput = container.querySelector('[data-testid="todo-quick-add-input"]')!;
    const addForm = addInput.closest('form')!;
    await act(async () => {
      setFakeInputValue(addInput, 'Mở ngay lúc đang lưu');
    });
    await act(async () => {
      addForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const optRow = container
      .querySelectorAll('[data-testid="todo-row"]')
      .find((node) => (node.getAttribute('data-todo-id') ?? '').startsWith('optimistic-todo-'));
    expect(optRow).toBeDefined();

    // Click title while create RPC is still pending: does NOT fetch todos.get for the temp ID.
    await act(async () => {
      optRow!.querySelector('[data-testid="todo-title"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    expect(requestedGetIds).toEqual([]);
    expect(container.querySelector('[data-testid="todo-editor"]')).toBeNull();

    // Once create settles and reconciles the ID, TodoDetailModal opens automatically for the real todo.
    await act(async () => {
      createDefer.resolve({ todoId: 'todo-reconciled-open', revision: 1 });
    });
    await flushLazy();
    await flushMicrotasks();
    expect(requestedGetIds).toEqual(['todo-reconciled-open']);
    const openedEditor = container.querySelector('[data-testid="todo-editor"]');
    expect(openedEditor).not.toBeNull();

    // Close modal, then click a second optimistic row whose create rejects -> modal stays closed.
    const cancelBtn = openedEditor!
      .querySelectorAll('button')
      .find((node) => node.textContent === catalog('vi').myWork.cancel);
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="todo-editor"]')).toBeNull();

    await act(async () => {
      setFakeInputValue(addInput, 'Việc lỗi khi click sớm');
    });
    await act(async () => {
      addForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const failRow = container
      .querySelectorAll('[data-testid="todo-row"]')
      .find((node) => (node.getAttribute('data-todo-id') ?? '').startsWith('optimistic-todo-'));
    expect(failRow).toBeDefined();
    await act(async () => {
      failRow!.querySelector('[data-testid="todo-title"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      failDefer.reject(new Error('Early click create failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="todo-editor"]')).toBeNull();
    expect(requestedGetIds).toEqual(['todo-reconciled-open']);
  });

  it('keeps todoStanding and applyOptimisticTodoQuickUpdate consistent after 17:00 UTC across UTC and Asia/Ho_Chi_Minh (#9449)', () => {
    const post17UtcNow = new Date('2026-12-16T18:30:00.000Z');
    const utcToday = zonedDate('UTC', post17UtcNow.getTime());
    const vnToday = zonedDate(DEFAULT_TIME_ZONE, post17UtcNow.getTime());
    expect(utcToday).toBe('2026-12-16');
    expect(vnToday).toBe('2026-12-17');

    // A dueOn in UTC on 2026-12-16 is still 'today' in UTC, whereas the same date string in Asia/Ho_Chi_Minh is already 'overdue'.
    expect(todoStanding({ dueOn: utcToday, dueAt: null, timeZone: 'UTC' }, post17UtcNow)).toEqual({
      group: 'today',
      overdue: false,
    });
    expect(todoStanding({ dueOn: utcToday, dueAt: null, timeZone: DEFAULT_TIME_ZONE }, post17UtcNow)).toEqual({
      group: 'overdue',
      overdue: true,
    });
    expect(todoStanding({ dueOn: vnToday, dueAt: null, timeZone: DEFAULT_TIME_ZONE }, post17UtcNow)).toEqual({
      group: 'today',
      overdue: false,
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      const tzKeys = {
        myWorkKey: ['notes', 'todos', 'myWork'],
        listKey: ['notes', 'todos', 'list'],
      };
      const utcMyWorkKey = ['notes', 'todos', 'myWork', { timeZone: 'UTC' }];
      qc.setQueryData<MyWork>(utcMyWorkKey, {
        todos: [
          makeTodo({
            id: 'todo-utc-today',
            title: 'Việc UTC hôm nay',
            priority: 1,
            group: 'today',
            dueOn: utcToday,
            timeZone: 'UTC',
          }),
          makeTodo({
            id: 'todo-vn-today',
            title: 'Việc VN hôm nay',
            priority: 1,
            group: 'today',
            dueOn: vnToday,
            timeZone: DEFAULT_TIME_ZONE,
          }),
        ],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      });

      applyOptimisticTodoQuickUpdate(
        qc,
        tzKeys,
        { todoId: 'todo-utc-today', priority: 2, viewerTz: 'UTC' },
        post17UtcNow,
      );
      const afterUtcPrio = qc.getQueryData<MyWork>(utcMyWorkKey)?.todos.find((t) => t.id === 'todo-utc-today');
      expect(afterUtcPrio).toMatchObject({
        priority: 2,
        group: 'today',
        overdue: false,
        timeZone: 'UTC',
      });

      // Priority-only quickUpdate preserves the todo's own timeZone (matching server todoStanding).
      applyOptimisticTodoQuickUpdate(
        qc,
        tzKeys,
        { todoId: 'todo-vn-today', priority: 2, viewerTz: 'UTC' },
        post17UtcNow,
      );
      const afterVnPrio = qc.getQueryData<MyWork>(utcMyWorkKey)?.todos.find((t) => t.id === 'todo-vn-today');
      expect(afterVnPrio).toMatchObject({
        priority: 2,
        group: 'today',
        overdue: false,
        timeZone: DEFAULT_TIME_ZONE,
      });

      // Re-dating to viewer's local today switches timeZone to viewerTz and keeps group 'today'.
      applyOptimisticTodoQuickUpdate(
        qc,
        tzKeys,
        { todoId: 'todo-vn-today', dueOn: utcToday, viewerTz: 'UTC' },
        post17UtcNow,
      );
      const afterRedate = qc.getQueryData<MyWork>(utcMyWorkKey)?.todos.find((t) => t.id === 'todo-vn-today');
      expect(afterRedate).toMatchObject({
        dueOn: utcToday,
        group: 'today',
        overdue: false,
        timeZone: 'UTC',
      });
    } finally {
      qc.clear();
    }
  });

  it('serializes rapid Quick Add creates and preserves J -> X completion across optimistic reconciliation and rollback (#11373)', async () => {
    seedMyWork({ todos: [] });
    const createDefers = [
      createDeferred<{ todoId: string; revision: number }>(),
      createDeferred<{ todoId: string; revision: number }>(),
      createDeferred<{ todoId: string; revision: number }>(),
      createDeferred<{ todoId: string; revision: number }>(),
      createDeferred<{ todoId: string; revision: number }>(),
    ];
    const startedCreateTitles: string[] = [];
    const completedIds: string[] = [];
    testState.mutationHandlers.set('notes.todos.create', (raw) => {
      const idx = startedCreateTitles.length;
      startedCreateTitles.push((raw as { title: string }).title);
      return createDefers[idx]!.promise;
    });
    testState.mutationHandlers.set('notes.todos.complete', (raw) => {
      completedIds.push((raw as { todoId: string }).todoId);
      return Promise.resolve({ status: 'done', nextTodoId: null });
    });

    const body = domHarness.installScopedDom();
    type WindowKeyListener = ((e: Event) => void) | { handleEvent: (e: Event) => void };
    const origAddEventListener = window.addEventListener.bind(window);
    const origRemoveEventListener = window.removeEventListener.bind(window);
    const windowListeners = new Map<string, Set<WindowKeyListener>>();
    vi.stubGlobal(
      'addEventListener',
      (type: string, fn: WindowKeyListener | null, opts?: boolean | AddEventListenerOptions) => {
        if (!fn) return;
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(fn);
        origAddEventListener(type, fn as EventListenerOrEventListenerObject, opts);
      },
    );
    vi.stubGlobal(
      'removeEventListener',
      (type: string, fn: WindowKeyListener | null, opts?: boolean | AddEventListenerOptions) => {
        if (!fn) return;
        windowListeners.get(type)?.delete(fn);
        origRemoveEventListener(type, fn as EventListenerOrEventListenerObject, opts);
      },
    );
    vi.stubGlobal('dispatchEvent', (event: Event) => {
      for (const fn of windowListeners.get(event.type) ?? []) {
        if (typeof fn === 'function') fn(event);
        else fn.handleEvent(event);
      }
      return true;
    });
    (globalThis.document as unknown as { querySelector: (selector: string) => FakeDomNode | null }).querySelector = (
      selector: string,
    ) => {
      const hit = body.querySelector(selector);
      if (hit && typeof (hit as unknown as { scrollIntoView?: unknown }).scrollIntoView !== 'function') {
        Object.assign(hit, { scrollIntoView: () => undefined });
      }
      return hit;
    };

    const dispatchKey = (key: string) => {
      const event = {
        type: 'keydown',
        key,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        target: body,
        preventDefault: () => undefined,
      } as unknown as Event;
      window.dispatchEvent(event);
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(wrapApp(<MyWorkPage />));
      });

      const input = container.querySelector('[data-testid="todo-quick-add-input"]')!;
      const form = input.closest('form')!;
      const rowTitles = () =>
        container.querySelectorAll('[data-testid="todo-title"]').map((node) => node.textContent.trim());

      // Case 1: 3 rapid Quick Adds serialize FIFO on the wire; pressing J then X while #3 is still optimistic queues
      // completion and fires notes.todos.complete as soon as #3 reconciles.
      for (const title of ['Nộp tờ khai thuế', 'Kiểm tra hóa đơn nhà cung cấp', 'Gọi khách xin sao kê']) {
        await act(async () => {
          setFakeInputValue(input, title);
        });
        await act(async () => {
          form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        });
        await flushMicrotasks();
      }

      expect(rowTitles()).toEqual(['Gọi khách xin sao kê', 'Kiểm tra hóa đơn nhà cung cấp', 'Nộp tờ khai thuế']);
      expect(startedCreateTitles).toEqual(['Nộp tờ khai thuế']);

      await act(async () => {
        dispatchKey('j');
      });
      const firstRowBeforeReconcile = container.querySelectorAll('[data-testid="todo-row"]')[0]!;
      expect(firstRowBeforeReconcile.getAttribute('aria-current')).toBe('true');
      expect(firstRowBeforeReconcile.getAttribute('data-todo-id')?.startsWith('optimistic-todo-')).toBe(true);

      await act(async () => {
        dispatchKey('x');
      });
      await flushMicrotasks();
      expect(completedIds).toEqual([]);

      // Resolve creates #1 -> #2 -> #3 in strict FIFO order.
      await act(async () => {
        createDefers[0]!.resolve({ todoId: 'real-todo-1', revision: 1 });
      });
      await flushMicrotasks();
      expect(startedCreateTitles).toEqual(['Nộp tờ khai thuế', 'Kiểm tra hóa đơn nhà cung cấp']);
      expect(completedIds).toEqual([]);

      await act(async () => {
        createDefers[1]!.resolve({ todoId: 'real-todo-2', revision: 1 });
      });
      await flushMicrotasks();
      expect(startedCreateTitles).toEqual([
        'Nộp tờ khai thuế',
        'Kiểm tra hóa đơn nhà cung cấp',
        'Gọi khách xin sao kê',
      ]);
      expect(completedIds).toEqual([]);

      await act(async () => {
        createDefers[2]!.resolve({ todoId: 'real-todo-3', revision: 1 });
      });
      await flushMicrotasks();

      expect(completedIds).toEqual(['real-todo-3']);
      expect(rowTitles()).toEqual(['Kiểm tra hóa đơn nhà cung cấp', 'Nộp tờ khai thuế']);
      expect(currentToasts().some((item) => item.action?.label === 'Hoàn tác')).toBe(true);

      // Case 2: J selects an optimistic row, create reconciles BEFORE X -> aria-current stays on that row and X completes it immediately.
      clearAllToasts();
      await act(async () => {
        setFakeInputValue(input, 'Việc reconcile giữa J và X');
      });
      await act(async () => {
        form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();

      await act(async () => {
        dispatchKey('j');
      });
      expect(container.querySelectorAll('[data-testid="todo-row"]')[0]?.getAttribute('aria-current')).toBe('true');

      await act(async () => {
        createDefers[3]!.resolve({ todoId: 'real-todo-4', revision: 1 });
      });
      await flushMicrotasks();

      const reconciledRow = container.querySelector('[data-todo-id="real-todo-4"]');
      expect(reconciledRow).not.toBeNull();
      expect(reconciledRow?.getAttribute('aria-current')).toBe('true');

      await act(async () => {
        dispatchKey('x');
      });
      await flushMicrotasks();

      expect(completedIds).toEqual(['real-todo-3', 'real-todo-4']);
      expect(container.querySelector('[data-todo-id="real-todo-4"]')).toBeNull();

      // Case 3: Pressing J -> X on an optimistic row whose create fails clears the queued completion without firing complete or Undo toast.
      clearAllToasts();
      await act(async () => {
        setFakeInputValue(input, 'Việc tạo lỗi sau X');
      });
      await act(async () => {
        form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();

      await act(async () => {
        dispatchKey('j');
      });
      await act(async () => {
        dispatchKey('x');
      });
      await act(async () => {
        createDefers[4]!.reject(new Error('Create failed after X'));
      });
      await flushMicrotasks();

      expect(completedIds).toEqual(['real-todo-3', 'real-todo-4']);
      expect(currentToasts().some((item) => item.action?.label === 'Hoàn tác')).toBe(false);
      expect(currentToasts().some((item) => item.tone === 'error' && item.message.includes('Create failed after X'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function makeCommsChannel(overrides: Partial<ProjectCommsChannelItem> = {}): ProjectCommsChannelItem {
  return {
    id: CHANNEL_ID,
    projectId: PROJECT_ID,
    name: 'Thảo luận chung',
    slug: 'chung',
    description: '',
    isDefault: true,
    archivedAt: null,
    createdBy: USER_1_ID,
    threadCount: 2,
    unreadCount: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCommsThread(overrides: Partial<ProjectCommsThreadItem> & { id: string; title: string }): ProjectCommsThreadItem {
  return {
    projectId: PROJECT_ID,
    channelId: CHANNEL_ID,
    channelSlug: 'chung',
    channelName: 'Thảo luận chung',
    status: 'open',
    pinned: false,
    linkedTaskId: null,
    createdBy: USER_1_ID,
    lastMessageAt: '2026-12-15T08:00:00.000Z',
    messageCount: 1,
    unreadCount: 0,
    muted: false,
    archivedAt: null,
    createdAt: '2026-12-15T07:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeCommsMessage(overrides: Partial<ProjectCommsMessageItem> & { id: string; threadId: string; body: string }): ProjectCommsMessageItem {
  return {
    projectId: PROJECT_ID,
    authorUserId: USER_1_ID,
    mentions: [],
    linkedTaskId: null,
    reactions: {},
    editedAt: null,
    deletedAt: null,
    scheduledFor: null,
    publishedAt: '2026-12-15T08:00:00.000Z',
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    ...overrides,
  };
}

const MEMBER_1: ProjectMemberView = {
  userId: USER_1_ID,
  role: 'owner',
  onProject: true,
  displayName: 'Minh Nguyễn',
  email: 'minh@example.com',
};

function seedCommsWorkspace(): { thread1: ProjectCommsThreadItem; thread2: ProjectCommsThreadItem; msg1: ProjectCommsMessageItem } {
  const channel = makeCommsChannel();
  const thread1 = makeCommsThread({ id: THREAD_1_ID, title: 'Chốt tiến độ sprint', unreadCount: 0, messageCount: 1 });
  const thread2 = makeCommsThread({ id: THREAD_2_ID, title: 'Kiểm thử phát hành', unreadCount: 2, messageCount: 1 });
  const msg1 = makeCommsMessage({
    id: MSG_1_ID,
    threadId: THREAD_1_ID,
    body: 'Tin nhắn gốc trong luồng 1',
    reactions: { '👍': [USER_2_ID] },
  });
  const msg2 = makeCommsMessage({
    id: MSG_2_ID,
    threadId: THREAD_2_ID,
    body: 'Nội dung luồng 2 chưa đọc',
  });

  testState.client.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    channels: [channel],
    unreadTotal: 2,
  });
  testState.client.setQueryData(['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }], {
    projectId: PROJECT_ID,
    threads: [thread1, thread2],
  });
  testState.client.setQueryData(['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }], {
    items: [],
  });
  testState.client.setQueryData(['projects', 'comms', 'bookmarks', 'list', { projectId: PROJECT_ID, limit: 100 }], {
    items: [],
  });
  testState.client.setQueryData(
    ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_1_ID, limit: 200 }],
    {
      thread: thread1,
      messages: [msg1],
      readCursor: { lastReadAt: '2026-12-15T08:00:00.000Z', muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    } satisfies ProjectCommsThreadGetResult,
  );
  testState.client.setQueryData(
    ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_2_ID, limit: 200 }],
    {
      thread: thread2,
      messages: [msg2],
      readCursor: { lastReadAt: '2026-12-15T07:00:00.000Z', muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    } satisfies ProjectCommsThreadGetResult,
  );

  return { thread1, thread2, msg1 };
}

describe('Wave 22 Slice 2 (#9215): Project Comms 0ms optimistic UI, rollback & keepPreviousData', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    clearAllToasts();
    testState.calls = [];
    testState.mutationHandlers.clear();
    testState.queryHandlers.clear();
    testState.client.clear();
  });

  afterEach(async () => {
    setCurrentOrg(null);
    await domHarness.teardownScopedDom();
    clearAllToasts();
  });

  it('sends reply at 0ms clearing composer and showing syncing state; restores composer + rolls back on failure', async () => {
    const { thread1 } = seedCommsWorkspace();
    const createOk = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.mutationHandlers.set('projects.comms.messages.create', () => createOk.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    expect(container.querySelector(`[data-testid="comms-thread-item-${THREAD_1_ID}"]`)?.parentNode).toBeTruthy();
    const threadRowLi = container.querySelector(`[data-testid="comms-thread-item-${THREAD_1_ID}"]`)?.parentNode as FakeDomNode;
    expect(threadRowLi?.className).toContain('ludy-cv-row');
    expect(container.querySelector(`[data-testid="comms-message-${MSG_1_ID}"]`)?.className).toContain('ludy-cv-message');

    const composer = container.querySelector('[data-testid="comms-reply-input"]')!;
    const form = composer.closest('form')!;
    await act(async () => {
      setFakeInputValue(composer, 'Cập nhật ngay tức thì');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Composer cleared & optimistic syncing message visible before create resolves.
    expect(composer.value).toBe('');
    expect(container.querySelector('[data-testid="comms-message-syncing"]')?.textContent).toContain('Đang gửi...');
    expect(container.querySelector('[data-optimistic="true"]')?.textContent).toContain('Cập nhật ngay tức thì');

    const serverMsg = makeCommsMessage({
      id: '00000000-0000-4000-8000-000000000099',
      threadId: THREAD_1_ID,
      body: 'Cập nhật ngay tức thì',
    });
    await act(async () => {
      createOk.resolve({
        message: serverMsg,
        thread: { ...thread1, messageCount: 2, lastMessageAt: serverMsg.createdAt },
      });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="comms-message-syncing"]')).toBeNull();
    expect(container.querySelector(`[data-testid="comms-message-${serverMsg.id}"]`)).not.toBeNull();

    // Failure case: restores composer text, rolls back optimistic row, raises error toast.
    clearAllToasts();
    const createFail = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.mutationHandlers.set('projects.comms.messages.create', () => createFail.promise);

    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn sẽ lỗi');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(composer.value).toBe('');
    expect(container.querySelector('[data-optimistic="true"]')).not.toBeNull();

    await act(async () => {
      createFail.reject(new Error('Comms send failed'));
    });
    await flushMicrotasks();

    expect(composer.value).toBe('Tin nhắn sẽ lỗi');
    expect(container.querySelector('[data-optimistic="true"]')).toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Comms send failed'))).toBe(true);
  });

  it('toggles reaction with 0ms pop feedback, updates edit in place at 0ms, and clears unread dot on markRead / inboxMarkRead with rollback', async () => {
    seedCommsWorkspace();
    const reactDeferred = createDeferred<{ message: ProjectCommsMessageItem }>();
    const editDeferred = createDeferred<{ message: ProjectCommsMessageItem }>();
    const markReadDeferred = createDeferred<{ threadId: string; lastReadAt: string; muted: boolean }>();
    testState.mutationHandlers.set('projects.comms.messages.react', () => reactDeferred.promise);
    testState.mutationHandlers.set('projects.comms.messages.update', () => editDeferred.promise);
    testState.mutationHandlers.set('projects.comms.threads.markRead', () => markReadDeferred.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    // React at 0ms -> count moves 1 -> 2 and data-popping="true" is active before RPC settles.
    const pill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)!;
    expect(pill.textContent).toContain('1');
    await act(async () => {
      pill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const updatedPill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)!;
    expect(updatedPill.textContent).toContain('2');
    expect(updatedPill.getAttribute('data-popping')).toBe('true');
    expect(updatedPill.className).toContain('ludy-reaction-pop');

    await act(async () => {
      reactDeferred.reject(new Error('React failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)?.textContent).toContain('1');
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('React failed'))).toBe(true);

    // Edit message in place at 0ms -> rolls back body + restores editor on error.
    clearAllToasts();
    const editBtn = container.querySelector(`[data-testid="comms-message-edit-${MSG_1_ID}"]`)!;
    await act(async () => {
      editBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const editInput = container.querySelector(`[data-testid="comms-message-edit-input-${MSG_1_ID}"]`)!;
    const editForm = editInput.closest('form')!;
    await act(async () => {
      setFakeInputValue(editInput, 'Nội dung đã sửa 0ms');
    });
    await act(async () => {
      editForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector(`[data-testid="comms-message-${MSG_1_ID}"]`)?.textContent).toContain('Nội dung đã sửa 0ms');
    await act(async () => {
      editDeferred.reject(new Error('Edit failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="comms-message-edit-input-${MSG_1_ID}"]`)?.value).toBe('Nội dung đã sửa 0ms');
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Edit failed'))).toBe(true);

    // Switch to unread Thread 2 -> markRead clears unread dot at 0ms before markRead resolves, rolls back on error.
    clearAllToasts();
    expect(container.querySelector(`[data-testid="comms-thread-unread-dot-${THREAD_2_ID}"]`)).not.toBeNull();
    const thread2Btn = container.querySelector(`[data-testid="comms-thread-item-${THREAD_2_ID}"]`)!;
    await act(async () => {
      thread2Btn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(testState.calls.some((c) => c.route === 'projects.comms.threads.markRead')).toBe(true);
    expect(container.querySelector(`[data-testid="comms-thread-unread-dot-${THREAD_2_ID}"]`)).toBeNull();

    await act(async () => {
      markReadDeferred.reject(new Error('Mark read failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="comms-thread-unread-dot-${THREAD_2_ID}"]`)).not.toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Mark read failed'))).toBe(true);
  });

  it('clears Comms Inbox unread dot at 0ms on inboxMarkRead and rolls back on failure, and keeps previous thread with zero skeleton on thread switch', async () => {
    seedCommsWorkspace();
    const inboxItem: ProjectCommsInboxItem = {
      threadId: THREAD_2_ID,
      projectId: PROJECT_ID,
      projectName: 'Dự án A',
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      title: 'Kiểm thử phát hành',
      status: 'open',
      pinned: false,
      lastMessageAt: '2026-12-15T08:00:00.000Z',
      messageCount: 1,
      unreadCount: 2,
      mentioned: false,
      muted: false,
    };
    testState.client.setQueryData(['projects', 'comms', 'inbox', 'list', { filter: 'unread', limit: 50 }], {
      items: [inboxItem],
      unreadTotal: 2,
    });
    const inboxMarkReadDeferred = createDeferred<{ threadId: string; lastReadAt: string; muted: boolean }>();
    testState.mutationHandlers.set('projects.comms.threads.markRead', () => inboxMarkReadDeferred.promise);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<ProjectCommsInboxPanel orgSlug="demo-org" />));
    });

    expect(container.querySelector(`[data-testid="comms-inbox-unread-${THREAD_2_ID}"]`)).not.toBeNull();
    const markBtn = container.querySelector(`[data-testid="comms-inbox-mark-read-${THREAD_2_ID}"]`)!;
    await act(async () => {
      markBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Cleared at 0ms before RPC finishes.
    expect(container.querySelector(`[data-testid="comms-inbox-unread-${THREAD_2_ID}"]`)).toBeNull();

    // On failure -> rolled back back into unread list + error toast.
    await act(async () => {
      inboxMarkReadDeferred.reject(new Error('Inbox markRead failed'));
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="comms-inbox-unread-${THREAD_2_ID}"]`)).not.toBeNull();
    expect(currentToasts().some((t) => t.tone === 'error' && t.message.includes('Inbox markRead failed'))).toBe(true);

    // keepPreviousData check on workspace thread switch when Thread 2 fetch is unresolved.
    clearAllToasts();
    await domHarness.teardownScopedDom();
    testState.client.clear();
    seedCommsWorkspace();
    testState.client.removeQueries({
      queryKey: ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_2_ID, limit: 200 }],
    });
    const pendingThread2 = createDeferred<ProjectCommsThreadGetResult>();
    testState.queryHandlers.set('projects.comms.threads.get', () => pendingThread2.promise);

    const body2 = domHarness.installScopedDom();
    const container2 = new FakeDomNode(1, 'div');
    body2.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    domHarness.setMountedRoot(root2);

    await act(async () => {
      root2.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    testState.calls = [];
    const t2Item = container2.querySelector(`[data-testid="comms-thread-item-${THREAD_2_ID}"]`)!;
    await act(async () => {
      t2Item.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container2.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container2.querySelector('[data-testid="comms-messages-list"]')?.className).toContain('opacity-70');
    expect(container2.textContent).toContain('Tin nhắn gốc trong luồng 1');

    // Placeholder Thread 1 actions MUST stay disabled/locked while Thread 2 is loading!
    const toggleStatusBtn = container2.querySelector('[data-testid="comms-thread-toggle-status"]');
    const vyTriggerBtn = container2.querySelector('[data-testid="comms-vy-menu-trigger"]');
    const moreTriggerBtn = container2.querySelector('[data-testid="comms-thread-more-trigger"]');
    const placeholderReactionBtn = container2.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`);
    expect(toggleStatusBtn?.disabled).toBe(true);
    expect(vyTriggerBtn?.disabled).toBe(true);
    expect(moreTriggerBtn?.disabled).toBe(true);
    expect(placeholderReactionBtn?.disabled).toBe(true);
    expect(container2.querySelector(`[data-testid="comms-message-actions-${MSG_1_ID}"]`)).toBeNull();

    await act(async () => {
      toggleStatusBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      placeholderReactionBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(testState.calls.some((c) => c.route === 'projects.comms.threads.update')).toBe(false);
    expect(testState.calls.some((c) => c.route === 'projects.comms.messages.react')).toBe(false);

    await act(async () => {
      pendingThread2.resolve({
        thread: makeCommsThread({ id: THREAD_2_ID, title: 'Kiểm thử phát hành' }),
        messages: [makeCommsMessage({ id: MSG_2_ID, threadId: THREAD_2_ID, body: 'Nội dung luồng 2 mới' })],
        readCursor: { lastReadAt: '2026-12-15T08:00:00.000Z', muted: false },
        windowedAroundMessageId: null,
        targetMessageMissing: false,
      });
    });
    await flushMicrotasks();
    expect(container2.textContent).toContain('Nội dung luồng 2 mới');
    expect(container2.querySelector('[data-testid="comms-thread-toggle-status"]')?.disabled).toBeFalsy();
    expect(container2.querySelector('[data-testid="comms-vy-menu-trigger"]')?.disabled).toBeFalsy();
    expect(container2.querySelector('[data-testid="comms-thread-more-trigger"]')?.disabled).toBeFalsy();
    expect(container2.querySelector(`[data-testid="comms-message-actions-${MSG_2_ID}"]`)).not.toBeNull();
  });

  it('skips auto-selecting stale placeholder threads across channel switches and blocks cross-org Comms rollbacks', async () => {
    seedCommsWorkspace();
    const channel2 = makeCommsChannel({
      id: '00000000-0000-4000-8000-000000000012',
      name: 'Kỹ thuật',
      slug: 'ky-thuat',
      isDefault: false,
    });
    testState.client.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
      projectId: PROJECT_ID,
      channels: [makeCommsChannel(), channel2],
      unreadTotal: 2,
    });

    const pendingChan2Threads = createDeferred<{ projectId: string; threads: ProjectCommsThreadItem[] }>();
    testState.queryHandlers.set('projects.comms.threads.list', (raw) => {
      const inp = raw as { channelId?: string } | undefined;
      if (inp?.channelId === channel2.id) return pendingChan2Threads.promise;
      return Promise.resolve(
        testState.client.getQueryData(['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }]),
      );
    });

    const selections: Array<{ channelId: string | null; threadId: string | null }> = [];
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
            onSelectionChange={(sel) => selections.push({ channelId: sel.channelId, threadId: sel.threadId })}
          />,
        ),
      );
    });

    selections.length = 0;
    const chan2Btn = container.querySelector(`[data-testid="comms-channel-${channel2.id}"]`)!;
    await act(async () => {
      chan2Btn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // While channel 2 threads query is pending (isPlaceholderData === true), must NOT auto-select channel 1's thread!
    expect(selections).toEqual([{ channelId: channel2.id, threadId: null }]);

    const chan2Thread = makeCommsThread({
      id: '00000000-0000-4000-8000-000000000029',
      channelId: channel2.id,
      channelSlug: channel2.slug,
      channelName: channel2.name,
      title: 'Luồng kênh Kỹ thuật',
    });
    await act(async () => {
      pendingChan2Threads.resolve({ projectId: PROJECT_ID, threads: [chan2Thread] });
    });
    await flushMicrotasks();
    expect(selections.at(-1)).toEqual({ channelId: channel2.id, threadId: chan2Thread.id });

    // Cross-org queryClient.clear() prevents delayed Comms rollback from overwriting Org B cache.
    const snapCommsA = await enqueueCommsTx(testState.client, {
      cancelKeys: [['projects', 'comms', 'threads', 'list']],
      snapshotKeys: [['projects', 'comms', 'threads', 'list']],
      apply: () => undefined,
    });
    testState.client.clear();
    const orgBThreadsKey = ['projects', 'comms', 'threads', 'list', { projectId: 'org-b-proj', status: 'open', limit: 100 }];
    const orgBThreadsData = { projectId: 'org-b-proj', threads: [] };
    testState.client.setQueryData(orgBThreadsKey, orgBThreadsData);
    expect(rollbackCommsTx(testState.client, snapCommsA)).toBe(false);
    expect(testState.client.getQueryData(orgBThreadsKey)).toEqual(orgBThreadsData);
    expect(
      testState.client.getQueryData(['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }]),
    ).toBeUndefined();
  });

  it('rolls back only the failed concurrent Comms mutation while preserving independent in-flight or reconciled messages', async () => {
    seedCommsWorkspace();
    const reactDeferred = createDeferred<{ message: ProjectCommsMessageItem }>();
    const send1Deferred = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    const send2Deferred = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.mutationHandlers.set('projects.comms.messages.react', () => reactDeferred.promise);
    testState.mutationHandlers.set('projects.comms.messages.create', (raw) => {
      const inp = raw as { body: string };
      return inp.body === 'Tin nhắn giữ lại' ? send1Deferred.promise : send2Deferred.promise;
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    const pill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)!;
    const composer = container.querySelector('[data-testid="comms-reply-input"]')!;
    const form = composer.closest('form')!;

    // Trigger concurrent react 👍 (pending) + send message 1 (pending).
    await act(async () => {
      pill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn giữ lại');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)?.textContent).toContain('2');
    expect(container.textContent).toContain('Tin nhắn giữ lại');

    // React fails while message 1 is still pending: react reverts 2 -> 1, message 1 stays in feed!
    await act(async () => {
      reactDeferred.reject(new Error('Concurrent react failed'));
    });
    await flushMicrotasks();

    expect(container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)?.textContent).toContain('1');
    expect(container.textContent).toContain('Tin nhắn giữ lại');

    // Also queue message 2 (will fail) BEFORE resolving message 1 (will succeed + reconcile):
    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn sẽ lỗi B');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const serverMsg1 = makeCommsMessage({
      id: '00000000-0000-4000-8000-000000000188',
      threadId: THREAD_1_ID,
      body: 'Tin nhắn giữ lại',
    });
    const baseThread = makeCommsThread({ id: THREAD_1_ID, title: 'Kế hoạch triển khai' });
    await act(async () => {
      send1Deferred.resolve({
        message: serverMsg1,
        thread: { ...baseThread, messageCount: 2, lastMessageAt: serverMsg1.createdAt },
      });
    });
    await flushMicrotasks();

    // Reject message 2 -> only message 2 rolls back and restores composer; reconciled serverMsg1 stays in DOM!
    await act(async () => {
      send2Deferred.reject(new Error('Send B failed'));
    });
    await flushMicrotasks();

    expect(container.querySelector(`[data-testid="comms-message-${serverMsg1.id}"]`)).not.toBeNull();
    expect(container.textContent).toContain('Tin nhắn giữ lại');
    expect(container.textContent).not.toContain('Tin nhắn sẽ lỗi B');
    expect(composer.value).toBe('Tin nhắn sẽ lỗi B');

    // Failed message while user is actively typing a new reply preserves active text AND provides Restore draft action on error toast.
    clearAllToasts();
    const sendFailMidTyping = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.mutationHandlers.set('projects.comms.messages.create', () => sendFailMidTyping.promise);
    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn A sẽ rớt');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    await act(async () => {
      setFakeInputValue(composer, 'Đang gõ tin nhắn B');
    });
    await act(async () => {
      sendFailMidTyping.reject(new Error('Comms send failed mid-typing'));
    });
    await flushMicrotasks();

    expect(composer.value).toBe('Đang gõ tin nhắn B');
    const restoreCommsToast = currentToasts().find(
      (toastItem) => toastItem.tone === 'error' && toastItem.action?.label === 'Khôi phục bản nháp',
    );
    expect(restoreCommsToast).toBeDefined();
    await act(async () => {
      runToastAction(restoreCommsToast!.id);
    });
    expect(composer.value).toBe('Tin nhắn A sẽ rớt');

    // applyOptimisticCommsMarkRead clamps channel unreadTotal delta per target channel and preserves OR'd muted flag.
    testState.client.clear();
    const ch1 = makeCommsChannel({ id: 'ch-1', unreadCount: 3 });
    const ch2 = makeCommsChannel({ id: 'ch-2', slug: 'ke-toan', name: 'Kế toán', isDefault: false, unreadCount: 2 });
    const keysForClamp = {
      channelsListKey: ['projects', 'comms', 'channels', 'list'],
      threadsListKey: ['projects', 'comms', 'threads', 'list'],
      threadsGetKey: ['projects', 'comms', 'threads', 'get'],
      inboxListKey: ['projects', 'comms', 'inbox', 'list'],
    };
    testState.client.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
      projectId: PROJECT_ID,
      channels: [ch1, ch2],
      unreadTotal: 5,
    });
    testState.client.setQueryData(['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open' }], {
      projectId: PROJECT_ID,
      threads: [makeCommsThread({ id: THREAD_2_ID, channelId: 'ch-1', title: 'T2', unreadCount: 5, muted: false })],
    });
    applyOptimisticCommsMarkRead(testState.client, keysForClamp, { projectId: PROJECT_ID, threadId: THREAD_2_ID });
    const clampedChannels = testState.client.getQueryData<{ unreadTotal: number; channels: ProjectCommsChannelItem[] }>([
      'projects',
      'comms',
      'channels',
      'list',
      { projectId: PROJECT_ID },
    ]);
    // Target channel only had 3 unread, so sibling channel ch-2's 2 unread remain intact (5 - 3 = 2)!
    expect(clampedChannels?.channels.find((c) => c.id === 'ch-1')?.unreadCount).toBe(0);
    expect(clampedChannels?.unreadTotal).toBe(2);

    // Edit error while editing another message preserves new editor draft; scheduled send failure keeps schedule tied only to its own draft.
    await domHarness.teardownScopedDom();
    clearAllToasts();
    testState.client.clear();
    seedCommsWorkspace();
    const msgSecondId = '00000000-0000-4000-8000-000000000042';
    testState.client.setQueryData(['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_1_ID, limit: 200 }], {
      thread: makeCommsThread({ id: THREAD_1_ID, title: 'Chốt tiến độ sprint', unreadCount: 0, messageCount: 2 }),
      messages: [
        makeCommsMessage({ id: MSG_1_ID, threadId: THREAD_1_ID, body: 'Tin nhắn 1 gốc' }),
        makeCommsMessage({ id: msgSecondId, threadId: THREAD_1_ID, body: 'Tin nhắn 2 gốc' }),
      ],
      readCursor: { lastReadAt: '2026-12-15T08:00:00.000Z', muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    });
    const slowEdit1 = createDeferred<{ message: ProjectCommsMessageItem }>();
    const slowSchedSend = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.mutationHandlers.set('projects.comms.messages.update', () => slowEdit1.promise);
    testState.mutationHandlers.set('projects.comms.messages.create', () => slowSchedSend.promise);

    const body4 = domHarness.installScopedDom();
    const container4 = new FakeDomNode(1, 'div');
    body4.appendChild(container4);
    const root4 = createRoot(container4 as unknown as Element);
    domHarness.setMountedRoot(root4);
    await act(async () => {
      root4.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    // Submit edit on MSG_1_ID, then open editor on msgSecondId while edit 1 is still pending, then fail edit 1.
    await act(async () => {
      container4.querySelector(`[data-testid="comms-message-edit-${MSG_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const editInput1 = container4.querySelector(`[data-testid="comms-message-edit-input-${MSG_1_ID}"]`)!;
    await act(async () => {
      setFakeInputValue(editInput1, 'Bản sửa 1 thất bại');
    });
    await act(async () => {
      editInput1.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await act(async () => {
      container4.querySelector(`[data-testid="comms-message-edit-${msgSecondId}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const editInput2 = container4.querySelector(`[data-testid="comms-message-edit-input-${msgSecondId}"]`)!;
    await act(async () => {
      setFakeInputValue(editInput2, 'Bản sửa 2 đang gõ');
    });
    await act(async () => {
      slowEdit1.reject(new Error('Edit 1 rejected'));
    });
    await flushMicrotasks();

    // Editor 2 MUST remain open with untouched draft 'Bản sửa 2 đang gõ'; Restore draft action offers restoring edit 1!
    expect(container4.querySelector(`[data-testid="comms-message-edit-input-${msgSecondId}"]`)?.value).toBe('Bản sửa 2 đang gõ');
    const restoreEditToast = currentToasts().find(
      (toastItem) => toastItem.tone === 'error' && toastItem.action?.label === 'Khôi phục bản nháp',
    );
    expect(restoreEditToast).toBeDefined();

    // Scheduled message failure with new immediate draft B typed mid-flight must NOT auto-attach schedule to B!
    clearAllToasts();
    await act(async () => {
      container4.querySelector('[data-testid="comms-composer-plus-trigger"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container4.querySelector('[data-testid="comms-schedule-toggle"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container4.querySelector('[data-testid="comms-schedule-preset-tomorrow"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const schedValueBeforeSend = container4.querySelector('[data-testid="comms-schedule-datetime-input"]')?.value ?? '';
    expect(schedValueBeforeSend).not.toBe('');

    const composer4 = container4.querySelector('[data-testid="comms-reply-input"]')!;
    const form4 = composer4.closest('form')!;
    await act(async () => {
      setFakeInputValue(composer4, 'Tin hẹn giờ A');
    });
    await act(async () => {
      form4.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Immediately start typing immediate reply B, then fail A.
    await act(async () => {
      setFakeInputValue(composer4, 'Tin gửi ngay B');
    });
    await act(async () => {
      slowSchedSend.reject(new Error('Scheduled send failed'));
    });
    await flushMicrotasks();

    expect(composer4.value).toBe('Tin gửi ngay B');
    // Failed message A's schedule MUST NOT bleed into B when sending B immediately!
    const immediateReplyDeferred = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.calls = [];
    testState.mutationHandlers.set('projects.comms.messages.create', () => immediateReplyDeferred.promise);
    await act(async () => {
      form4.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const sentBCall = testState.calls.find((c) => c.route === 'projects.comms.messages.create');
    expect((sentBCall?.input as { scheduledFor?: string } | undefined)?.scheduledFor).toBeUndefined();
    await act(async () => {
      immediateReplyDeferred.resolve({
        message: makeCommsMessage({ id: '00000000-0000-4000-8000-000000000097', threadId: THREAD_1_ID, body: 'Tin gửi ngay B' }),
        thread: makeCommsThread({ id: THREAD_1_ID, title: 'Chốt tiến độ sprint', messageCount: 3 }),
      });
    });
    await flushMicrotasks();

    // Clicking Restore draft on A's persistent error toast restores BOTH body A and A's schedule together!
    const restoreSchedToast = currentToasts().find(
      (toastItem) => toastItem.tone === 'error' && toastItem.action?.label === 'Khôi phục bản nháp',
    );
    expect(restoreSchedToast).toBeDefined();
    await act(async () => {
      runToastAction(restoreSchedToast!.id);
    });
    expect(composer4.value).toBe('Tin hẹn giờ A');
    await act(async () => {
      container4.querySelector('[data-testid="comms-composer-plus-trigger"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container4.querySelector('[data-testid="comms-schedule-toggle"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container4.querySelector('[data-testid="comms-schedule-datetime-input"]')?.value).toBe(schedValueBeforeSend);

    // Cross-thread scheduled send failure on thread 1 after switching to thread 2 restores ONLY thread 1's schedule without leaking onto thread 2!
    clearAllToasts();
    const crossThreadSchedFail = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    const thread2ImmediateOk = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    testState.calls = [];
    testState.mutationHandlers.set('projects.comms.messages.create', (raw) => {
      const inp = raw as { threadId?: string };
      return inp.threadId === THREAD_1_ID ? crossThreadSchedFail.promise : thread2ImmediateOk.promise;
    });
    await act(async () => {
      form4.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    // Switch to thread 2 and start typing an unscheduled draft while thread 1's scheduled send is still in flight.
    await act(async () => {
      container4.querySelector(`[data-testid="comms-thread-item-${THREAD_2_ID}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    const composerThread2 = container4.querySelector('[data-testid="comms-reply-input"]')!;
    await act(async () => {
      setFakeInputValue(composerThread2, 'Tin nháp luồng 2');
    });

    // Fail thread 1's scheduled send -> thread 2 MUST stay clean with no schedule leaked from thread 1!
    await act(async () => {
      crossThreadSchedFail.reject(new Error('Thread 1 schedule failed'));
    });
    await flushMicrotasks();
    expect(container4.querySelector('[data-testid="comms-reply-input"]')?.value).toBe('Tin nháp luồng 2');
    await act(async () => {
      container4.querySelector('[data-testid="comms-composer-plus-trigger"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container4.querySelector('[data-testid="comms-schedule-toggle"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container4.querySelector('[data-testid="comms-schedule-datetime-input"]')?.value).toBe('');
    await act(async () => {
      composerThread2.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const sentThread2Call = testState.calls.find(
      (c) => c.route === 'projects.comms.messages.create' && (c.input as { threadId?: string } | undefined)?.threadId === THREAD_2_ID,
    );
    expect((sentThread2Call?.input as { scheduledFor?: string } | undefined)?.scheduledFor).toBeUndefined();
    await act(async () => {
      thread2ImmediateOk.resolve({
        message: makeCommsMessage({ id: '00000000-0000-4000-8000-000000000098', threadId: THREAD_2_ID, body: 'Tin nháp luồng 2' }),
        thread: makeCommsThread({ id: THREAD_2_ID, title: 'Kiểm thử phát hành', messageCount: 2 }),
      });
    });
    await flushMicrotasks();

    // Switching back to thread 1 confirms both its failed draft body and schedule stayed attached strictly to thread 1.
    await act(async () => {
      container4.querySelector(`[data-testid="comms-thread-item-${THREAD_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    expect(container4.querySelector('[data-testid="comms-reply-input"]')?.value).toBe('Tin hẹn giờ A');
    await act(async () => {
      container4.querySelector('[data-testid="comms-composer-plus-trigger"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container4.querySelector('[data-testid="comms-schedule-toggle"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container4.querySelector('[data-testid="comms-schedule-datetime-input"]')?.value).toBe(schedValueBeforeSend);
  });

  it('locks only the pending (messageId, emoji) pair during reaction toggles and blocks synchronous double-submits (#9215)', async () => {
    const { thread1 } = seedCommsWorkspace();
    const msgWithTwoReactions = makeCommsMessage({
      id: MSG_1_ID,
      threadId: THREAD_1_ID,
      body: 'Tin nhắn gốc trong luồng 1',
      reactions: { '👍': [USER_2_ID], '❤️': [USER_2_ID] },
    });
    testState.client.setQueryData(['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_1_ID, limit: 200 }], {
      thread: thread1,
      messages: [msgWithTwoReactions],
      readCursor: { lastReadAt: '2026-12-15T08:00:00.000Z', muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    });

    const thumbDefer = createDeferred<{ message: ProjectCommsMessageItem }>();
    const heartDefer = createDeferred<{ message: ProjectCommsMessageItem }>();
    testState.mutationHandlers.set('projects.comms.messages.react', (raw) => {
      const inp = raw as { emoji: string };
      return inp.emoji === '👍' ? thumbDefer.promise : heartDefer.promise;
    });
    const send1Defer = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    const send2Defer = createDeferred<{ message: ProjectCommsMessageItem; thread: ProjectCommsThreadItem }>();
    let createCount = 0;
    testState.mutationHandlers.set('projects.comms.messages.create', () =>
      ++createCount === 1 ? send1Defer.promise : send2Defer.promise,
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[MEMBER_1]}
            tasks={[]}
          />,
        ),
      );
    });

    // 1) Click 👍 once -> locks 👍 only (pill + quick react), keeps ❤️ interactive for parallel 0ms toggle.
    const thumbPill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)!;
    await act(async () => {
      thumbPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const thumbLockedPill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)!;
    const heartUnlockedPill = container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-❤️"]`)!;
    expect(thumbLockedPill.disabled).toBe(true);
    expect(heartUnlockedPill.disabled).toBe(false);

    // Clicking 👍 again while pending must NOT fire a 2nd inverted toggle RPC; ❤️ DOES toggle at 0ms.
    await act(async () => {
      thumbLockedPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      heartUnlockedPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    const reactCalls = testState.calls.filter((c) => c.route === 'projects.comms.messages.react');
    expect(reactCalls.map((c) => (c.input as { emoji: string }).emoji)).toEqual(['👍', '❤️']);

    await act(async () => {
      thumbDefer.resolve({
        message: { ...msgWithTwoReactions, reactions: { '👍': [USER_2_ID, USER_1_ID], '❤️': [USER_2_ID] } },
      });
      heartDefer.resolve({
        message: { ...msgWithTwoReactions, reactions: { '👍': [USER_2_ID, USER_1_ID], '❤️': [USER_2_ID, USER_1_ID] } },
      });
    });
    await flushMicrotasks();
    expect(container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-👍"]`)?.disabled).toBe(false);
    expect(container.querySelector(`[data-testid="comms-reaction-${MSG_1_ID}-❤️"]`)?.disabled).toBe(false);

    // 2) Rapid synchronous double-submit of the exact same reply dispatches only 1 create RPC; a deliberate second reply after 0ms clear still sends at 0ms.
    testState.calls = [];
    const composer = container.querySelector('[data-testid="comms-reply-input"]')!;
    const form = composer.closest('form')!;
    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn chống gửi trùng');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(testState.calls.filter((c) => c.route === 'projects.comms.messages.create')).toHaveLength(1);
    expect(composer.value).toBe('');

    // Deliberately typing a second message while message 1 is still pending still succeeds.
    await act(async () => {
      setFakeInputValue(composer, 'Tin nhắn kế tiếp');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(testState.calls.filter((c) => c.route === 'projects.comms.messages.create')).toHaveLength(2);

    await act(async () => {
      send1Defer.resolve({
        message: makeCommsMessage({ id: '00000000-0000-4000-8000-000000000195', threadId: THREAD_1_ID, body: 'Tin nhắn chống gửi trùng' }),
        thread: makeCommsThread({ id: THREAD_1_ID, title: 'Chốt tiến độ sprint', messageCount: 2 }),
      });
      send2Defer.resolve({
        message: makeCommsMessage({ id: '00000000-0000-4000-8000-000000000196', threadId: THREAD_1_ID, body: 'Tin nhắn kế tiếp' }),
        thread: makeCommsThread({ id: THREAD_1_ID, title: 'Chốt tiến độ sprint', messageCount: 3 }),
      });
    });
    await flushMicrotasks();
  });
});

describe('Wave 22 Slice 2 (#9215): TanStack Router hover preloading loaders', () => {
  type Router = (typeof import('../src/router.tsx'))['router'];
  let appRouter: Router;

  beforeAll(async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' },
      addEventListener() {},
      removeEventListener() {},
      localStorage: storage,
      sessionStorage: storage,
    });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    ({ router: appRouter } = await import('../src/router.tsx'));
    vi.unstubAllGlobals();
  }, 30_000);

  afterEach(() => {
    vi.unstubAllGlobals();
    testState.queryHandlers.clear();
  });

  it('prefetches myWork, notes.list, projects.list, and projects.get cleanly without blocking, throwing, or bypassing module flags', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { connection: { saveData: false } });
    testState.currentOrg = 'demo-org';
    testState.slug = 'demo-org';
    testState.modules = Object.keys(MODULE_SCREENS);
    testState.prefetchedQueries = [];
    testState.client.clear();

    const myWorkRoute = appRouter.routesById['/$slug/my-work'];
    const notesRoute = appRouter.routesById['/$slug/notes'];
    const projectsRoute = appRouter.routesById['/$slug/projects'];
    const projectDetailRoute = appRouter.routesById['/$slug/projects/$id'];

    expect(myWorkRoute?.options.loader).toBeTypeOf('function');
    expect(notesRoute?.options.loader).toBeTypeOf('function');
    expect(projectsRoute?.options.loader).toBeTypeOf('function');
    expect(projectDetailRoute?.options.loader).toBeTypeOf('function');

    // Make query RPCs reject to verify loaders never throw or leave unhandled rejections.
    testState.queryHandlers.set('notes.todos.myWork', () => Promise.reject(new Error('401 Unauthorized')));
    testState.queryHandlers.set('projects.get', () => Promise.reject(new Error('403 Forbidden')));

    const callRouteLoader = (
      route: { options: { loader?: unknown } } | undefined,
      context: { params: Record<string, string>; deps: Record<string, unknown> },
    ) => {
      expect(route?.options.loader).toBeTypeOf('function');
      return (route!.options.loader as (arg: typeof context) => unknown)(context);
    };

    // Without me.get cached (cold page load to /$slug/notes?note=...), notesRoute skips notes.list
    // so summary placeholder data cannot mount Notes <Editor> with role === undefined.
    callRouteLoader(myWorkRoute, { params: { slug: 'demo-org' }, deps: {} });
    callRouteLoader(notesRoute, { params: { slug: 'demo-org' }, deps: { list: 'mine' } });
    callRouteLoader(projectsRoute, { params: { slug: 'demo-org' }, deps: {} });
    callRouteLoader(projectDetailRoute, {
      params: { slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' },
      deps: {},
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const coldRoutes = testState.prefetchedQueries.map((q) => q.route);
    expect(coldRoutes).toContain('notes.todos.lists.list');
    expect(coldRoutes).toContain('notes.todos.myWork');
    expect(coldRoutes).toContain('notes.notebooks.list');
    expect(coldRoutes).not.toContain('notes.list');
    expect(coldRoutes).toContain('projects.list');
    expect(coldRoutes).toContain('projects.settings.get');
    expect(coldRoutes).toContain('projects.get');
    expect(coldRoutes).toContain('projects.board');

    // Once me.get is cached (in-app hover preload), notesRoute warms notes.list cleanly too.
    testState.prefetchedQueries = [];
    testState.client.setQueryData(['me', 'get'], {
      userId: 'user-1',
      email: 'owner@example.com',
      orgs: [{ slug: 'demo-org', name: 'Demo Org', role: 'owner' }],
      activeOrgId: null,
    });
    callRouteLoader(notesRoute, { params: { slug: 'demo-org' }, deps: { list: 'mine' } });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const warmRoutes = testState.prefetchedQueries.map((q) => q.route);
    expect(warmRoutes).toContain('notes.list');

    // Invalid project UUID does not prefetch projects.get.
    testState.prefetchedQueries = [];
    callRouteLoader(projectDetailRoute, { params: { slug: 'demo-org', id: 'not-a-uuid' }, deps: {} });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(testState.prefetchedQueries).toEqual([]);

    // Module-off org does not prefetch notes or projects routes.
    testState.modules = ['kernel'];
    callRouteLoader(myWorkRoute, { params: { slug: 'demo-org' }, deps: {} });
    callRouteLoader(notesRoute, { params: { slug: 'demo-org' }, deps: { list: 'mine' } });
    callRouteLoader(projectsRoute, { params: { slug: 'demo-org' }, deps: {} });
    callRouteLoader(projectDetailRoute, {
      params: { slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' },
      deps: {},
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(testState.prefetchedQueries).toEqual([]);
  });
});

describe('Batch 72 (#9364): cross-org placeholderData isolation & real oRPC queryKey matching', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    clearAllToasts();
    testState.calls = [];
    testState.mutationHandlers.clear();
    testState.queryHandlers.clear();
    testState.prefetchedQueries = [];
    testState.currentOrg = 'org-a';
    testState.slug = 'org-a';
    testState.modules = Object.keys(MODULE_SCREENS);
    setCurrentOrg('org-a');
    testState.client.clear();
  });

  afterEach(async () => {
    setCurrentOrg(null);
    testState.slug = 'demo-org';
    await domHarness.teardownScopedDom();
    clearAllToasts();
  });

  it('drops previousData across queryClient.clear(), bumpCacheEpoch(), and org switches in createOrgScopedKeepPreviousData', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let liveOrg: string | null = 'org-a';
    const keyA = [['notes', 'todos', 'myWork'], { type: 'query', input: { timeZone: DEFAULT_TIME_ZONE } }] as const;
    const dataA = { todos: [{ id: 'a-1', title: 'Secret Org A' }] };
    qc.setQueryData(keyA, dataA);
    const queryA = qc.getQueryCache().find({ queryKey: keyA, exact: true });
    expect(queryA).toBeDefined();

    const keepSameOrg = createOrgScopedKeepPreviousData(qc, 'org-a', () => liveOrg);
    expect(keepSameOrg(dataA, queryA)).toBe(dataA);
    expect(keepSameOrg(undefined, queryA)).toBeUndefined();
    expect(keepSameOrg(dataA, undefined)).toBeUndefined();

    // Live org mismatch or leaving org immediately suppresses placeholder data.
    liveOrg = 'org-b';
    expect(keepSameOrg(dataA, queryA)).toBeUndefined();
    liveOrg = null;
    expect(keepSameOrg(dataA, queryA)).toBeUndefined();
    liveOrg = 'org-a';
    expect(keepSameOrg(dataA, queryA)).toBe(dataA);

    // bumpCacheEpoch invalidates both existing and freshly created placeholder closures for pre-bump queries.
    bumpCacheEpoch(qc);
    expect(keepSameOrg(dataA, queryA)).toBeUndefined();
    const keepAfterBump = createOrgScopedKeepPreviousData(qc, 'org-a', () => liveOrg);
    expect(keepAfterBump(dataA, queryA)).toBeUndefined();

    // Fresh fetch in the new epoch restores intra-org keepPreviousData, then queryClient.clear() drops it again.
    const dataA2 = { todos: [{ id: 'a-2', title: 'Fresh Epoch Org A' }] };
    qc.setQueryData(keyA, dataA2);
    const keepEpoch2 = createOrgScopedKeepPreviousData(qc, 'org-a', () => liveOrg);
    expect(keepEpoch2(dataA2, queryA)).toBe(dataA2);

    qc.clear();
    expect(keepEpoch2(dataA2, queryA)).toBeUndefined();
    liveOrg = 'org-b';
    const keepOrgB = createOrgScopedKeepPreviousData(qc, 'org-b', () => liveOrg);
    expect(keepOrgB(dataA2, queryA)).toBeUndefined();

    // Even if Org B builds a new Query object for the identical key, stale Query reference queryA never matches.
    qc.setQueryData(keyA, { todos: [] });
    expect(keepOrgB(dataA2, queryA)).toBeUndefined();
  });

  it('never keeps Org A placeholderData visible during direct Org A -> Org B switches in MyWorkPage, ProjectCommsWorkspace, and ProjectCommsInboxPanel', async () => {
    const enterTestOrg = (nextSlug: string) => {
      bumpCacheEpoch(testState.client);
      testState.client.clear();
      testState.currentOrg = nextSlug;
      testState.slug = nextSlug;
      setCurrentOrg(nextSlug);
    };

    const mePayload = {
      userId: USER_1_ID,
      email: 'owner@example.com',
      displayName: 'Minh',
      orgs: [
        { orgId: 'org-a-id', slug: 'org-a', name: 'Org A', role: 'owner' },
        { orgId: 'org-b-id', slug: 'org-b', name: 'Org B', role: 'owner' },
      ],
    };

    const seedOrgAMyWork = () => {
      testState.client.setQueryData(['me', 'get'], mePayload);
      testState.client.setQueryData(['notes', 'todos', 'lists', 'list', {}], { inboxCount: 1, lists: [] });
      testState.client.setQueryData(['notes', 'todos', 'filters', 'list', {}], { filters: [] });
      testState.client.setQueryData(['notes', 'todos', 'myWork', { timeZone: browserTimeZone() }], {
        todos: [makeTodo({ id: 'todo-org-a', title: 'Bí mật riêng Org A', priority: 1, group: 'today', dueOn: TEST_TODAY })],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      } satisfies MyWork);
      testState.client.setQueryData(['notes', 'todos', 'list', { view: 'done', limit: 100 }], [
        makeTodo({ id: 'done-org-a', title: 'Đã xong Org A', status: 'done', group: null, doneAt: '2026-12-15T10:00:00.000Z' }),
      ]);
    };

    seedOrgAMyWork();
    const pendingFilteredOrgA = createDeferred<MyWork>();
    const pendingOrgB = createDeferred<MyWork>();
    testState.queryHandlers.set('me.get', () => Promise.resolve(mePayload));
    testState.queryHandlers.set('notes.todos.lists.list', () => Promise.resolve({ inboxCount: 1, lists: [] }));
    testState.queryHandlers.set('notes.todos.filters.list', () => Promise.resolve({ filters: [] }));
    testState.queryHandlers.set('notes.todos.list', () => Promise.resolve([]));
    testState.queryHandlers.set('notes.todos.myWork', () =>
      testState.slug === 'org-b' ? pendingOrgB.promise : pendingFilteredOrgA.promise,
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });
    expect(container.textContent).toContain('Bí mật riêng Org A');

    // Trigger filter change within Org A so QueryObserver is actively displaying placeholderData (`isPlaceholderData === true`).
    await act(async () => {
      container.querySelector('[data-testid="my-work-filters-trigger"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    const prioSelect = container.querySelector('[data-testid="my-work-priority-filter"]')!;
    await act(async () => {
      for (const opt of prioSelect.querySelectorAll('option')) opt.selected = opt.value === '1';
      prioSelect.value = '1';
      prioSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Bí mật riêng Org A');

    // Switch directly to Org B on the same mounted MyWorkPage instance (simulating no unmount) -> Org A placeholder MUST vanish!
    enterTestOrg('org-b');
    await act(async () => {
      root.render(wrapApp(<MyWorkPage />));
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('Bí mật riêng Org A');
    expect(container.textContent).not.toContain('Đã xong Org A');

    await act(async () => {
      pendingOrgB.resolve({
        todos: [makeTodo({ id: 'todo-org-b', title: 'Công việc Org B', priority: 1, group: 'today', dueOn: TEST_TODAY })],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
      });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Công việc Org B');
    expect(container.textContent).not.toContain('Bí mật riêng Org A');

    // Leaving org (liveOrg === null) while streakDoneQuery.data is cached never falls back to previous done items on view === 'done'.
    await domHarness.teardownScopedDom();
    testState.client.clear();
    testState.currentOrg = 'org-a';
    testState.slug = 'org-a';
    setCurrentOrg('org-a');
    seedOrgAMyWork();
    const pendingDoneAfterLeave = createDeferred<TodoSummary[]>();
    testState.queryHandlers.set('notes.todos.list', (raw) => {
      const inp = raw as { limit?: number } | undefined;
      return inp?.limit === 100
        ? Promise.resolve([
            makeTodo({ id: 'done-org-a', title: 'Đã xong Org A', status: 'done', group: null, doneAt: '2026-12-15T10:00:00.000Z' }),
          ])
        : pendingDoneAfterLeave.promise;
    });
    const bodyLeave = domHarness.installScopedDom();
    const containerLeave = new FakeDomNode(1, 'div');
    bodyLeave.appendChild(containerLeave);
    const rootLeave = createRoot(containerLeave as unknown as Element);
    domHarness.setMountedRoot(rootLeave);
    await act(async () => {
      rootLeave.render(wrapApp(<MyWorkPage />));
    });
    testState.currentOrg = null;
    setCurrentOrg(null);
    await act(async () => {
      containerLeave.querySelector('[data-testid="my-work-tab-done"]')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushMicrotasks();
    expect(containerLeave.textContent).not.toContain('Đã xong Org A');

    // ProjectCommsWorkspace: direct Org A -> Org B re-render never shows Org A thread/message placeholders while Org B loads.
    await domHarness.teardownScopedDom();
    enterTestOrg('org-a');
    testState.queryHandlers.clear();
    const PROJECT_B_ID = '00000000-0000-4000-8000-000000000099';
    const THREAD_B_ID = '00000000-0000-4000-8000-000000000088';
    const orgAThread = makeCommsThread({
      id: THREAD_1_ID,
      title: 'Luồng bí mật Org A',
    });
    const orgAMsg = makeCommsMessage({
      id: MSG_1_ID,
      threadId: THREAD_1_ID,
      body: 'Tin nhắn nội bộ Org A',
    });
    testState.client.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
      projectId: PROJECT_ID,
      channels: [
        makeCommsChannel({
          slug: 'general',
          threadCount: 1,
          unreadCount: 0,
        }),
      ],
      unreadTotal: 0,
    });
    testState.client.setQueryData(['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }], {
      projectId: PROJECT_ID,
      threads: [orgAThread],
    });
    testState.client.setQueryData(['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_1_ID, limit: 200 }], {
      thread: orgAThread,
      messages: [orgAMsg],
      readCursor: { lastReadAt: '2026-12-15T08:00:00.000Z', muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    } satisfies ProjectCommsThreadGetResult);
    testState.client.setQueryData(['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }], { items: [] });

    const body2 = domHarness.installScopedDom();
    const container2 = new FakeDomNode(1, 'div');
    body2.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    domHarness.setMountedRoot(root2);

    await act(async () => {
      root2.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="org-a"
            projectId={PROJECT_ID}
            projectName="Dự án Org A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_1_ID}
            members={[]}
            tasks={[]}
          />,
        ),
      );
    });
    expect(container2.textContent).toContain('Luồng bí mật Org A');
    expect(container2.textContent).toContain('Tin nhắn nội bộ Org A');

    const pendingOrgBThreads = createDeferred<{ projectId: string; threads: ProjectCommsThreadItem[] }>();
    const pendingOrgBThreadGet = createDeferred<ProjectCommsThreadGetResult>();
    testState.queryHandlers.set('projects.comms.channels.list', () =>
      Promise.resolve({ projectId: PROJECT_B_ID, channels: [], unreadTotal: 0 }),
    );
    testState.queryHandlers.set('projects.comms.scheduled.list', () => Promise.resolve({ items: [] }));
    testState.queryHandlers.set('projects.comms.bookmarks.list', () => Promise.resolve({ items: [] }));
    testState.queryHandlers.set('projects.comms.threads.list', () => pendingOrgBThreads.promise);
    testState.queryHandlers.set('projects.comms.threads.get', () => pendingOrgBThreadGet.promise);
    enterTestOrg('org-b');

    await act(async () => {
      root2.render(
        wrapApp(
          <ProjectCommsWorkspace
            slug="org-b"
            projectId={PROJECT_B_ID}
            projectName="Dự án Org B"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_1_ID}
            initialThreadId={THREAD_B_ID}
            members={[]}
            tasks={[]}
          />,
        ),
      );
    });
    await flushMicrotasks();
    expect(container2.textContent).not.toContain('Luồng bí mật Org A');
    expect(container2.textContent).not.toContain('Tin nhắn nội bộ Org A');

    // ProjectCommsInboxPanel: direct Org A -> Org B re-render drops Org A inbox & bookmark placeholder items.
    await domHarness.teardownScopedDom();
    enterTestOrg('org-a');
    testState.queryHandlers.clear();
    const orgAInboxItem: ProjectCommsInboxItem = {
      threadId: THREAD_1_ID,
      projectId: PROJECT_ID,
      projectName: 'Dự án Org A',
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      title: 'Hộp thư bí mật Org A',
      status: 'open',
      pinned: false,
      lastMessageAt: '2026-12-15T08:00:00.000Z',
      messageCount: 1,
      unreadCount: 2,
      mentioned: false,
      muted: false,
    };
    testState.client.setQueryData(['projects', 'comms', 'inbox', 'list', { filter: 'unread', limit: 50 }], {
      unreadTotal: 2,
      items: [orgAInboxItem],
    });

    const body3 = domHarness.installScopedDom();
    const container3 = new FakeDomNode(1, 'div');
    body3.appendChild(container3);
    const root3 = createRoot(container3 as unknown as Element);
    domHarness.setMountedRoot(root3);

    await act(async () => {
      root3.render(wrapApp(<ProjectCommsInboxPanel orgSlug="org-a" />));
    });
    expect(container3.textContent).toContain('Dự án Org A');
    expect(container3.textContent).toContain('Hộp thư bí mật Org A');

    const pendingOrgBInbox = createDeferred<{ unreadTotal: number; items: ProjectCommsInboxItem[] }>();
    testState.queryHandlers.set('projects.comms.inbox.list', () => pendingOrgBInbox.promise);
    enterTestOrg('org-b');

    await act(async () => {
      root3.render(wrapApp(<ProjectCommsInboxPanel orgSlug="org-b" />));
    });
    await flushMicrotasks();
    expect(container3.textContent).not.toContain('Dự án Org A');
    expect(container3.textContent).not.toContain('Hộp thư bí mật Org A');
  });

  it('matches real @orpc/tanstack-query keys in matchesQueryKeyPrefix, invalidateQueriesWithOptimisticGuard, and matchesStateQueries', async () => {
    const realClient: ContractRouterClient<typeof contract> = createORPCClient(
      new RPCLink({ url: 'http://localhost/api/rpc' }),
    );
    const realOrpc = createTanstackQueryUtils(realClient);

    const todosOpenKey = realOrpc.notes.todos.list.queryOptions({ input: { view: 'open', limit: 100 } }).queryKey;
    const todosDoneKey = realOrpc.notes.todos.list.queryOptions({ input: { view: 'done', limit: 50 } }).queryKey;
    const myWorkKey = realOrpc.notes.todos.myWork.queryOptions({ input: { timeZone: DEFAULT_TIME_ZONE } }).queryKey;
    const todoGetKey = realOrpc.notes.todos.get.queryOptions({ input: { todoId: 'todo-1' } }).queryKey;
    const todoGetOtherKey = realOrpc.notes.todos.get.queryOptions({ input: { todoId: 'todo-2' } }).queryKey;
    const notesMineKey = realOrpc.notes.list.queryOptions({ input: { view: 'mine' } }).queryKey;
    const commsThreadsKey = realOrpc.projects.comms.threads.list.queryOptions({ input: { projectId: PROJECT_ID } }).queryKey;
    const commsChannelsKey = realOrpc.projects.comms.channels.list.queryOptions({ input: { projectId: PROJECT_ID } }).queryKey;

    // Positive prefix matches with real @orpc/tanstack-query [path, {}] vs [path, { input, type: 'query' }] keys
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key(), todosOpenKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key(), todosDoneKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.myWork.key(), myWorkKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.projects.comms.key(), commsThreadsKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.projects.comms.key(), commsChannelsKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key({ input: { view: 'done' } }), todosDoneKey)).toBe(true);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.get.key({ input: { todoId: 'todo-1' } }), todoGetKey)).toBe(true);

    // Negative prefix checks for empty, mismatched paths, and mismatched inputs
    expect(matchesQueryKeyPrefix([], todosOpenKey)).toBe(false);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key({ input: { view: 'done' } }), todosOpenKey)).toBe(false);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key(), myWorkKey)).toBe(false);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.list.key(), notesMineKey)).toBe(false);
    expect(matchesQueryKeyPrefix(realOrpc.projects.comms.threads.list.key(), commsChannelsKey)).toBe(false);
    expect(matchesQueryKeyPrefix(realOrpc.notes.todos.get.key({ input: { todoId: 'todo-1' } }), todoGetOtherKey)).toBe(false);

    // Real QueryClient + createOptimisticTxStore + invalidateQueriesWithOptimisticGuard end-to-end verification
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createOptimisticTxStore();
    const initialTodo = makeTodo({ id: 'todo-base', title: 'Việc gốc' });
    const optimisticTodo = makeTodo({ id: 'optimistic-1', title: 'Việc lạc quan' });

    const notesMineRawKey: QueryKey = [...notesMineKey];
    qc.setQueryData(todosOpenKey, [initialTodo]);
    qc.setQueryData(myWorkKey, { todos: [initialTodo], tasks: [], tasksTruncated: false, projectsAvailable: true, noSeatHint: false });
    qc.setQueryData(notesMineRawKey, [{ id: 'note-1', title: 'Ghi chú không liên quan' }]);

    const applyOptimistic = () => {
      qc.setQueryData(todosOpenKey, (prev) =>
        prev ? (prev.some((t) => t.id === optimisticTodo.id) ? prev : [optimisticTodo, ...prev]) : prev,
      );
    };

    const handle = await store.snapshotAndEnqueue(qc, {
      cancelKeys: [realOrpc.notes.todos.myWork.key(), realOrpc.notes.todos.list.key()],
      rootKeys: [realOrpc.notes.todos.myWork.key(), realOrpc.notes.todos.list.key()],
      dirtyKeys: ['todo-base'],
      apply: applyOptimistic,
    });
    expect(handle).not.toBeNull();

    // Mid-flight invalidation with real oRPC prefix & global filter MUST block watched todo queries while letting unrelated notes invalidate immediately.
    await invalidateQueriesWithOptimisticGuard(qc, { queryKey: realOrpc.notes.todos.list.key() });
    expect(qc.getQueryState(todosOpenKey)?.isInvalidated).toBe(false);
    await invalidateQueriesWithOptimisticGuard(qc);
    expect(qc.getQueryState(todosOpenKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(myWorkKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(notesMineKey)?.isInvalidated).toBe(true);

    // Background refetch success on real oRPC todosOpenKey triggers matchesStateQueries -> replays in-flight optimistic op,
    // while unrelated notesMineKey success update does NOT trigger replay.
    const serverRefreshedTodo = makeTodo({ id: 'todo-server-new', title: 'Việc mới từ server' });
    qc.setQueryData(todosOpenKey, [initialTodo, serverRefreshedTodo]);
    expect(qc.getQueryData(todosOpenKey)?.map((t) => t.id)).toEqual([
      'optimistic-1',
      'todo-base',
      'todo-server-new',
    ]);

    // Settling the tx flushes deferred invalidation onto watched real oRPC keys.
    let settled = false;
    store.settle(qc, handle, () => {
      settled = true;
    });
    expect(settled).toBe(true);
    expect(qc.getQueryState(todosOpenKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(myWorkKey)?.isInvalidated).toBe(true);

    // Epoch clear before settle cancels deferred invalidation so new-org queries stay untouched.
    const handle2 = await store.snapshotAndEnqueue(qc, {
      cancelKeys: [realOrpc.notes.todos.list.key()],
      rootKeys: [realOrpc.notes.todos.list.key()],
      apply: () => undefined,
    });
    await invalidateQueriesWithOptimisticGuard(qc, { queryKey: realOrpc.notes.todos.list.key() });
    const prevEpoch = getCacheEpoch(qc);
    qc.clear();
    expect(getCacheEpoch(qc)).toBeGreaterThan(prevEpoch);
    qc.setQueryData(todosOpenKey, [makeTodo({ id: 'org-b-todo', title: 'Việc Org B' })]);
    store.settle(qc, handle2, () => undefined);
    expect(qc.getQueryState(todosOpenKey)?.isInvalidated).toBe(false);
  });
});
