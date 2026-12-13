// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for VyDrawer (#7940, #8388): verifies desktop (>= 1024px) keeps a smooth-animated
// non-modal docked <aside> mounted with `inert` when closed and compact non-repetitive copy,
// while mobile/tablet (< 1024px) and SSR fall back to <Sheet>.
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient, pathname: '/o/acme/overview' }));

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
  useLocation: () => ({ pathname: apiState.pathname }),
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
  apiState.pathname = '/o/acme/overview';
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

  it('renders smooth-animated non-modal docked <aside> on desktop >= 1024px with compact header and inert closed state (#8388)', () => {
    stubViewport(true);
    const openHtml = render('vi', <VyDrawer {...baseProps} orgId="00000000-0000-7000-8000-000000000010" open />);

    expect(openHtml).toContain('<aside');
    expect(openHtml).toContain('data-testid="vy-drawer"');
    expect(openHtml).toContain('data-mode="docked"');
    expect(openHtml).toContain('data-state="open"');
    expect(openHtml).toContain('transition-[width,opacity]');
    expect(openHtml).toContain('duration-200');
    expect(openHtml).toContain('ease-out');
    expect(openHtml).toContain('motion-reduce:transition-none');
    expect(openHtml).toContain('overflow-hidden');
    expect(openHtml).toContain('w-[380px]');
    expect(openHtml).toContain('xl:w-[420px]');
    expect(openHtml).toContain('opacity-100');
    expect(openHtml).toContain('border-l');
    expect(openHtml).toContain('bg-card');
    expect(openHtml).toContain('sticky top-12');
    expect(openHtml).toContain('aria-hidden="false"');
    expect(openHtml).not.toContain(' inert=""');
    expect(openHtml).toContain('data-testid="vy-drawer-close"');
    expect(openHtml).toContain('min-h-11 min-w-11');
    expect(openHtml).toContain('data-slot="vy-drawer-body"');
    expect(openHtml).toContain('data-testid="vy-drawer-today-summary"');
    // Compact single-row header: Vy identity shown once, sr-only h2 preserves heading order before h3 sections,
    // and no redundant readyHint/disclaimer boxes.
    expect(openHtml).toContain('<h2 class="sr-only">');
    expect(openHtml.match(/data-testid="coworker-attribution"/g)?.length).toBe(1);
    expect(openHtml).not.toContain('data-testid="vy-drawer-ready"');
    expect(openHtml).not.toContain('data-testid="vy-drawer-status"');
    expect(openHtml).not.toContain('data-testid="coworker-chat-disclaimer"');
    expect(openHtml).not.toContain('data-slot="sheet"');
    expect(openHtml).not.toContain('data-slot="sheet-overlay"');
    expect(openHtml).not.toContain('role="dialog"');
    expect(openHtml).not.toContain('data-mode="sheet"');
    expect(openHtml.match(/data-testid="vy-drawer"/g)?.length).toBe(1);

    const closedHtml = render('vi', <VyDrawer {...baseProps} orgId="00000000-0000-7000-8000-000000000010" open={false} />);
    expect(closedHtml).toContain('<aside');
    expect(closedHtml).toContain('data-testid="vy-drawer"');
    expect(closedHtml).toContain('data-mode="docked"');
    expect(closedHtml).toContain('data-state="closed"');
    expect(closedHtml).toContain('w-0');
    expect(closedHtml).toContain('opacity-0');
    expect(closedHtml).toContain('border-l-0');
    expect(closedHtml).toContain('pointer-events-none');
    expect(closedHtml).toContain('aria-hidden="true"');
    expect(closedHtml).toContain('inert=""');
    // Closed docked rail keeps its transition wrapper mounted without leaking inner attribution or AiMeter DOM.
    expect(closedHtml).not.toContain('data-testid="coworker-attribution"');
    expect(closedHtml).not.toContain('data-testid="ai-meter"');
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
      expect(openHtml).toContain('data-slot="sheet-title"');
      expect(openHtml).toContain('sr-only');
      expect(openHtml).not.toContain('data-slot="sheet-description"');
      expect(openHtml).not.toContain('data-testid="vy-drawer-ready"');
      expect(openHtml).not.toContain('<aside');
      expect(openHtml).not.toContain('data-mode="docked"');
      expect(openHtml.match(/data-testid="vy-drawer"/g)?.length).toBe(1);

      const closedHtml = render('en', <VyDrawer {...baseProps} open={false} />);
      expect(closedHtml).toBe('');
    }
  });

  it('shows compact Finance contextual quick-prompt chips only on Finance screens without reintroducing disclaimers (#8434)', () => {
    stubViewport(true);

    // Non-Finance route: Finance quick-prompt chips stay hidden.
    apiState.pathname = '/o/acme/overview';
    const overviewHtml = render('vi', <VyDrawer {...baseProps} orgId="00000000-0000-7000-8000-000000000010" open />);
    expect(overviewHtml).not.toContain('data-testid="vy-drawer-finance-prompts"');

    // Finance route: shows all 4 compact Finance quick-prompt chips inside the single Vy drawer.
    apiState.pathname = '/o/acme/inbox';
    const financeHtml = render('vi', <VyDrawer {...baseProps} orgId="00000000-0000-7000-8000-000000000010" open />);
    expect(financeHtml).toContain('data-testid="vy-drawer-finance-prompts"');
    expect(financeHtml).toContain('data-testid="vy-finance-prompt-apAr"');
    expect(financeHtml).toContain('data-testid="vy-finance-prompt-cashflow30d"');
    expect(financeHtml).toContain('data-testid="vy-finance-prompt-monthClose"');
    expect(financeHtml).toContain('data-testid="vy-finance-prompt-marginRisk"');
    expect(financeHtml).not.toContain('data-testid="coworker-chat-switcher"');
    expect(financeHtml).not.toContain('data-testid="coworker-chat-disclaimer"');
    expect(financeHtml.match(/data-testid="coworker-attribution"/g)?.length).toBe(1);

    // Without vy.use permission or without finance module: Finance quick-prompt chips stay hidden.
    const noPermHtml = render('en', <VyDrawer {...baseProps} canUseVy={false} open />);
    expect(noPermHtml).not.toContain('data-testid="vy-drawer-finance-prompts"');

    const noFinanceModuleHtml = render('en', <VyDrawer {...baseProps} modules={['kernel', 'notes']} open />);
    expect(noFinanceModuleHtml).not.toContain('data-testid="vy-drawer-finance-prompts"');
  });
});
