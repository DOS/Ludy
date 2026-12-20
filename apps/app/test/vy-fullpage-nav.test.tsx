// SPDX-License-Identifier: AGPL-3.0-only
// Mounted OrgLayout tests for #10720: left-rail Vy navigates to /$slug/vy,
// /vy hides top-bar/phone Vy drawer triggers, suppresses OPEN_VY_DRAWER_EVENT,
// keeps VyDrawer closed, and uses full-bleed layout with no secondary sidebar,
// while non-/vy pages preserve top-bar/phone Vy triggers and VyDrawer behavior.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { OPEN_VY_DRAWER_EVENT } from '../src/lib/home-vy.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/vy',
  slug: 'acme',
  windowListeners: new Map<string, Set<(e: unknown) => void>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'finance'],
    stream: false,
    mcpEnabled: false,
    supportUrl: 'mailto:support@example.com',
    statusPage: false,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/components/vy-drawer.tsx', () => ({
  isDesktopLgViewport: () => true,
  VyDrawer: ({ open }: { open: boolean }) => (
    <div data-testid="vy-drawer-probe" data-open={open ? 'true' : 'false'} />
  ),
}));

vi.mock('@tanstack/react-router', () => ({
  Outlet: () => <div data-testid="outlet-stub" />,
  Link: ({
    to,
    params,
    children,
    ...rest
  }: { to: string; params?: Record<string, string>; children?: React.ReactNode } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    return (
      <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
        {children}
      </a>
    );
  },
  useLocation: (opts?: { select?: (s: { pathname: string }) => unknown }) =>
    opts?.select ? opts.select({ pathname: testState.pathname }) : { pathname: testState.pathname },
  useRouterState: ({
    select,
  }: {
    select: (s: {
      resolvedLocation: { pathname: string; href: string };
      location: { pathname: string; href: string };
    }) => unknown;
  }) =>
    select({
      resolvedLocation: { pathname: testState.pathname, href: testState.pathname },
      location: { pathname: testState.pathname, href: testState.pathname },
    }),
  useParams: () => ({ slug: testState.slug }),
  useNavigate: () => () => Promise.resolve(),
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });

  const resolveRoute = (route: string) => {
    if (route === 'org.apps') return { apps: ['finance'] };
    if (route === 'me.get') {
      return {
        userId: 'u-1',
        email: 'owner@example.com',
        orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Acme', role: 'owner' }],
      };
    }
    if (route === 'org.get') return { permissions: ['vy.use'] };
    if (route === 'ai.meter') {
      return { aiOn: true, percent: 20, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
    }
    if (route === 'inbox.raised') return { total: 0 };
    if (route === 'today.list') return { coworkers: { gm: 'Vy' }, items: [] };
    return [];
  };

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => resolveRoute(route),
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: makeApi([]),
    clientForOrg: () => makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
    fetchStreamTicket: async () => ({ ticket: 't' }),
  };
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function installWindowGlobals(body: FakeDomNode): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, { had: key in globalThis, value: g[key] });
    g[key] = value;
  };

  testState.windowListeners.clear();
  setGlobal('addEventListener', (type: string, fn: (e: unknown) => void) => {
    let set = testState.windowListeners.get(type);
    if (!set) {
      set = new Set();
      testState.windowListeners.set(type, set);
    }
    set.add(fn);
  });
  setGlobal('removeEventListener', (type: string, fn: (e: unknown) => void) => {
    testState.windowListeners.get(type)?.delete(fn);
  });
  setGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 768px)',
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
  setGlobal('localStorage', createMemoryStorage());

  const doc = g.document as Record<string, unknown>;
  doc.oninput = null;
  doc.onchange = null;
  doc.querySelector = (selector: string) => body.querySelector(selector);
  doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

  return () => {
    testState.windowListeners.clear();
    for (const [key, entry] of saved) {
      if (entry.had) g[key] = entry.value;
      else delete g[key];
    }
  };
}

const bootstrapHarness = createScopedDomHarness();
const bootstrapBody = bootstrapHarness.installScopedDom();
const restoreBootstrapWindow = installWindowGlobals(bootstrapBody);
const { createRoot } = await import('react-dom/client');
const { OrgLayout } = await import('../src/routes/org-layout.tsx');
restoreBootstrapWindow();
await bootstrapHarness.teardownScopedDom();

function dispatchOpenVyEvent(prompt?: string): void {
  const event = { type: OPEN_VY_DRAWER_EVENT, detail: prompt ? { prompt } : {} };
  for (const fn of [...(testState.windowListeners.get(OPEN_VY_DRAWER_EVENT) ?? [])]) {
    fn(event);
  }
}

describe('OrgLayout /vy full-page navigation and drawer suppression (#10720)', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    restoreWindow?.();
    restoreWindow = null;
    await domHarness.teardownScopedDom();
  });

  async function mountLayout(pathname: string): Promise<FakeDomNode> {
    testState.pathname = pathname;
    testState.slug = 'acme';
    testState.queryClient.clear();

    const body = domHarness.installScopedDom();
    restoreWindow = installWindowGlobals(body);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <OrgLayout />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    return container;
  }

  it('hides Vy drawer triggers, suppresses OPEN_VY_DRAWER_EVENT, and marks left-rail Vy active on /acme/vy', async () => {
    const container = await mountLayout('/acme/vy');

    const railVyLink = container.querySelector('[data-testid="rail-vy-link"]');
    expect(railVyLink).not.toBeNull();
    expect(railVyLink?.getAttribute('href')).toBe('/acme/vy');
    expect(railVyLink?.getAttribute('aria-current')).toBe('page');

    expect(container.querySelector('[data-testid="desktop-sidebar"]')).toBeNull();
    expect(container.querySelector('#main-content')?.getAttribute('data-full-bleed')).toBe('true');
    expect(container.querySelector('[data-testid="topbar-vy-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="phone-vy-btn"]')).toBeNull();

    const drawerProbe = container.querySelector('[data-testid="vy-drawer-probe"]');
    expect(drawerProbe?.getAttribute('data-open')).toBe('false');

    await act(async () => {
      dispatchOpenVyEvent('Summarize today');
    });
    expect(container.querySelector('[data-testid="vy-drawer-probe"]')?.getAttribute('data-open')).toBe('false');
  });

  it('preserves top-bar and phone Vy drawer triggers and OPEN_VY_DRAWER_EVENT on non-/vy screens', async () => {
    const container = await mountLayout('/acme/journal');

    const railVyLink = container.querySelector('[data-testid="rail-vy-link"]');
    expect(railVyLink).not.toBeNull();
    expect(railVyLink?.getAttribute('href')).toBe('/acme/vy');
    expect(railVyLink?.getAttribute('aria-current')).toBeNull();

    expect(container.querySelector('[data-testid="topbar-vy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="phone-vy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-drawer-probe"]')?.getAttribute('data-open')).toBe('false');

    await act(async () => {
      dispatchOpenVyEvent('Check cashflow');
    });
    expect(container.querySelector('[data-testid="vy-drawer-probe"]')?.getAttribute('data-open')).toBe('true');
  });
});
