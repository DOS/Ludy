// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  canUseVy: true,
  aiOn: true,
  todayItems: [] as import('@ludy/kernel-contract').TodayItem[],
}));

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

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
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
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
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'me' && path[1] === 'get') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    displayName: 'Lan',
                    orgs: [{ slug: 'test-org', orgId: 'org-1', name: 'Test Org' }],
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
  };
});

// Install a scoped DOM with `oninput` before loading react-dom/client so React 19 tracks input/change events.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

describe('VyWorkspacePage', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.canUseVy = true;
    state.aiOn = true;
    state.todayItems = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountPage(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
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
      const tasksSettled = (container.textContent || '').includes('Task 1');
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
    expect(text).toContain('Quan trọng');
    expect(text).toContain('Gợi ý');
    expect(text).toContain('Đang làm');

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

  it('gates AI chat while keeping Today Brief and Tasks rail deterministic when canUseVy is false', async () => {
    state.canUseVy = false;
    const container = await mountPage('vi');
    const text = container.textContent || '';

    expect(text).toContain('Vai trò của bạn chưa được bật quyền làm việc với Vy');
    expect(container.querySelector('textarea')).toBeNull();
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
    expect(page?.getAttribute('class')).toContain('md:h-[calc(100dvh-3rem)]');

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
    expect(labels).toEqual(['All', 'Important', 'Suggested', 'In progress']);
  });
});
