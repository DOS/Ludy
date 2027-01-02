// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  canUseVy: true,
  orgRole: undefined as 'owner' | 'admin' | 'member' | 'viewer' | undefined,
  aiOn: true,
  holdMePending: false,
  mcpEnabled: true,
  todayItems: [] as import('@ludy/kernel-contract').TodayItem[],
  pendingInbox: [] as Array<{ id: string }>,
  threads: [] as Array<{
    id: string;
    coworkerKey: 'gm';
    externalAgentId: string;
    externalSessionId: string;
    title: string;
    archivedAt: null;
    createdAt: string;
    updatedAt: string;
  }>,
  eventsByThread: {} as Record<
    string,
    Array<Record<string, unknown>>
  >,
}));

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true, data: { baseCurrency: 'VND' } }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...actual,
    getConfig: () => ({
      authUrl: 'https://auth.example.test',
      authAnonKey: null,
      aiEnabled: true,
      inboundEnabled: false,
      mailEnabled: false,
      modules: [],
      mcpEnabled: state.mcpEnabled,
    }),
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
    [key: string]: unknown;
  }) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'test-org' }),
}));

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-17T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: state.threads })),
    listEvents: vi.fn(async (opts: { threadId: string }) => ({
      events: state.eventsByThread[opts.threadId] ?? [],
    })),
    listCoworkerAttachments: vi.fn(async () => ({ attachments: [] })),
    createThread: vi.fn(async (opts?: { title?: string; taskId?: string; proposalId?: string }) => ({
      thread: {
        id: 'thread-new',
        coworkerKey: 'gm' as const,
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-new',
        title: opts?.title ?? 'New thread',
        pinnedAt: null,
        taskId: opts?.taskId ?? null,
        proposalId: opts?.proposalId ?? null,
        archivedAt: null,
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
    })),
    updateThread: vi.fn(async (opts: { threadId: string; pinned?: boolean }) => ({
      thread: {
        id: opts.threadId,
        coworkerKey: 'gm' as const,
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-updated',
        title: 'Updated thread',
        pinnedAt: opts.pinned ? '2026-12-27T09:00:00Z' : null,
        taskId: null,
        proposalId: null,
        archivedAt: null,
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
    })),
    streamMessage: vi.fn(async function* () {
      yield {
        type: 'agent.message' as const,
        sessionId: 'sess-new',
        messageId: 'm-1',
        role: 'assistant' as const,
        text: 'Vy reply',
      };
      yield {
        type: 'session.status_idle' as const,
        sessionId: 'sess-new',
      };
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return (input: unknown) => {
            if (path[0] === 'tasks' && path[1] === 'create') {
              return Promise.resolve({ taskId: 'task-created-1', input });
            }
            return Promise.resolve({});
          };
        }
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'vy' && path[1] === 'activity' && path[2] === 'detail') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    subjectType: 'task',
                    subjectId: 't1',
                    title: 'Task 1',
                    description: 'Chi tiet cong viec 1',
                    lifecycleStatus: 'working',
                    coworkerKey: 'gm',
                    coworkerName: 'Vy',
                    dueAt: null,
                    createdAt: '2026-12-17T08:00:00Z',
                    updatedAt: '2026-12-17T08:00:00Z',
                    taskId: 't1',
                    taskStatus: 'in_progress',
                    proposalId: null,
                    linkedThreadId: null,
                    deepLink: '/tasks/t1',
                    steps: [
                      {
                        id: 's1',
                        stepOrder: 1,
                        kind: 'started',
                        status: 'done',
                        coworkerKey: 'gm',
                        coworkerName: 'Vy',
                        actorType: 'user',
                        summary: 'Task 1',
                        occurredAt: '2026-12-17T08:00:00Z',
                        source: 'step',
                      },
                    ],
                    embeddedProposal: null,
                    externalMcpProposal: null,
                    sourceRecords: [{ id: 't1', label: 'Task 1', kind: 'task', href: '/tasks/t1' }],
                  }),
              };
            }
            if (path[0] === 'me' && path[1] === 'get') {
              return {
                queryKey: path,
                queryFn: () =>
                  state.holdMePending
                    ? new Promise(() => {})
                    : Promise.resolve({
                        displayName: 'Lan',
                        orgs: [{ slug: 'test-org', orgId: 'org-1', name: 'Test Org', ...(state.orgRole ? { role: state.orgRole } : {}) }],
                      }),
              };
            }
            if (path[0] === 'today' && path[1] === 'list') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    items: state.todayItems,
                    coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
                    dropped: 0,
                    truncated: 0,
                    failed: 0,
                  }),
              };
            }
            if (path[0] === 'ai' && path[1] === 'meter') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    aiOn: state.aiOn,
                    percent: state.aiOn ? 25 : null,
                    state: state.aiOn ? 'ok' : 'none',
                    scope: state.aiOn ? 'org' : null,
                    resetAt: '2026-12-31T00:00:00Z',
                  }),
              };
            }
            if (path[0] === 'chart' && path[1] === 'get') {
              return { queryKey: path, queryFn: () => Promise.resolve({ agents: [] }) };
            }
            if (path[0] === 'chart' && path[1] === 'templates') {
              return { queryKey: path, queryFn: () => Promise.resolve([]) };
            }
            if (path[0] === 'tasks' && path[1] === 'list') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve([
                    { id: 't1', title: 'Task 1', status: 'in_progress', createdAt: '2026-12-17T08:00:00Z' },
                    { id: 't2', title: 'Task 2', status: 'todo', createdAt: '2026-12-17T09:00:00Z' },
                  ]),
              };
            }
            if (path[0] === 'inbox' && path[1] === 'list') {
              return {
                queryKey: path,
                queryFn: () => Promise.resolve(state.pendingInbox),
              };
            }
            return { queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchStreamTicket: vi.fn(async () => 'ticket'),
  };
});

// Install a scoped DOM with `oninput` before loading react-dom/client so React 19 tracks input/change events.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyWorkspacePage, resolveVyWorkspaceLayout } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { clearShellChromeCache, setVyBriefCollapsed } = await import('../src/lib/shell-cache.ts');
const { WORKSPACE_COMPOSER_MAX_HEIGHT_PX } = await import('../src/components/vy-chat-attachments.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('VyWorkspacePage', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.canUseVy = true;
    state.orgRole = undefined;
    state.aiOn = true;
    state.holdMePending = false;
    state.mcpEnabled = true;
    state.todayItems = [];
    state.pendingInbox = [];
    state.threads = [];
    state.eventsByThread = {};
    clearShellChromeCache();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    clearShellChromeCache();
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountPage(locale: 'vi' | 'en' = 'vi', viewportWidth = 1440): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    (globalThis.window as unknown as { innerWidth: number }).innerWidth = viewportWidth;
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <VyWorkspacePage />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
    });
    for (let i = 0; i < 30; i += 1) {
      const chatSettled = state.canUseVy
        ? container.querySelector('textarea') !== null
        : container.querySelector('[data-testid="coworker-chat-status"]') !== null;
      const tasksSettled =
        viewportWidth < 1024
          ? container.querySelector('[data-testid="vy-mobile-rail-trigger"]') !== null
          : (container.textContent || '').includes('Task 1');
      if (chatSettled && tasksSettled) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    return container;
  }

  it('renders Duet brief card, upgraded Tasks rail, and prompt composer in Vietnamese without filler copy', async () => {
    const container = await mountPage('vi');
    const text = container.textContent || '';

    expect(container.querySelector('[data-testid="vy-today-brief-card"]')).not.toBeNull();
    expect(text).toContain('Lan');
    expect(text).toContain('Bảng chi tiết');
    expect(text).not.toContain('Vy (AI-Native Workspace) đang hoạt động.');

    // Check that we have a textarea for input
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.getAttribute('placeholder')).toContain('Nhập câu hỏi cho Vy');

    expect(text).toContain('Công việc & Hoạt động');
    expect(container.querySelector('[data-testid="vy-rail-filter-tabs"]')).not.toBeNull();
    expect(text).toContain('Tất cả');
    expect(text).toContain('Cần bạn');
    expect(text).toContain('Gợi ý');
    expect(text).toContain('Hoàn thành');

    expect(text).not.toContain('Ask Ly');
    expect(text).not.toContain('Hỏi Ly');
    expect(text).not.toContain('Ask Uy');
    expect(text).not.toContain('Hỏi Uy');
    expect(text).not.toContain('Ask Dy');
    expect(text).not.toContain('Hỏi Dy');
    expect(text).not.toContain('My');
    expect(text).not.toContain('Ty');
  });

  it('renders in English when locale is en without filler copy', async () => {
    const container = await mountPage('en');
    const text = container.textContent || '';

    expect(container.querySelector('[data-testid="vy-today-brief-card"]')).not.toBeNull();
    expect(text).toContain('Detailed dashboard');
    expect(text).not.toContain('Vy (AI-Native Workspace) is active.');
    expect(text).toContain('Tasks & Activity');

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.getAttribute('placeholder')).toContain('Ask Vy anything');
  });

  it('gates AI chat while keeping Left Sidebar shortcuts, Today strip, and Tasks rail deterministic when canUseVy is false', async () => {
    state.canUseVy = false;
    state.pendingInbox = [{ id: 'p1' }, { id: 'p2' }];
    const container = await mountPage('vi');
    const text = container.textContent || '';

    expect(text).toContain('Vai trò của bạn chưa được bật quyền làm việc với Vy');
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('[data-testid="vy-left-sidebar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-search"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-new-thread"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="vy-sidebar-shortcut-inbox"]')?.getAttribute('href')).toBe('/test-org/inbox');
    expect(container.querySelector('[data-testid="vy-sidebar-inbox-badge"]')?.textContent?.trim()).toBe('2');
    expect(container.querySelector('[data-testid="vy-sidebar-shortcut-routines"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-shortcut-agents"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-shortcut-connections"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-channels"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-create-channel"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-create-channel-empty"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-sidebar-active-channel-chip"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-today-brief-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-tasks-rail"]')).not.toBeNull();
    expect(text).toContain('Task 1');
  });

  it('renders tasks grouped into Duet rail sections', async () => {
    const container = await mountPage('vi');
    const text = container.textContent || '';

    expect(text).toContain('Task 1');
    expect(text).toContain('Task 2');
    expect(container.querySelector('[data-testid="vy-rail-section-inProgress"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-rail-section-important"]')).not.toBeNull();
  });

  it('renders full-height workspace layout with starter prompt chips when thread is empty (#10720)', async () => {
    const container = await mountPage('vi');
    const page = container.querySelector('[data-testid="vy-workspace-page"]');
    expect(page).not.toBeNull();
    expect(page?.getAttribute('class')).toContain('h-[calc(100dvh-var(--shell-topbar-h))]');
    expect(page?.getAttribute('class')?.split(/\s+/)).toContain('relative');

    const panel = container.querySelector('[data-testid="coworker-chat-panel"]');
    expect(panel?.getAttribute('data-layout')).toBe('workspace');

    const starters = container.querySelector('[data-testid="vy-workspace-starter-prompts"]');
    expect(starters).not.toBeNull();
    const chipButtons = starters?.querySelectorAll('button') ?? [];
    expect(chipButtons.length).toBeGreaterThanOrEqual(2);
    expect(chipButtons.length).toBeLessThanOrEqual(3);
  });

  it('unlocks DOS Claw Vy chat while keeping Today Brief deterministic when legacy aiMeter.aiOn is false (#11002)', async () => {
    state.aiOn = false;
    state.todayItems = [
      {
        id: 'today-1',
        app: 'finance',
        kind: 'proposal',
        href: '/inbox',
        title: { key: 'finance.proposals' },
      },
    ];
    const container = await mountPage('vi');

    expect(container.querySelector('[data-testid="vy-today-brief-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-brief-ai-host"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-brief-summary"]')).not.toBeNull();

    const panel = container.querySelector('[data-testid="coworker-chat-panel"]');
    expect(panel?.getAttribute('data-chat-status')).toBe('ready');
    expect(container.querySelector('[data-testid="coworker-chat-status"]')).toBeNull();
    expect(container.querySelector('[data-testid="coworker-chat-input"]')).not.toBeNull();
  });

  it('renders Tasks & Activity filter tabs without ellipsis truncation and with mobile 44px touch targets (#12954)', async () => {
    const container = await mountPage('en');
    const tablist = container.querySelector('[data-testid="vy-rail-filter-tabs"]');
    expect(tablist).not.toBeNull();
    const tablistClass = tablist?.getAttribute('class') ?? '';
    expect(tablistClass).toContain('flex-wrap');
    expect(tablistClass).not.toContain('grid-cols-4');

    const tabs = tablist?.querySelectorAll('[role="tab"]') ?? [];
    expect(tabs.length).toBe(4);
    for (const tab of tabs) {
      const tabClass = tab.getAttribute('class') ?? '';
      expect(tabClass).toContain('whitespace-nowrap');
      expect(tabClass).toContain('max-md:min-h-11');
      expect(tabClass).not.toContain('truncate');
    }
    const labels = Array.from(tabs).map((tab) => tab.textContent?.trim());
    expect(labels).toEqual(['All', 'Needs you', 'Suggested', 'Completed']);
  });

  it('defaults Today Brief to collapsed, supports 1-click expand/collapse with desktop height cap, and auto-collapses unpinned brief on chat engagement (#13266)', async () => {
    state.todayItems = [
      {
        id: 'today-1',
        app: 'finance',
        kind: 'proposal',
        href: '/inbox',
        title: { key: 'finance.proposals' },
      },
    ];
    const container = await mountPage('vi');

    const briefCard = container.querySelector('[data-testid="vy-today-brief-card"]')!;
    const toggleBtn = container.querySelector('[data-testid="vy-brief-toggle"]')!;
    expect(briefCard.getAttribute('data-collapsed')).toBe('true');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(briefCard.getAttribute('class')).not.toContain('lg:max-h-none');

    // 1-click expand opens brief with capped desktop height and pins it open while chatting.
    await act(async () => {
      clickNode(toggleBtn);
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('false');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(briefCard.getAttribute('class')).toContain('max-h-[28vh]');
    expect(briefCard.getAttribute('class')).toContain('overflow-y-auto');
    expect(briefCard.getAttribute('class')).not.toContain('lg:max-h-none');

    // Focusing composer while pinned open must not yank the brief closed.
    const textarea = container.querySelector('[data-testid="coworker-chat-input"]')!;
    await act(async () => {
      textarea.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: false });
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('false');

    // 1-click collapse closes it again.
    await act(async () => {
      clickNode(toggleBtn);
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('true');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // If brief was previously left expanded (unpinned in this session), focusing the composer auto-collapses it.
    await act(async () => {
      setVyBriefCollapsed(false);
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('false');
    await act(async () => {
      textarea.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: false });
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('true');
  });

  it('moves threads into collapsible Left Vy Sidebar with shortcuts, pinning, search, and pure center stream (#13277)', async () => {
    state.pendingInbox = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
    state.threads = [
      {
        id: 'thread-1',
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-1',
        title: 'Doanh thu Q4',
        archivedAt: null,
        createdAt: '2026-12-27T08:00:00Z',
        updatedAt: '2026-12-27T08:00:00Z',
      },
      {
        id: 'thread-2',
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-2',
        title: 'Chi phi van hanh',
        archivedAt: null,
        createdAt: '2026-12-27T08:05:00Z',
        updatedAt: '2026-12-27T08:05:00Z',
      },
    ];
    state.eventsByThread = {
      'thread-1': [
        {
          type: 'agent.message',
          sessionId: 'sess-1',
          messageId: 'm-t1',
          role: 'coworker',
          text: 'Bao cao Q4 san sang',
        },
      ],
      'thread-2': [
        {
          type: 'agent.message',
          sessionId: 'sess-2',
          messageId: 'm-t2',
          role: 'coworker',
          text: 'Chi phi thang 12 da tong hop',
        },
      ],
    };

    const container = await mountPage('vi');
    for (let i = 0; i < 30; i += 1) {
      if (
        container.querySelector('[data-testid="vy-sidebar-thread-thread-1"]') !== null &&
        (container.textContent || '').includes('Bao cao Q4 san sang')
      ) {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }

    // Default state with active threads is collapsed slim Today strip.
    const briefCard = container.querySelector('[data-testid="vy-today-brief-card"]')!;
    expect(briefCard.getAttribute('data-collapsed')).toBe('true');
    expect(briefCard.getAttribute('data-variant')).toBe('strip');

    // Zero inline thread pills stacked inside center chat header.
    expect(container.querySelector('[data-testid="coworker-chat-thread-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="coworker-chat-threads"]')).toBeNull();

    // Pure center stream uses max-w-3xl without boxed outer border on the scroll log.
    const messagesLog = container.querySelector('[data-testid="coworker-chat-messages"]')!;
    expect(messagesLog.getAttribute('class')).not.toContain('border-border');
    const streamCol = container.querySelector('[data-testid="coworker-chat-stream"]')!;
    expect(streamCol.getAttribute('class')).toContain('max-w-3xl');

    // Left Vy Sidebar (Option B) houses top search + "+ New conversation", 2 daily shortcuts with no redundant heading, divider, and threads.
    const sidebar = container.querySelector('[data-testid="vy-left-sidebar"]')!;
    expect(sidebar).not.toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-search"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-new-thread"]')).not.toBeNull();
    const shortcutsNav = sidebar.querySelector('[data-testid="vy-sidebar-shortcuts"]')!;
    expect(shortcutsNav.getAttribute('aria-label')).toBe('Lối tắt');
    expect(shortcutsNav.querySelector('p')).toBeNull();
    expect(shortcutsNav.textContent).not.toContain('Lối tắt');
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-inbox"]')?.getAttribute('href')).toBe('/test-org/inbox');
    expect(sidebar.querySelector('[data-testid="vy-sidebar-inbox-badge"]')?.textContent?.trim()).toBe('3');
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-routines"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-agents"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-connections"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-channels"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-create-channel"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-create-channel-empty"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-active-channel-chip"]')).toBeNull();
    expect(sidebar.querySelector('hr')).not.toBeNull();

    const t1Btn = sidebar.querySelector('[data-testid="vy-sidebar-thread-thread-1"]')!;
    const t2Btn = sidebar.querySelector('[data-testid="vy-sidebar-thread-thread-2"]')!;
    expect(t1Btn.getAttribute('aria-current')).toBe('true');
    expect(t1Btn.getAttribute('class')).toContain('max-md:min-h-11');

    // Selecting thread-2 in Left Sidebar switches the center stream to thread-2 history.
    await act(async () => {
      clickNode(t2Btn);
    });
    for (let i = 0; i < 30; i += 1) {
      if ((container.textContent || '').includes('Chi phi thang 12 da tong hop')) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(t2Btn.getAttribute('aria-current')).toBe('true');
    expect(container.textContent || '').toContain('Chi phi thang 12 da tong hop');

    // Pinning thread-2 moves it into the Pinned section.
    const pinBtn = sidebar.querySelector('[data-testid="vy-sidebar-pin-thread-2"]')!;
    await act(async () => {
      clickNode(pinBtn);
    });
    const pinnedSection = sidebar.querySelector('[data-testid="vy-sidebar-pinned"]');
    expect(pinnedSection).not.toBeNull();
    expect(pinnedSection?.querySelector('[data-testid="vy-sidebar-thread-thread-2"]')).not.toBeNull();

    // Search filters visible threads in sidebar.
    const searchInput = sidebar.querySelector('[data-testid="vy-sidebar-search"]')!;
    await act(async () => {
      typeInput(searchInput, 'Doanh thu');
    });
    expect(sidebar.querySelector('[data-testid="vy-sidebar-thread-thread-1"]')).not.toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-thread-thread-2"]')).toBeNull();
    await act(async () => {
      typeInput(searchInput, '');
    });

    // Clicking "+ New conversation" clears center stream to starter prompt state.
    await act(async () => {
      clickNode(sidebar.querySelector('[data-testid="vy-sidebar-new-thread"]')!);
    });
    expect(container.querySelector('[data-testid="coworker-chat-empty"]')).not.toBeNull();

    // Desktop Left Sidebar has no collapse toggle and exposes a bounded resize handle (#14472).
    expect(sidebar.querySelector('[data-testid="vy-left-sidebar-collapse"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-left-sidebar-expand"]')).toBeNull();
    const vyResizeHandle = sidebar.querySelector('[data-testid="sidebar-resize-handle-vy-threads"]');
    expect(vyResizeHandle).not.toBeNull();
    expect(vyResizeHandle?.getAttribute('role')).toBe('separator');
    expect(vyResizeHandle?.getAttribute('aria-valuemin')).toBe('200');
    expect(Number(vyResizeHandle?.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(360);

    // User's persisted expanded brief choice survives remount even when active threads exist.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-brief-toggle"]')!);
    });
    expect(briefCard.getAttribute('data-collapsed')).toBe('false');
    await domHarness.teardownScopedDom();
    const remounted = await mountPage('vi');
    for (let i = 0; i < 30; i += 1) {
      if (remounted.querySelector('[data-testid="vy-sidebar-thread-thread-1"]') !== null) break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(remounted.querySelector('[data-testid="vy-today-brief-card"]')?.getAttribute('data-collapsed')).toBe('false');
    expect(
      remounted
        .querySelector('[data-testid="vy-sidebar-pinned"]')
        ?.querySelector('[data-testid="vy-sidebar-thread-thread-2"]'),
    ).not.toBeNull();
  });

  it('resolves responsive 3-column layout at 1440px, 1280px, 1024-1279px auto-collapse, and 375px mobile (#13277)', async () => {
    // 1440px & 1280px wide desktop: both sidebars stay open together.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1440,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
      }),
    ).toEqual({ mode: 'wide-desktop', showDesktopLeft: true, showDesktopRight: true });

    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1280,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
        appRailCollapsed: true,
      }),
    ).toEqual({ mode: 'wide-desktop', showDesktopLeft: true, showDesktopRight: true });

    // 1280px with expanded AppRail (200px) leaves only 484px if both rails stay open, so it falls back to compact-desktop.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1280,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
        appRailCollapsed: false,
      }),
    ).toEqual({ mode: 'compact-desktop', showDesktopLeft: false, showDesktopRight: true });

    // 1440px with expanded AppRail (200px) still leaves 644px >= 520px for center, so both rails stay open.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1440,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
        appRailCollapsed: false,
      }),
    ).toEqual({ mode: 'wide-desktop', showDesktopLeft: true, showDesktopRight: true });

    // 1024-1279px compact desktop: auto-collapses left sidebar when right rail is open so center stays >= 520px.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1150,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
      }),
    ).toEqual({ mode: 'compact-desktop', showDesktopLeft: false, showDesktopRight: true });

    // Switching preferred side on compact desktop opens left sidebar and auto-collapses right rail.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1150,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'left',
      }),
    ).toEqual({ mode: 'compact-desktop', showDesktopLeft: true, showDesktopRight: false });

    // Closing the active panel on compact desktop keeps both panels closed instead of popping open the opposite side.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 1150,
        leftPrefOpen: true,
        rightPrefOpen: false,
        compactPreferredSide: null,
      }),
    ).toEqual({ mode: 'compact-desktop', showDesktopLeft: false, showDesktopRight: false });

    // 375px mobile: single-column chat with slide-over sheets and >= 44px touch targets; no desktop expand buttons leak onto mobile.
    expect(
      resolveVyWorkspaceLayout({
        viewportWidth: 375,
        leftPrefOpen: true,
        rightPrefOpen: true,
        compactPreferredSide: 'right',
      }),
    ).toEqual({ mode: 'mobile', showDesktopLeft: false, showDesktopRight: false });

    const mobileContainer = await mountPage('vi', 375);
    const mobileLeftTrigger = mobileContainer.querySelector('[data-testid="vy-mobile-sidebar-trigger"]')!;
    const mobileRightTrigger = mobileContainer.querySelector('[data-testid="vy-mobile-rail-trigger"]')!;
    expect(mobileLeftTrigger).not.toBeNull();
    expect(mobileRightTrigger).not.toBeNull();
    expect(mobileLeftTrigger.getAttribute('class')).toContain('max-md:min-h-11');
    expect(mobileRightTrigger.getAttribute('class')).toContain('max-md:min-h-11');
    expect(mobileContainer.querySelector('[data-testid="vy-left-sidebar"]')).toBeNull();
    expect(mobileContainer.querySelector('[data-testid="vy-left-sidebar-expand"]')).toBeNull();
    expect(mobileContainer.querySelector('[data-testid="vy-right-panel-expand"]')).toBeNull();

    // Compact desktop (1180px) defaults to right rail open with a conversations switcher to reach the left sidebar (#14472).
    const compactContainer = await mountPage('vi', 1180);
    expect(compactContainer.querySelector('[data-testid="vy-left-sidebar"]')).toBeNull();
    const compactSwitchBtn = compactContainer.querySelector('[data-testid="vy-compact-conversations-btn"]');
    expect(compactSwitchBtn).not.toBeNull();
    // WCAG 2.5.3 Label in Name (#14507): expose visible text directly without a mismatched aria-label override.
    expect(compactSwitchBtn!.getAttribute('aria-label')).toBeNull();
    expect(compactSwitchBtn!.getAttribute('aria-labelledby')).toBeNull();
    expect(compactSwitchBtn!.textContent?.trim()).toBe('Hội thoại');
    expect(compactSwitchBtn!.querySelector('[data-slot="nav-icon"]')?.getAttribute('aria-hidden')).toBe('true');
    await act(async () => {
      clickNode(compactSwitchBtn!);
    });
    expect(compactContainer.querySelector('[data-testid="vy-left-sidebar"]')).not.toBeNull();
  });

  it('renders Option B simplified sidebar order with top search and only 2 daily shortcuts even when empty (#13950)', async () => {
    state.mcpEnabled = true;
    const container = await mountPage('vi');
    const sidebar = container.querySelector('[data-testid="vy-left-sidebar"]')!;
    expect(sidebar).not.toBeNull();

    // Order: collapse header -> search -> new thread -> shortcuts (inbox + routines only) -> divider -> recent threads.
    const testIds = sidebar
      .querySelectorAll('[data-testid]')
      .map((el) => el.getAttribute('data-testid'));
    const idxSearch = testIds.indexOf('vy-sidebar-search');
    const idxNewThread = testIds.indexOf('vy-sidebar-new-thread');
    const idxShortcuts = testIds.indexOf('vy-sidebar-shortcuts');
    const idxInbox = testIds.indexOf('vy-sidebar-shortcut-inbox');
    const idxRoutines = testIds.indexOf('vy-sidebar-shortcut-routines');
    const idxRecent = testIds.indexOf('vy-sidebar-recent');
    expect(idxSearch).toBeGreaterThanOrEqual(0);
    expect(idxSearch).toBeLessThan(idxNewThread);
    expect(idxNewThread).toBeLessThan(idxShortcuts);
    expect(idxShortcuts).toBeLessThan(idxInbox);
    expect(idxInbox).toBeLessThan(idxRoutines);
    expect(idxRoutines).toBeLessThan(idxRecent);

    const shortcutsNav = sidebar.querySelector('[data-testid="vy-sidebar-shortcuts"]')!;
    expect(shortcutsNav.querySelector('p')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-agents"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-shortcut-connections"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-channels"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-create-channel"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-create-channel-empty"]')).toBeNull();
    expect(sidebar.querySelector('[data-testid="vy-sidebar-active-channel-chip"]')).toBeNull();
    expect(sidebar.querySelector('hr')).not.toBeNull();
  });

  it('starts workspace composer as a slim 1-row pill, auto-grows with multiline input up to cap, and resets on send (#13266, #13277)', async () => {
    const container = await mountPage('vi');

    const form = container.querySelector('[data-testid="coworker-chat-form"]')!;
    expect(form.getAttribute('class')).toContain('rounded-3xl');

    const composerRow = container.querySelector('[data-testid="coworker-chat-composer-row"]');
    expect(composerRow).not.toBeNull();

    const textarea = container.querySelector('[data-testid="coworker-chat-input"]')!;
    expect(textarea.getAttribute('rows')).toBe('1');
    expect(textarea.getAttribute('class')).toContain('min-h-11');
    expect(textarea.getAttribute('class')).toContain('field-sizing-fixed');
    expect(textarea.style['height']).toBe('');

    // Multiline input grows textarea smoothly to scrollHeight.
    textarea.scrollHeight = 112;
    await act(async () => {
      typeInput(textarea, 'Dong 1\nDong 2\nDong 3');
    });
    expect(textarea.style['height']).toBe('112px');
    expect(textarea.style['overflowY']).toBe('hidden');

    // Shift+Enter does not submit the message.
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        shiftKey: true,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(textarea.value).toBe('Dong 1\nDong 2\nDong 3');

    // Exceeding max height clamps to WORKSPACE_COMPOSER_MAX_HEIGHT_PX with internal vertical scroll.
    textarea.scrollHeight = 260;
    await act(async () => {
      typeInput(textarea, 'Dong 1\nDong 2\nDong 3\nDong 4\nDong 5\nDong 6\nDong 7\nDong 8');
    });
    expect(textarea.style['height']).toBe(`${WORKSPACE_COMPOSER_MAX_HEIGHT_PX}px`);
    expect(textarea.style['overflowY']).toBe('auto');

    // Pressing Enter submits and resets composer height cleanly back to 1 row.
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    for (let i = 0; i < 15; i += 1) {
      if (textarea.value === '' && textarea.style['height'] === '') break;
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(textarea.value).toBe('');
    expect(textarea.style['height']).toBe('');
    expect(textarea.style['overflowY']).toBe('hidden');

    // Every flex ancestor up to coworker-chat-messages has min-h-0 so transcript gets remaining height cleanly.
    const messages = container.querySelector('[data-testid="coworker-chat-messages"]')!;
    expect(messages.getAttribute('class')?.split(/\s+/)).toContain('relative');
    expect(messages.getAttribute('class')).toContain('min-h-0');
    expect(messages.getAttribute('class')).toContain('flex-1');
  });

  it('keeps VyTodayBriefCard and VyTasksRail in skeleton state while me.get is pending instead of flashing Day-1 empty (#13280)', async () => {
    state.holdMePending = true;
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="vy-brief-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-brief-day1"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-rail-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-workspace-chat-skeleton"]')).not.toBeNull();
  });

  it('swaps right rail into Mode B VyActivityDrawer on task click and supports inline quick-create (#13279)', async () => {
    const container = await mountPage('vi');

    // Quick-create button opens inline form and creates a task without leaving workspace.
    const quickTrigger = container.querySelector('[data-testid="vy-rail-quick-create-trigger"]')!;
    expect(quickTrigger).not.toBeNull();
    await act(async () => {
      clickNode(quickTrigger);
    });
    const quickInput = container.querySelector('[data-testid="vy-rail-quick-create-input"]')!;
    expect(quickInput).not.toBeNull();
    await act(async () => {
      typeInput(quickInput, 'Doi chieu cong no nha cung cap');
    });
    await act(async () => {
      container.querySelector('[data-testid="vy-rail-quick-create-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });

    // Clicking Task 1 swaps Mode A (VyTasksRail) -> Mode B (VyActivityDrawer) without blocking center chat.
    const taskButton = container.querySelector('[data-vy-rail-item-id="t1"]')!;
    expect(taskButton).not.toBeNull();
    await act(async () => {
      clickNode(taskButton);
    });
    for (let i = 0; i < 15; i += 1) {
      if (container.querySelector('[data-testid="vy-activity-drawer"]') !== null && (container.textContent || '').includes('Chi tiet cong viec 1')) {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(container.querySelector('[data-testid="vy-activity-drawer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-tasks-rail"]')).toBeNull();
    expect(container.querySelector('[data-testid="coworker-chat-input"]')).not.toBeNull();

    // Clicking < Back returns cleanly to Mode A (VyTasksRail).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-activity-drawer-back"]')!);
    });
    expect(container.querySelector('[data-testid="vy-tasks-rail"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-activity-drawer"]')).toBeNull();
  });

  it('shows the tool trace and opens the lifecycle drawer from a task chip in the chat (#13586)', async () => {
    const taskId = '01950000-0000-7000-8000-0000000000aa';
    state.orgRole = 'member';
    state.threads = [
      {
        id: 'th-1',
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-1',
        title: 'Thread 1',
        archivedAt: null,
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
    ];
    state.eventsByThread = {
      'th-1': [
        {
          type: 'agent.tool_result',
          sessionId: 'sess-1',
          toolCallId: 'c1',
          tool: 'tasks.create',
          status: 'ok',
          missingConnector: 'google_calendar',
          refs: [{ type: 'task', id: taskId }],
        },
        {
          type: 'agent.tool_result',
          sessionId: 'sess-1',
          toolCallId: 'c2',
          tool: 'org.read',
          status: 'error',
          missingConnector: 'ludy_mcp',
        },
        { type: 'agent.message', sessionId: 'sess-1', messageId: 'a1', role: 'coworker', text: 'Da tao viec.' },
      ],
    };
    const container = await mountPage('vi');
    const settle = async (selector: string) => {
      for (let i = 0; i < 30 && container.querySelector(selector) === null; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      return container.querySelector(selector);
    };

    const toggle = await settle('[data-testid="vy-tool-trace-toggle"]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(toggle!);
    });
    expect(container.querySelector('[data-testid="vy-tool-trace-toggle"]')?.getAttribute('aria-expanded')).toBe('true');
    const connectCards = container.querySelectorAll('[data-testid="vy-connect-card"]');
    expect(connectCards).toHaveLength(1);
    expect(connectCards[0]?.getAttribute('data-connector')).toBe('google_calendar');

    const chip = container.querySelector('[data-testid="vy-entity-chip"]')!;
    expect(chip.getAttribute('data-vy-entity-ref')).toBe(`task:${taskId}`);
    await act(async () => {
      clickNode(chip);
    });
    expect(await settle('[data-testid="vy-activity-drawer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-tasks-rail"]')).toBeNull();
    expect(container.querySelector('[data-testid="coworker-chat-input"]')).not.toBeNull();
  });

  it('hides personal connect cards for a viewer or when role is still loading (#13586)', async () => {
    state.threads = [
      {
        id: 'th-1',
        coworkerKey: 'gm',
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-1',
        title: 'Thread 1',
        archivedAt: null,
        createdAt: '2026-12-27T00:00:00Z',
        updatedAt: '2026-12-27T00:00:00Z',
      },
    ];
    state.eventsByThread = {
      'th-1': [
        {
          type: 'agent.tool_result',
          sessionId: 'sess-1',
          toolCallId: 'c1',
          tool: 'mail.search',
          status: 'error',
          missingConnector: 'gmail',
        },
        {
          type: 'agent.tool_result',
          sessionId: 'sess-1',
          toolCallId: 'c2',
          tool: 'calendar.list',
          status: 'error',
          missingConnector: 'google_calendar',
        },
        { type: 'agent.message', sessionId: 'sess-1', messageId: 'a1', role: 'coworker', text: 'Chua ket noi.' },
      ],
    };
    for (const role of ['viewer', undefined] as const) {
      state.qc.clear();
      state.orgRole = role;
      const container = await mountPage('vi');
      for (let i = 0; i < 30 && container.querySelector('[data-testid="vy-tool-trace-toggle"]') === null; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(container.querySelector('[data-testid="vy-tool-trace-toggle"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="vy-connect-card"]')).toBeNull();
      await domHarness.teardownScopedDom();
    }
  });
});
