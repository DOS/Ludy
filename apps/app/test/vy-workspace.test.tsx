// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    getCurrentOrg: () => 'test-org',
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

describe('VyWorkspacePage', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountPage(): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={state.qc}>
        {/* @ts-expect-error test bypass */}
        <I18nProvider locale="vi" messages={viMessages} timeZone="Asia/Ho_Chi_Minh" now={new Date('2026-12-17T00:00:00Z')}>
          <VyWorkspacePage />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await Promise.resolve();
    });
    return container;
  }

  it('renders key landmarks, Tasks rail, and prompt composer without forbidden AI coworker names', async () => {
    const container = await mountPage();
    const text = container.textContent || '';
    
    expect(text).toContain('Vy (AI-Native Workspace)');
    
    // Instead of innerHTML, look for the textarea placeholder directly using querySelector
    const textarea = container.querySelector('textarea') as unknown as { getAttribute: (attr: string) => string | null };
    expect(textarea).not.toBeNull();
    expect(textarea.getAttribute('placeholder')).toBe('Hỏi Vy hoặc ra lệnh công việc...');

    expect(text).toContain('Công việc & Hoạt động');
    
    expect(text).not.toContain('Ask Ly');
    expect(text).not.toContain('Hỏi Ly');
    expect(text).not.toContain('Ask Uy');
    expect(text).not.toContain('Hỏi Uy');
    expect(text).not.toContain('Ask Dy');
    expect(text).not.toContain('Hỏi Dy');
  });
});
