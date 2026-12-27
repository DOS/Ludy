// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM lifecycle tests for OrgLayout `[` sidebar toggle focus return (#4938):
// starting with collapsed sidebar, expanding, and pressing `[` from inside the secondary sidebar
// returns focus to `sidebar-toggle-btn` with `{ preventScroll: true }`.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/journal',
  resolvedPathname: null as string | null,
  slug: 'acme',
  outletMounts: 0,
  outletUnmounts: 0,
  windowListeners: new Map<string, Set<(e: unknown) => void>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'finance', 'messenger'],
    stream: false,
    mcpEnabled: false,
    supportUrl: 'mailto:support@example.com',
    statusPage: false,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', async () => {
  const { useEffect } = await import('react');
  return {
    Outlet: () => {
      useEffect(() => {
        testState.outletMounts += 1;
        return () => {
          testState.outletUnmounts += 1;
        };
      }, []);
      return <div data-testid="outlet-stub" data-slug={testState.slug} />;
    },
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
    useLocation: () => ({ pathname: testState.pathname }),
    useRouterState: ({
      select,
    }: {
      select: (s: {
        resolvedLocation: { pathname: string; href: string };
        location: { pathname: string; href: string };
      }) => unknown;
    }) =>
      select({
        resolvedLocation: {
          pathname: testState.resolvedPathname ?? testState.pathname,
          href: testState.resolvedPathname ?? testState.pathname,
        },
        location: { pathname: testState.pathname, href: testState.pathname },
      }),
    useParams: () => ({ slug: testState.slug }),
    useNavigate: () => () => Promise.resolve(),
    useRouter: () => ({ invalidate: () => Promise.resolve() }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });

  const resolveRoute = (route: string) => {
    if (route === 'org.apps') return { apps: ['finance', 'messenger'] };
    if (route === 'me.get') {
      return {
        userId: 'u-1',
        email: 'owner@example.com',
        orgs: [
          { orgId: 'org-1', slug: 'acme', name: 'Acme', role: 'owner' },
          { orgId: 'org-2', slug: 'beta', name: 'Beta', role: 'owner' },
        ],
      };
    }
    if (route === 'org.get') return { permissions: ['vy.use'] };
    if (route === 'ai.meter') {
      return { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-01T00:00:00Z' };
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

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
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

function installWindowGlobals(
  body: FakeDomNode,
  initialStorage: Record<string, string> = {},
): () => void {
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
  setGlobal('localStorage', createMemoryStorage(initialStorage));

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
const { SIDEBAR_COLLAPSED_STORAGE_KEY, setSidebarCollapsed } = await import('../src/lib/sidebar-rail.ts');
restoreBootstrapWindow();
await bootstrapHarness.teardownScopedDom();

function dispatchWindowKeydown(key: string, target: FakeDomNode): { defaultPrevented: boolean } {
  let defaultPrevented = false;
  const event = {
    type: 'keydown',
    key,
    code: key === '[' ? 'BracketLeft' : undefined,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    target,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
  };
  for (const listener of Array.from(testState.windowListeners.get('keydown') ?? [])) {
    listener(event);
  }
  return { defaultPrevented };
}

describe('OrgLayout `[` sidebar collapse focus restoration (#4938)', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setSidebarCollapsed(false);
    testState.slug = 'acme';
    testState.pathname = '/acme/journal';
    testState.resolvedPathname = null;
    testState.outletMounts = 0;
    testState.outletUnmounts = 0;
    testState.queryClient.clear();
  });

  it('returns focus with preventScroll: true when starting collapsed, expanding, and pressing `[` inside the secondary sidebar', async () => {
    testState.pathname = '/acme/journal';
    const body = domHarness.installScopedDom();
    restoreWindow = installWindowGlobals(body, { [SIDEBAR_COLLAPSED_STORAGE_KEY]: '1' });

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
      await Promise.resolve();
    });

    const sidebar = () => container.querySelector('[data-testid="desktop-sidebar"]');
    const toggleBtn = () => container.querySelector('[data-testid="sidebar-toggle-btn"]');
    const secondaryJournalLink = () => sidebar()?.querySelector('a[href="/acme/journal"]') ?? null;

    // Starts collapsed with secondary sidebar unmounted.
    expect(sidebar()?.getAttribute('data-collapsed')).toBe('true');
    expect(toggleBtn()?.getAttribute('aria-expanded')).toBe('false');
    expect(secondaryJournalLink()).toBeNull();

    // Expand via the GlobalTopBar toggle button.
    await act(async () => {
      toggleBtn()!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(sidebar()?.getAttribute('data-collapsed')).toBe('false');
    expect(toggleBtn()?.getAttribute('aria-expanded')).toBe('true');

    const link = secondaryJournalLink();
    expect(link).not.toBeNull();

    // Focus an element inside the expanded secondary sidebar.
    link!.focus();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(link);

    const btn = toggleBtn()!;
    const focusSpy = vi.spyOn(btn, 'focus');

    // Press `[` from inside the secondary sidebar: collapses and returns focus to sidebar-toggle-btn without scrolling.
    let keyResult = { defaultPrevented: false };
    await act(async () => {
      keyResult = dispatchWindowKeydown('[', link!);
    });
    expect(keyResult.defaultPrevented).toBe(true);
    expect(sidebar()?.getAttribute('data-collapsed')).toBe('true');
    expect(toggleBtn()?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });

    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(btn);
  });

  it('toggles without moving focus when pressing `[` from outside the secondary sidebar', async () => {
    testState.pathname = '/acme/journal';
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
      await Promise.resolve();
    });

    const sidebar = () => container.querySelector('[data-testid="desktop-sidebar"]');
    const main = container.querySelector('#main-content')!;
    const btn = container.querySelector('[data-testid="sidebar-toggle-btn"]')!;
    const focusSpy = vi.spyOn(btn, 'focus');

    main.focus();
    expect(sidebar()?.getAttribute('data-collapsed')).toBe('false');

    await act(async () => {
      dispatchWindowKeydown('[', main);
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });

    expect(sidebar()?.getAttribute('data-collapsed')).toBe('true');
    expect(focusSpy).not.toHaveBeenCalled();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(main);

    // Pressing `[` again while collapsed expands it without moving focus.
    await act(async () => {
      dispatchWindowKeydown('[', main);
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });

    expect(sidebar()?.getAttribute('data-collapsed')).toBe('false');
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('remounts <Outlet key={slug} /> cleanly on direct org switch without remounting within the same org (#9364)', async () => {
    testState.slug = 'acme';
    testState.pathname = '/acme/journal';
    testState.resolvedPathname = null;
    testState.outletMounts = 0;
    testState.outletUnmounts = 0;
    const body = domHarness.installScopedDom();
    restoreWindow = installWindowGlobals(body);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderOrgLayout = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <OrgLayout />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
    };

    await renderOrgLayout();
    expect(testState.outletMounts).toBe(1);
    expect(testState.outletUnmounts).toBe(0);
    expect(container.querySelector('[data-testid="outlet-stub"]')?.getAttribute('data-slug')).toBe('acme');

    // Navigating within the same org keeps the Outlet subtree mounted.
    testState.pathname = '/acme/my-work';
    await renderOrgLayout();
    expect(testState.outletMounts).toBe(1);
    expect(testState.outletUnmounts).toBe(0);

    // Direct org switch (/acme/... -> /beta/...) unmounts Org A's subtree and mounts Org B fresh.
    testState.slug = 'beta';
    testState.pathname = '/beta/my-work';
    await renderOrgLayout();
    expect(testState.outletMounts).toBe(2);
    expect(testState.outletUnmounts).toBe(1);
    expect(container.querySelector('[data-testid="outlet-stub"]')?.getAttribute('data-slug')).toBe('beta');
  });

  it('immediately unmounts desktop-sidebar when navigating to rail-only messenger or vy during a pending transition (#13119)', async () => {
    testState.pathname = '/acme/journal';
    testState.resolvedPathname = '/acme/journal';
    const body = domHarness.installScopedDom();
    restoreWindow = installWindowGlobals(body);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderOrgLayout = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <OrgLayout />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
    };

    await renderOrgLayout();
    expect(container.querySelector('[data-testid="desktop-sidebar"]')).not.toBeNull();

    // Pending transition: target pathname is /acme/messenger while resolvedLocation is still /acme/journal.
    testState.pathname = '/acme/messenger';
    testState.resolvedPathname = '/acme/journal';
    await renderOrgLayout();
    expect(container.querySelector('[data-testid="desktop-sidebar"]')).toBeNull();

    // Pending transition to /acme/vy also keeps desktop-sidebar unmounted immediately.
    testState.pathname = '/acme/vy';
    testState.resolvedPathname = '/acme/journal';
    await renderOrgLayout();
    expect(container.querySelector('[data-testid="desktop-sidebar"]')).toBeNull();
  });
});
