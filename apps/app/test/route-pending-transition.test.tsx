// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #12395: immediate RoutePendingSkeleton swap on slow lazy route transitions,
// router default pending options, and hover/focus intent preloading on PinnedRailItem.
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRail } from '../src/components/app-rail.tsx';
import { RoutePendingSkeleton } from '../src/components/route-pending-skeleton.tsx';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import type { AppGroupId, AppId, InstalledApp, NavItem } from '../src/lib/apps.ts';
import { ROUTE_PREFETCH_DELAY_MS } from '../src/lib/route-prefetch.ts';
import { createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api-base.ts')>();
  return {
    ...actual,
    serverOrigin: () => 'https://app.ludy.vn',
  };
});

vi.mock('@ludy/ui/components/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  PopoverContent: () => null,
  PopoverTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) => (render ? <>{render}</> : <>{children}</>),
  TooltipContent: ({ children }: { children: ReactNode }) => <div data-testid="tooltip-content">{children}</div>,
}));

vi.mock('../src/lib/app-rail-prefs.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/app-rail-prefs.ts')>();
  return {
    ...actual,
    useAppRailCollapsed: () => [false, vi.fn()] as const,
  };
});

const domHarness = createScopedDomHarness();

afterEach(async () => {
  vi.useRealTimers();
  await domHarness.teardownScopedDom();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RoutePendingSkeleton and router pending defaults (#12395)', () => {
  it('configures defaultPendingComponent, defaultPendingMs, and defaultPendingMinMs on the app router', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    const prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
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
      const { router } = await import('../src/router.tsx');
      expect(router.options.defaultPendingComponent).toBe(RoutePendingSkeleton);
      expect(router.options.defaultPendingMs).toBe(80);
      expect(router.options.defaultPendingMinMs).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      if (prevWindow !== undefined) (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevLocalStorage !== undefined) (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
      if (prevSessionStorage !== undefined) (globalThis as Record<string, unknown>).sessionStorage = prevSessionStorage;
    }
  }, 30_000);

  it('renders accessible RoutePendingSkeleton markup with reduced-motion support', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={viMessages}>
        <RoutePendingSkeleton />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="route-pending-skeleton"');
    expect(html).toContain('max-w-none');
    expect(html).not.toContain('max-w-6xl');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toMatch(/aria-label="[^"]+"/);
    expect(html).toContain(`aria-label="${viMessages.common.loading}"`);
    expect(html).toContain('motion-reduce:animate-none');
  });

  it('unmounts route A into RoutePendingSkeleton once defaultPendingMs elapses, then swaps to route B on resolve', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('self', globalThis);
    vi.stubGlobal('scrollTo', () => undefined);
    vi.stubGlobal('scrollX', 0);
    vi.stubGlobal('scrollY', 0);
    vi.stubGlobal('location', {
      origin: 'http://localhost',
      href: 'http://localhost/a',
      pathname: '/a',
      search: '',
      hash: '',
      reload: () => undefined,
    });

    let resolveRouteB!: (mod: { default: () => ReactNode }) => void;
    const routeBPromise = new Promise<{ default: () => ReactNode }>((resolve) => {
      resolveRouteB = resolve;
    });

    const LazyRouteB = lazyRouteComponent(() => routeBPromise);

    const rootRoute = createRootRoute({
      component: () => <Outlet />,
    });
    const routeA = createRoute({
      getParentRoute: () => rootRoute,
      path: '/a',
      component: () => <div data-testid="route-a">Route A</div>,
    });
    const routeB = createRoute({
      getParentRoute: () => rootRoute,
      path: '/b',
      component: LazyRouteB,
    });

    const testRouter = createRouter({
      routeTree: rootRoute.addChildren([routeA, routeB]),
      history: createMemoryHistory({ initialEntries: ['/a'] }),
      defaultPendingComponent: RoutePendingSkeleton,
      defaultPendingMs: 80,
      defaultPendingMinMs: 0,
    });
    await testRouter.load();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={viMessages}>
          <RouterProvider router={testRouter} />
        </IntlProvider>,
      );
    });

    expect(body.querySelector('[data-testid="route-a"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="route-pending-skeleton"]')).toBeNull();

    let navPromise!: Promise<void>;
    await act(async () => {
      navPromise = testRouter.navigate({ to: '/b' as never });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 140));
    });

    expect(body.querySelector('[data-testid="route-pending-skeleton"]')).not.toBeNull();
    const routeADuringPending = body.querySelector('[data-testid="route-a"]');
    expect(routeADuringPending === null || routeADuringPending.style.display === 'none').toBe(true);

    await act(async () => {
      resolveRouteB({ default: () => <div data-testid="route-b">Route B</div> });
      await navPromise;
    });

    expect(body.querySelector('[data-testid="route-pending-skeleton"]')).toBeNull();
    expect(body.querySelector('[data-testid="route-a"]')).toBeNull();
    expect(body.querySelector('[data-testid="route-b"]')).not.toBeNull();
  });

  it('preloads pinned AppRail shortcuts on hover/focus after ROUTE_PREFETCH_DELAY_MS and cancels on early leave/blur', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('self', globalThis);
    vi.stubGlobal('scrollTo', () => undefined);
    vi.stubGlobal('scrollX', 0);
    vi.stubGlobal('scrollY', 0);

    const pinnedInbox: NavItem = {
      to: '/$slug/social/inbox',
      label: 'socialInbox' as NavItem['label'],
      module: 'social',
    };
    const mockApps: InstalledApp[] = [
      {
        id: 'finance' as AppId,
        home: '/$slug/accounting' as NavItem['to'],
        groups: [
          {
            id: 'financeGroup' as AppGroupId,
            items: [{ to: '/$slug/accounting', label: 'accountingOverview' as NavItem['label'], module: 'finance' }],
          },
        ],
      },
    ];

    const rootRoute = createRootRoute({
      component: () => (
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={viMessages}>
          <AppRail
            slug="acme"
            apps={mockApps}
            pinnedItems={[pinnedInbox]}
            currentAppId={'finance' as AppId}
            badges={{}}
            appDots={{}}
            canUseVy={true}
            gmName="Vy"
          />
          <Outlet />
        </IntlProvider>
      ),
    });
    const accountingRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$slug/accounting',
      component: () => <div>Accounting</div>,
    });
    const inboxRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/$slug/social/inbox',
      component: () => <div>Inbox</div>,
    });

    const testRouter = createRouter({
      routeTree: rootRoute.addChildren([accountingRoute, inboxRoute]),
      history: createMemoryHistory({ initialEntries: ['/acme/accounting'] }),
    });
    await testRouter.load();

    const preloadSpy = vi.spyOn(testRouter, 'preloadRoute').mockResolvedValue(undefined as never);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={viMessages}>
          <RouterProvider router={testRouter} />
        </IntlProvider>,
      );
    });

    const pinnedAnchor =
      body.querySelector('[data-testid="rail-pinned-item-socialInbox"]')?.querySelector('a') ?? null;
    expect(pinnedAnchor).not.toBeNull();

    vi.useFakeTimers();

    // Hover then leave before ROUTE_PREFETCH_DELAY_MS: must cancel preload.
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'mouseover', bubbles: true, relatedTarget: null });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 20);
    });
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'mouseout', bubbles: true, relatedTarget: null });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
    });
    expect(preloadSpy).not.toHaveBeenCalled();

    // Hover for full ROUTE_PREFETCH_DELAY_MS: must trigger preloadRoute.
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'mouseover', bubbles: true, relatedTarget: null });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
    });
    expect(preloadSpy).toHaveBeenCalledTimes(1);
    expect(preloadSpy).toHaveBeenCalledWith({
      to: '/$slug/social/inbox',
      params: { slug: 'acme' },
    });

    preloadSpy.mockClear();

    // Focus then blur before ROUTE_PREFETCH_DELAY_MS: must cancel preload.
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'focusin', bubbles: true });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 20);
    });
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'focusout', bubbles: true });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
    });
    expect(preloadSpy).not.toHaveBeenCalled();

    // Focus for full ROUTE_PREFETCH_DELAY_MS: must trigger preloadRoute.
    await act(async () => {
      pinnedAnchor!.dispatchEvent({ type: 'focusin', bubbles: true });
    });
    await act(async () => {
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
    });
    expect(preloadSpy).toHaveBeenCalledTimes(1);
    expect(preloadSpy).toHaveBeenCalledWith({
      to: '/$slug/social/inbox',
      params: { slug: 'acme' },
    });
  });
});
