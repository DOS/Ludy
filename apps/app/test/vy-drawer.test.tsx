// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for VyDrawer (#7940): verifies desktop (>= 1024px) renders a non-modal docked <aside>
// with zero Sheet backdrop/dialog, while mobile/tablet (< 1024px) and SSR fall back to <Sheet>.
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance', 'notes'], supportUrl: 'mailto:support@example.com' }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: ReactNode } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    return (
      <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/o/acme/overview' }),
  useNavigate: () => () => Promise.resolve(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), clientForOrg: () => node([]), queryClient: apiState.current, errorMessage: String };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'sheet-header', className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'sheet-title', className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'sheet-description', className }, children),
  };
});

const { VyDrawer, isDesktopLgViewport } = await import('../src/components/vy-drawer.tsx');

const meterOk: AiMeter = { aiOn: true, percent: 42, state: 'ok', scope: 'org', resetAt: '2026-12-01T00:00:00Z' };

function stubViewport(isDesktopLg: boolean) {
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches: query === '(min-width: 1024px)' ? isDesktopLg : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
}

function render(locale: 'vi' | 'en', node: ReactNode): string {
  apiState.current.clear();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={apiState.current}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const baseProps = {
  slug: 'acme',
  onOpenChange: () => undefined,
  gmName: 'Vy',
  canUseVy: true,
  permissionsLoaded: true,
  canViewAiBudgets: true,
  aiMeter: meterOk,
  todayItems: [],
  role: 'owner' as const,
  modules: ['kernel', 'notes', 'finance'],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('VyDrawer desktop docked vs mobile sheet (#7940)', () => {
  it('detects desktop >= 1024px safely across SSR, mobile, and desktop viewports', () => {
    expect(isDesktopLgViewport()).toBe(false);
    stubViewport(false);
    expect(isDesktopLgViewport()).toBe(false);
    stubViewport(true);
    expect(isDesktopLgViewport()).toBe(true);
  });

  it('renders non-modal docked <aside> on desktop >= 1024px with zero Sheet backdrop or dialog', () => {
    stubViewport(true);
    const openHtml = render('vi', <VyDrawer {...baseProps} open />);

    expect(openHtml).toContain('<aside');
    expect(openHtml).toContain('data-testid="vy-drawer"');
    expect(openHtml).toContain('data-mode="docked"');
    expect(openHtml).toContain('w-[380px]');
    expect(openHtml).toContain('xl:w-[420px]');
    expect(openHtml).toContain('border-l');
    expect(openHtml).toContain('bg-card');
    expect(openHtml).toContain('sticky top-12');
    expect(openHtml).toContain('data-testid="vy-drawer-close"');
    expect(openHtml).toContain('min-h-11 min-w-11');
    expect(openHtml).toContain('data-slot="vy-drawer-body"');
    expect(openHtml).toContain('data-testid="vy-drawer-ready"');
    expect(openHtml).toContain('data-testid="vy-drawer-today-summary"');
    expect(openHtml).not.toContain('data-slot="sheet"');
    expect(openHtml).not.toContain('data-slot="sheet-overlay"');
    expect(openHtml).not.toContain('role="dialog"');
    expect(openHtml).not.toContain('data-mode="sheet"');
    expect(openHtml.match(/data-testid="vy-drawer"/g)?.length).toBe(1);

    const closedHtml = render('vi', <VyDrawer {...baseProps} open={false} />);
    expect(closedHtml).toBe('');
  });

  it('renders slide-over <Sheet> on mobile/tablet (< 1024px) and SSR', () => {
    for (const stubMobile of [false, true]) {
      vi.unstubAllGlobals();
      if (stubMobile) stubViewport(false);

      const openHtml = render('en', <VyDrawer {...baseProps} open />);
      expect(openHtml).toContain('data-slot="sheet"');
      expect(openHtml).toContain('role="dialog"');
      expect(openHtml).toContain('data-testid="vy-drawer"');
      expect(openHtml).toContain('data-mode="sheet"');
      expect(openHtml).toContain('data-slot="vy-drawer-body"');
      expect(openHtml).toContain('data-testid="vy-drawer-ready"');
      expect(openHtml).not.toContain('<aside');
      expect(openHtml).not.toContain('data-mode="docked"');
      expect(openHtml.match(/data-testid="vy-drawer"/g)?.length).toBe(1);

      const closedHtml = render('en', <VyDrawer {...baseProps} open={false} />);
      expect(closedHtml).toBe('');
    }
  });
});
