// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  canUseVy: true,
}));

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'test-org' }),
}));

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
              return { queryKey: path, queryFn: () => Promise.resolve({ orgs: [{ slug: 'test-org', orgId: 'org-1' }] }) };
            }
            if (path[0] === 'ai' && path[1] === 'meter') {
              return { queryKey: path, queryFn: () => Promise.resolve({ spent: '0', limit: '1000' }) };
            }
            if (path[0] === 'tasks' && path[1] === 'list') {
              return { 
                queryKey: path, 
                queryFn: () => Promise.resolve([
                  { id: 't1', title: 'Task 1', status: 'in_progress', createdAt: '2026-12-17T08:00:00Z' },
                  { id: 't2', title: 'Task 2', status: 'todo', createdAt: '2026-12-17T09:00:00Z' }
                ]) 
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { IntlProvider } = await import('use-intl');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

describe('VyWorkspacePage', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.canUseVy = true;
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
        <IntlProvider locale={locale} messages={locale === 'en' ? enMessages : viMessages} timeZone="Asia/Ho_Chi_Minh" now={new Date('2026-12-17T00:00:00Z')}>
          <VyWorkspacePage />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await Promise.resolve();
    });
    return container;
  }

  it('renders key landmarks, Tasks rail, and prompt composer in Vietnamese', async () => {
    const container = await mountPage('vi');
    const text = container.textContent || '';
    
    expect(text).toContain('Không gian làm việc Vy');
    expect(text).toContain('Vy (AI-Native Workspace) đang hoạt động.');
    
    // Check that we have a textarea for input
    const textarea = container.querySelector('textarea') as unknown as { getAttribute: (attr: string) => string | null };
    expect(textarea).not.toBeNull();
    expect(textarea.getAttribute('placeholder')).toContain('Nhập câu hỏi cho Vy');

    expect(text).toContain('Công việc & Hoạt động');
    
    expect(text).not.toContain('Ask Ly');
    expect(text).not.toContain('Hỏi Ly');
    expect(text).not.toContain('Ask Uy');
    expect(text).not.toContain('Hỏi Uy');
    expect(text).not.toContain('Ask Dy');
    expect(text).not.toContain('Hỏi Dy');
    expect(text).not.toContain('My');
    expect(text).not.toContain('Ty');
  });

  it('renders in English when locale is en', async () => {
    const container = await mountPage('en');
    const text = container.textContent || '';
    
    expect(text).toContain('Vy Workspace');
    expect(text).toContain('Vy (AI-Native Workspace) is active.');
    expect(text).toContain('Tasks & Activity');
    
    const textarea = container.querySelector('textarea') as unknown as { getAttribute: (attr: string) => string | null };
    expect(textarea).not.toBeNull();
    expect(textarea.getAttribute('placeholder')).toContain('Ask Vy a question');
  });

  it('gates AI correctly when canUseVy is false', async () => {
    state.canUseVy = false;
    const container = await mountPage('vi');
    const text = container.textContent || '';
    
    // Check for AI Off state text
    expect(text).toContain('Ludy AI đã bị tắt');
  });

  it('renders tasks and maps status correctly', async () => {
    const container = await mountPage('vi');
    const text = container.textContent || '';
    
    expect(text).toContain('Task 1');
    expect(text).toContain('Task 2');
    // Task 1 (in_progress) should map to inProgress and show the corresponding badge text (Đang làm or equivalent)
    expect(text).toContain('Đang làm'); 
    // Task 2 (todo) should map to needsInput and show Cần ý kiến (or equivalent)
    expect(text).toContain('Cần ý kiến');
  });
});
