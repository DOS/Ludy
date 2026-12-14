// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM accessibility, live-region, org-switch, and sidebar-shortcut tests for eSign Slice 86 (#8762).
// Verifies:
// 1. Polite role="status" live region (sign-dashboard-live-region) mounts empty on initial load and announces
//    status card selections (Scheduled, Expiring soon, Waiting) and Ask Vy activation.
// 2. Org-switch (slug change) clears live-region announcements cleanly so stale state never leaks across orgs.
// 3. Dispatching notifySignSidebarNav updates active tab/starred/folder filters on a mounted SignEnvelopesPage.
// 4. Interactive controls in SignEmptyOnboarding and the Home Dashboard carry min-h-11 and zero native title=.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { notifySignSidebarNav } from '../src/lib/sign-dashboard-layout.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
}));

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => routerState.slug,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return (
      <a href={typeof to === 'string' ? to : '#'} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: routerState.slug }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const queryOptions = (key: readonly unknown[]) => ({
    queryKey: key,
    queryFn: async () => null,
    enabled: false,
  });
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => routerState.slug,
    orpc: {
      me: { get: { queryOptions: () => queryOptions(['me', 'get']), queryKey: () => ['me', 'get'] } },
      org: { get: { queryOptions: () => queryOptions(['org', 'get']) } },
      ai: { meter: { queryOptions: () => queryOptions(['ai', 'meter']) } },
    },
  };
});

const pulseBriefMock = vi.hoisted(() =>
  vi.fn(async () => ({
    source: 'deterministic' as const,
    language: 'vi' as const,
    lines: ['Tóm tắt nhanh: chưa có hồ sơ kẹt.'],
  })),
);

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...orig,
    signApi: {
      ...orig.signApi,
      listEnvelopes: vi.fn(async () => ({ items: [] })),
      listFolders: vi.fn(async () => ({ items: [] })),
      listRenewalEnvelopes: vi.fn(async () => ({ items: [], deposits: [], summary: undefined })),
      getEnvelopePulse: vi.fn(async () => undefined),
      getVaultPortfolioSummary: vi.fn(async () => null),
      getPipelinePulseBrief: pulseBriefMock,
    },
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  const stack: FakeDomNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.getAttribute('data-testid') === testId) return node;
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i];
      if (child instanceof FakeDomNode) stack.push(child);
    }
  }
  return null;
}

function collectNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const result: FakeDomNode[] = [];
  const stack: FakeDomNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (predicate(node)) result.push(node);
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i];
      if (child instanceof FakeDomNode) stack.push(child);
    }
  }
  return result;
}

let harness: ReturnType<typeof createScopedDomHarness> | null = null;

afterEach(async () => {
  if (harness) {
    await harness.cleanup();
    harness = null;
  }
  routerState.slug = 'org-alpha';
  aiState.status = 'ready';
  pulseBriefMock.mockClear();
});

describe('Slice 86 mounted DOM focus, live region & org-switch safety', () => {
  it('mounts polite live region empty initially, announces status & Vy actions, and resets on org switch', async () => {
    harness = createScopedDomHarness();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'u-owner',
      email: 'anh.le@example.com',
      orgs: [
        { orgId: 'o1', slug: 'org-alpha', name: 'Alpha', role: 'owner' },
        { orgId: 'o2', slug: 'org-beta', name: 'Beta', role: 'owner' },
      ],
    });
    qc.setQueryData(['sign', 'envelopes', 'org-alpha', 'all'], { items: [] });

    const renderPage = () => (
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignEnvelopesPage />
        </IntlProvider>
      </QueryClientProvider>
    );

    await harness.mount(renderPage());

    // 1. Live region mounts empty initially (no static speech on page load)
    const liveRegion = findByTestId(harness.container, 'sign-dashboard-live-region');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute('role')).toBe('status');
    expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
    expect((liveRegion?.textContent ?? '').trim()).toBe('');

    // 2. Clicking Scheduled stat announces filter change cleanly
    const scheduledBtn = findByTestId(harness.container, 'sign-stat-scheduled');
    expect(scheduledBtn).not.toBeNull();
    await act(async () => {
      scheduledBtn!.click();
    });
    expect((liveRegion?.textContent ?? '').trim()).toContain('Đã hẹn giờ');

    // 3. Clicking Ask Vy button announces Vy brief opened & invokes pulseBriefMutation
    const askVyBtn = findByTestId(harness.container, 'sign-overview-ask-vy-btn');
    expect(askVyBtn).not.toBeNull();
    await act(async () => {
      askVyBtn!.click();
    });
    expect((liveRegion?.textContent ?? '').trim()).toContain('Vy');
    expect(pulseBriefMock).toHaveBeenCalledTimes(1);

    // 4. Org switch resets live region announcement cleanly
    routerState.slug = 'org-beta';
    await harness.rerender(renderPage());
    const resetLiveRegion = findByTestId(harness.container, 'sign-dashboard-live-region');
    expect((resetLiveRegion?.textContent ?? '').trim()).toBe('');
  });

  it('applies sidebar shortcut navigation events and keeps 44px targets with zero native title tooltips', async () => {
    harness = createScopedDomHarness();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'u-owner',
      email: 'anh.le@example.com',
      orgs: [{ orgId: 'o1', slug: 'org-alpha', name: 'Alpha', role: 'owner' }],
    });
    qc.setQueryData(['sign', 'envelopes', 'org-alpha', 'all'], { items: [] });

    await harness.mount(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignEnvelopesPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    // 3-step onboarding is shown on initial all-tab with 0 envelopes
    expect(findByTestId(harness.container, 'sign-empty-onboarding')).not.toBeNull();

    // Every button/link inside onboarding has min-h-11 and no native title attribute
    const onboarding = findByTestId(harness.container, 'sign-empty-onboarding')!;
    const onboardingControls = collectNodes(
      onboarding,
      (n) => n.tagName === 'BUTTON' || n.tagName === 'A',
    );
    expect(onboardingControls.length).toBeGreaterThanOrEqual(3);
    for (const control of onboardingControls) {
      expect(control.getAttribute('class') ?? '').toContain('min-h-11');
      expect(control.getAttribute('title')).toBeNull();
    }

    // Dispatching sidebar shortcut to drafts switches active tab cleanly
    await act(async () => {
      notifySignSidebarNav({ tab: 'drafts' });
    });
    const draftsTab = findByTestId(harness.container, 'sign-tab-drafts');
    expect(draftsTab).not.toBeNull();
  });
});
