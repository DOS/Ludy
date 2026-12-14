// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM accessibility, live-region, org-switch, deep-link, and sidebar-shortcut tests for eSign Slice 86 (#8762).
// Verifies:
// 1. Polite role="status" live region (sign-dashboard-live-region) mounts empty on initial load and announces
//    status card selections (Scheduled) and Ask Vy activation.
// 2. Org-switch (slug change) clears live-region announcements and URL-initialized state cleanly.
// 3. Initial mount preserves ?create=1 (opening CreateEnvelopeDialog) and ?tab=actionNeeded&scheduled=1
//    (keeping Scheduled filter active) without being wiped by the [slug] effect, while real org switch resets them.
// 4. ShellNav updates aria-current="page" live on in-route eSign sidebar shortcut clicks via useActiveSignSidebarState.
// 5. Interactive controls in SignEmptyOnboarding carry min-h-11 and zero native title= tooltips.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import { notifySignSidebarNav } from '../src/lib/sign-dashboard-layout.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routerState = vi.hoisted(() => ({
  slug: 'org-alpha',
  pathname: '/o/org-alpha/sign/envelopes',
  searchStr: '',
}));

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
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
  useLocation: () => ({ pathname: routerState.pathname, searchStr: routerState.searchStr }),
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
      bookEntities: { list: { queryOptions: () => queryOptions(['bookEntities', 'list']) } },
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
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
const { ShellNav } = await import('../src/components/app-nav.tsx');

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode | null): void {
  node?.focus();
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function installFakeWindowAndDoc(body: FakeDomNode, search: string): void {
  const win = globalThis.window as unknown as Record<string, unknown>;
  const doc = globalThis.document as unknown as Record<string, unknown>;
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const pathname = `/o/${routerState.slug}/sign/envelopes`;
  win.location = {
    href: `http://localhost:8080${pathname}${search}`,
    pathname,
    search,
    hash: '',
  };
  win.history = {
    state: null,
    replaceState: (_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'http://localhost:8080');
      win.location = {
        href: parsed.href,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      };
    },
    pushState: (_state: unknown, _title: string, url: string) => {
      const parsed = new URL(url, 'http://localhost:8080');
      win.location = {
        href: parsed.href,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
      };
    },
  };
  win.addEventListener = (type: string, fn: (e: Event) => void) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };
  win.removeEventListener = (type: string, fn: (e: Event) => void) => {
    listeners.get(type)?.delete(fn);
  };
  win.dispatchEvent = (event: Event) => {
    const set = listeners.get(event.type);
    if (set) {
      for (const fn of set) fn(event);
    }
    return true;
  };
  doc.querySelector = (selector: string) => body.querySelector(selector);
}

async function flushQueryEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('Slice 86 mounted DOM focus, live region, deep-link & sidebar aria-current', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    routerState.slug = 'org-alpha';
    routerState.pathname = '/o/org-alpha/sign/envelopes';
    routerState.searchStr = '';
    aiState.status = 'ready';
    setActiveLocale('vi');
    pulseBriefMock.mockClear();
    await domHarness.teardownScopedDom();
  });

  async function mountPage(qc: QueryClient, initialSearch = '') {
    const body = domHarness.installScopedDom();
    installFakeWindowAndDoc(body, initialSearch);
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

  it('preserves ?create=1 on initial mount without [slug] effect wiping it, and closes dialog on real org switch', async () => {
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

    const { container, render } = await mountPage(qc, '?create=1');

    // CreateEnvelopeDialog opens on initial mount from ?create=1
    expect(byTestId(container, 'sign-create-dialog')).not.toBeNull();

    // Switching to another org closes the dialog cleanly
    routerState.slug = 'org-beta';
    await render();
    expect(byTestId(container, 'sign-create-dialog')).toBeNull();
  });

  it('preserves ?tab=actionNeeded&scheduled=1 on initial mount and resets scheduled filter on org switch', async () => {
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

    const { container, render } = await mountPage(qc, '?tab=actionNeeded&scheduled=1');

    // Scheduled stat card stays active on initial mount
    const scheduledCard = byTestId(container, 'sign-stat-scheduled');
    expect(scheduledCard).not.toBeNull();
    expect(scheduledCard?.getAttribute('class') ?? '').toContain('border-primary');

    // Switching org clears scheduledOnly so card is no longer active
    routerState.slug = 'org-beta';
    await render();
    const resetScheduledCard = byTestId(container, 'sign-stat-scheduled');
    expect(resetScheduledCard?.getAttribute('class') ?? '').not.toContain('border-primary');
  });

  it('updates ShellNav eSign sidebar aria-current="page" live on in-route shortcut clicks', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = domHarness.installScopedDom();
    routerState.pathname = '/o/org-alpha/sign/envelopes';
    routerState.searchStr = '?tab=waiting';
    installFakeWindowAndDoc(body, '?tab=waiting');

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const apps = installedApps(Object.keys(MODULE_SCREENS));

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <ShellNav
              slug="org-alpha"
              apps={apps}
              app="sign"
              badges={{}}
              sidebarSign={{
                canWrite: true,
                actionNeededCount: 2,
                waitingCount: 3,
                scheduledCount: 1,
                completedCount: 5,
                draftCount: 2,
                starredCount: 1,
                folders: [{ id: 'f-rent', name: 'Thuê mặt bằng', envelopeCount: 4 }],
              }}
              orgs={[{ orgId: 'o1', slug: 'org-alpha', name: 'Alpha' }]}
              email="anh.le@example.com"
              onOpenPalette={() => undefined}
              paletteKeys="⌘ K"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueryEffects();

    const waitingLink = byTestId(container, 'sidebar-sign-shortcut-waiting');
    const draftsLink = byTestId(container, 'sidebar-sign-shortcut-drafts');
    const folderLink = byTestId(container, 'sidebar-sign-folder-f-rent');

    expect(waitingLink?.getAttribute('aria-current')).toBe('page');
    expect(draftsLink?.getAttribute('aria-current')).toBeNull();

    // Clicking Drafts in-route immediately moves aria-current="page" without router remount
    await act(async () => {
      clickNode(draftsLink);
    });
    expect(byTestId(container, 'sidebar-sign-shortcut-drafts')?.getAttribute('aria-current')).toBe('page');
    expect(byTestId(container, 'sidebar-sign-shortcut-waiting')?.getAttribute('aria-current')).toBeNull();

    // Clicking a folder shortcut moves aria-current="page" to that folder
    await act(async () => {
      clickNode(folderLink);
    });
    expect(byTestId(container, 'sidebar-sign-folder-f-rent')?.getAttribute('aria-current')).toBe('page');
    expect(byTestId(container, 'sidebar-sign-shortcut-drafts')?.getAttribute('aria-current')).toBeNull();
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
