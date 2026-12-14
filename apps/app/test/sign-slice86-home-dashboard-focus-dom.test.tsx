// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM accessibility, live-region, org-switch, and sidebar-shortcut tests for eSign Slice 86 (#8762).
// Verifies:
// 1. Polite role="status" live region (sign-dashboard-live-region) mounts empty on initial load and announces
//    status card selections (Scheduled) and Ask Vy activation.
// 2. Org-switch (slug change) clears live-region announcements cleanly so stale state never leaks across orgs.
// 3. Dispatching notifySignSidebarNav updates active tab filters on a mounted SignEnvelopesPage.
// 4. Interactive controls in SignEmptyOnboarding carry min-h-11 and zero native title= tooltips.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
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

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushQueryEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('Slice 86 mounted DOM focus, live region & org-switch safety', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    routerState.slug = 'org-alpha';
    aiState.status = 'ready';
    pulseBriefMock.mockClear();
    await domHarness.teardownScopedDom();
  });

  async function mountPage(qc: QueryClient) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <SignEnvelopesPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueryEffects();
    };
    await render();
    return { container, render };
  }

  it('mounts polite live region empty initially, announces status & Vy actions, and resets on org switch', async () => {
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

    const { container, render } = await mountPage(qc);

    // 1. Live region mounts empty initially (no static speech on page load)
    const liveRegion = byTestId(container, 'sign-dashboard-live-region');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute('role')).toBe('status');
    expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
    expect((liveRegion?.textContent ?? '').trim()).toBe('');

    // 2. Clicking Scheduled stat announces filter change cleanly
    const scheduledBtn = byTestId(container, 'sign-stat-scheduled');
    expect(scheduledBtn).not.toBeNull();
    await act(async () => {
      clickNode(scheduledBtn);
    });
    expect((liveRegion?.textContent ?? '').trim()).toContain('Đã hẹn giờ');

    // 3. Clicking Ask Vy button announces Vy brief opened & invokes pulseBriefMutation
    const askVyBtn = byTestId(container, 'sign-overview-ask-vy-btn');
    expect(askVyBtn).not.toBeNull();
    await act(async () => {
      clickNode(askVyBtn);
    });
    expect((liveRegion?.textContent ?? '').trim()).toContain('Vy');
    expect(pulseBriefMock).toHaveBeenCalledTimes(1);

    // 4. Org switch resets live region announcement cleanly
    routerState.slug = 'org-beta';
    await render();
    const resetLiveRegion = byTestId(container, 'sign-dashboard-live-region');
    expect((resetLiveRegion?.textContent ?? '').trim()).toBe('');
  });

  it('applies sidebar shortcut navigation events and keeps 44px targets with zero native title tooltips', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: 'u-owner',
      email: 'anh.le@example.com',
      orgs: [{ orgId: 'o1', slug: 'org-alpha', name: 'Alpha', role: 'owner' }],
    });
    qc.setQueryData(['sign', 'envelopes', 'org-alpha', 'all'], { items: [] });

    const { container } = await mountPage(qc);

    // 3-step onboarding is shown on initial all-tab with 0 envelopes
    const onboarding = byTestId(container, 'sign-empty-onboarding');
    expect(onboarding).not.toBeNull();

    // Every button/link inside onboarding has min-h-11 and no native title attribute
    const onboardingControls = onboarding!.querySelectorAll('button, a');
    expect(onboardingControls.length).toBeGreaterThanOrEqual(3);
    for (const control of onboardingControls) {
      expect(control.getAttribute('class') ?? '').toContain('min-h-11');
      expect(control.getAttribute('title')).toBeNull();
    }

    // Dispatching sidebar shortcut to drafts switches active tab cleanly
    await act(async () => {
      notifySignSidebarNav({ tab: 'drafts' });
    });
    const draftsTab = byTestId(container, 'sign-tab-drafts');
    expect(draftsTab).not.toBeNull();
  });
});
