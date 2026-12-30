// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for #9426: meetingsRoute.validateSearch (?tool=ask | ?tool=digest),
// HomeVyChip search forwarding in VyDrawerBody and HomeVyBar, and real TanStack Router SPA navigation
// focusing #meeting-ask-input across cross-route and same-route transitions.
import { QueryClientProvider } from '@tanstack/react-query';
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter, AskStatus } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { HomeVyChip } from '../src/lib/home-vy.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'] as string[],
  askStatus: { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.003' } } as AskStatus,
  aiMeter: { aiOn: true, percent: 25, state: 'ok', scope: null, resetAt: '2026-12-31T00:00:00.000Z' } as AiMeter,
  delayAskStatus: false,
  resolveAskStatus: null as ((v: AskStatus) => void) | null,
  overrideHomeChips: null as HomeVyChip[] | null,
}));

vi.mock('../src/lib/home-vy.ts', async (original) => {
  const actual = await original<typeof import('../src/lib/home-vy.ts')>();
  return {
    ...actual,
    buildHomeVyChips: (input: Parameters<typeof actual.buildHomeVyChips>[0]) =>
      state.overrideHomeChips ?? actual.buildHomeVyChips(input),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  setOrgModules: () => undefined,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => 'token',
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: state.modules, aiEnabled: true, mailEnabled: false }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.apps') return { apps: state.modules };
              if (route === 'org.get') return { role: 'owner', members: [] };
              if (route === 'today.mail.get') return { enabled: false };
              if (route === 'meetings.list') return [];
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return { rows: [], hasMore: false, totalOpen: 0, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] };
              }
              if (route === 'meetings.ask.status') {
                if (state.delayAskStatus) {
                  return new Promise<AskStatus>((resolve) => {
                    state.resolveAskStatus = resolve;
                  });
                }
                return state.askStatus;
              }
              if (route === 'meetings.digest.facts') return { days: 7, meetings: [], cut: false, empty: true };
              if (route === 'ai.meter') return state.aiMeter;
              if (route === 'meetingPlatform.recordings') return [];
              if (route === 'meetingPlatform.connections') return [];
              if (route === 'calendar.providers') return [];
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    getCurrentOrg: () => 'acme',
    setCurrentOrg: () => undefined,
    isUnauthenticated: () => false,
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyDrawerBody } = await import('../src/components/vy-drawer.tsx');
const { HomeVyBar } = await import('../src/components/home-vy-bar.tsx');
const { MeetingsPage } = await import('../src/routes/meetings.tsx');

type AppRouter = (typeof import('../src/router.tsx'))['router'];
let appRouter: AppRouter;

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

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickLink(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 4));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function createSpaTestRouter(initialEntry: string, renderOverview: () => ReactNode, renderLayoutExtra?: () => ReactNode) {
  const meetingsRoute = appRouter.routesById['/$slug/meetings'];
  const root = createRootRoute({ component: () => <Outlet /> });
  const org = createRoute({
    getParentRoute: () => root,
    path: '$slug',
    component: () => (
      <div>
        {renderLayoutExtra?.()}
        <Outlet />
      </div>
    ),
  });
  const overview = createRoute({
    getParentRoute: () => org,
    path: 'overview',
    component: renderOverview,
  });
  const meetings = createRoute({
    getParentRoute: () => org,
    path: 'meetings',
    validateSearch: meetingsRoute.options.validateSearch as (search: Record<string, unknown>) => {
      meetingsTab?: 'recorded' | 'today' | 'upcoming' | 'decisions';
      tool?: 'digest' | 'ask';
    },
    component: () => <MeetingsPage />,
  });
  const tasks = createRoute({
    getParentRoute: () => org,
    path: 'tasks',
    component: () => <div data-testid="tasks-page" />,
  });
  return createRouter({
    routeTree: root.addChildren([org.addChildren([overview, meetings, tasks])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    isServer: false,
  });
}

describe('meetingsRoute.validateSearch and Home Vy SPA click-through (#9426)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    vi.stubGlobal('self', {});
    vi.stubGlobal('scrollTo', () => undefined);
    state.client.clear();
    state.modules = ['kernel', 'crm', 'projects', 'meetings', 'notes'];
    state.askStatus = { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.003' } };
    state.aiMeter = { aiOn: true, percent: 25, state: 'ok', scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
    state.delayAskStatus = false;
    state.resolveAskStatus = null;
    state.overrideHomeChips = null;
  });

  afterEach(async () => {
    state.overrideHomeChips = null;
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
  });

  it('validates tool=ask and tool=digest strictly in meetingsRoute.validateSearch and strips invalid values', async () => {
    const meetingsRoute = appRouter.routesById['/$slug/meetings'];
    const validateSearch = meetingsRoute.options.validateSearch as (search: Record<string, unknown>) => Record<string, unknown>;

    expect(validateSearch({ tool: 'ask' })).toEqual({ tool: 'ask' });
    expect(validateSearch({ tool: 'digest' })).toEqual({ tool: 'digest' });
    expect(validateSearch({ meetingsTab: 'today', tool: 'ask' })).toEqual({ meetingsTab: 'today', tool: 'ask' });
    expect(validateSearch({ tool: 'unknown' })).toEqual({});
    expect(validateSearch({ tool: '' })).toEqual({});
    expect(validateSearch({ tool: 123 })).toEqual({});
    expect(validateSearch({ tool: null })).toEqual({});
    expect(validateSearch({ tool: ['ask'] })).toEqual({});
    expect(validateSearch({ meetingsTab: 'invalid', tool: 'ask' })).toEqual({ tool: 'ask' });
    expect(validateSearch({})).toEqual({});

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    vi.stubGlobal('self', {});
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' },
      addEventListener() {},
      removeEventListener() {},
      localStorage: storage,
      sessionStorage: storage,
    });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    try {
      const loadSearch = async (entry: string) => {
        const r = createRouter({
          routeTree: appRouter.routeTree,
          history: createMemoryHistory({ initialEntries: [entry] }),
          isServer: false,
        });
        await r.load();
        const meetingsMatch = r.state.matches.find((m) => m.routeId === '/$slug/meetings') as
          | { _strictSearch?: Record<string, unknown> }
          | undefined;
        return {
          search: r.state.location.search,
          searchStr: r.state.location.searchStr,
          strictSearch: meetingsMatch?._strictSearch,
        };
      };

      expect(await loadSearch('/acme/meetings?tool=ask')).toEqual({
        search: { tool: 'ask' },
        searchStr: '?tool=ask',
        strictSearch: { tool: 'ask' },
      });
      expect(await loadSearch('/acme/meetings?tool=digest')).toEqual({
        search: { tool: 'digest' },
        searchStr: '?tool=digest',
        strictSearch: { tool: 'digest' },
      });
      expect((await loadSearch('/acme/meetings?tool=bogus')).strictSearch).toEqual({});

      const navRouter = createRouter({
        routeTree: appRouter.routeTree,
        history: createMemoryHistory({ initialEntries: ['/acme/overview'] }),
        isServer: false,
      });
      await navRouter.load();

      const builtAsk = navRouter.buildLocation({
        to: '/$slug/meetings',
        params: { slug: 'acme' },
        search: { tool: 'ask' },
      });
      expect(builtAsk.pathname).toBe('/acme/meetings');
      expect(builtAsk.searchStr).toBe('?tool=ask');
      expect(builtAsk.search).toEqual({ tool: 'ask' });

      const builtDigest = navRouter.buildLocation({
        to: '/$slug/meetings',
        params: { slug: 'acme' },
        search: { tool: 'digest' },
      });
      expect(builtDigest.pathname).toBe('/acme/meetings');
      expect(builtDigest.searchStr).toBe('?tool=digest');
      expect(builtDigest.search).toEqual({ tool: 'digest' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders href="/acme/meetings?tool=ask" on VyDrawerBody askMeetings chip and SPA-navigates to focus #meeting-ask-input', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const testRouter = createSpaTestRouter('/acme/overview', () => (
      <div data-testid="vy-drawer">
        <VyDrawerBody
          slug="acme"
          open
          onClose={() => undefined}
          gmName="Vy"
          canUseVy
          permissionsLoaded
          aiMeter={state.aiMeter}
          todayItems={[]}
          role="owner"
          modules={state.modules}
        />
      </div>
    ));
    await testRouter.load();

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <RouterProvider router={testRouter as never} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(container.querySelector('[data-testid="coworker-chat-input"]')), 'VyDrawer composer mounted');
    const composer = container.querySelector('[data-testid="coworker-chat-input"]')!;
    await act(async () => {
      typeInput(composer, 'Hỏi về cuộc họp tuần trước');
    });

    const askChip = container.querySelector('[data-testid="vy-drawer-chip-askMeetings"]');
    expect(askChip).not.toBeNull();
    expect(askChip?.getAttribute('href')).toBe('/acme/meetings?tool=ask');
    expect(container.querySelector('[data-testid="vy-drawer-chip-openTasks"]')?.getAttribute('href')).toBe('/acme/tasks');

    await act(async () => {
      askChip?.focus();
      clickLink(askChip!);
    });

    await waitUntil(
      () =>
        testRouter.state.location.pathname === '/acme/meetings' &&
        testRouter.state.location.searchStr === '?tool=ask' &&
        container.querySelector('[data-testid="meeting-ask-input"]') !== null &&
        (document as unknown as { activeElement: unknown }).activeElement === container.querySelector('[data-testid="meeting-ask-input"]'),
      'VyDrawer askMeetings SPA navigation focuses #meeting-ask-input',
    );

    expect(container.querySelector('[data-testid="meetings-tab-recorded"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="meetings-tool-ask"]')).toBeNull();
    expect(container.querySelector('#meetings-tool-panel-ask')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('[data-testid="meeting-ask"]')).not.toBeNull();
  });

  it('renders href="/acme/meetings?tool=ask" on HomeVyBar askMeetings chip and SPA-navigates to focus #meeting-ask-input', async () => {
    state.overrideHomeChips = [
      { id: 'askMeetings', to: '/$slug/meetings', search: { tool: 'ask' } },
      { id: 'openTasks', to: '/$slug/tasks' },
    ];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const testRouter = createSpaTestRouter('/acme/overview', () => (
      <HomeVyBar
        slug="acme"
        gmName="Vy"
        canUseVy
        permissionsLoaded
        canApproveFinance
        canViewAiBudgets
        aiMeter={state.aiMeter}
        role="owner"
        modules={state.modules}
      />
    ));
    await testRouter.load();

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <RouterProvider router={testRouter as never} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(container.querySelector('[data-testid="home-vy-chip-askMeetings"]')), 'HomeVyBar askMeetings chip mounted');
    const askChip = container.querySelector('[data-testid="home-vy-chip-askMeetings"]')!;
    const tasksChip = container.querySelector('[data-testid="home-vy-chip-openTasks"]')!;
    expect(askChip.getAttribute('href')).toBe('/acme/meetings?tool=ask');
    expect(tasksChip.getAttribute('href')).toBe('/acme/tasks');

    await act(async () => {
      askChip.focus();
      clickLink(askChip);
    });

    await waitUntil(
      () =>
        testRouter.state.location.pathname === '/acme/meetings' &&
        testRouter.state.location.searchStr === '?tool=ask' &&
        container.querySelector('[data-testid="meeting-ask-input"]') !== null &&
        (document as unknown as { activeElement: unknown }).activeElement === container.querySelector('[data-testid="meeting-ask-input"]'),
      'HomeVyBar askMeetings SPA navigation focuses #meeting-ask-input',
    );

    expect(container.querySelector('[data-testid="meetings-tab-recorded"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="meetings-tool-ask"]')).toBeNull();
    expect(container.querySelector('#meetings-tool-panel-ask')?.hasAttribute('hidden')).toBe(false);
  });

  it('switches to recorded tab, opens MeetingAsk, and focuses #meeting-ask-input when clicking askMeetings in VyDrawer while already on /acme/meetings?meetingsTab=today', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const testRouter = createSpaTestRouter(
      '/acme/meetings?meetingsTab=today',
      () => <div />,
      () => (
        <div data-testid="vy-drawer">
          <VyDrawerBody
            slug="acme"
            open
            gmName="Vy"
            canUseVy
            permissionsLoaded
            aiMeter={state.aiMeter}
            todayItems={[]}
            role="owner"
            modules={state.modules}
          />
        </div>
      ),
    );
    await testRouter.load();

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <RouterProvider router={testRouter as never} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector('[data-testid="meetings-tab-today"]')?.getAttribute('aria-selected') === 'true' &&
        Boolean(container.querySelector('[data-testid="coworker-chat-input"]')),
      'Meetings today tab and VyDrawer composer mounted',
    );
    expect(container.querySelector('[data-testid="meeting-ask-input"]')).toBeNull();

    const composer = container.querySelector('[data-testid="coworker-chat-input"]')!;
    await act(async () => {
      typeInput(composer, 'Tìm trong biên bản cuộc họp');
    });

    const askChip = container.querySelector('[data-testid="vy-drawer-chip-askMeetings"]')!;
    expect(askChip.getAttribute('href')).toBe('/acme/meetings?tool=ask');

    await act(async () => {
      askChip.focus();
      clickLink(askChip);
    });

    await waitUntil(
      () =>
        testRouter.state.location.searchStr === '?tool=ask' &&
        container.querySelector('[data-testid="meetings-tab-recorded"]')?.getAttribute('aria-selected') === 'true' &&
        container.querySelector('#meetings-tool-panel-ask')?.hasAttribute('hidden') === false &&
        container.querySelector('[data-testid="meeting-ask-input"]') !== null &&
        (document as unknown as { activeElement: unknown }).activeElement === container.querySelector('[data-testid="meeting-ask-input"]'),
      'Same-route VyDrawer askMeetings navigation activates MeetingAsk and focuses #meeting-ask-input',
    );
  });
});
