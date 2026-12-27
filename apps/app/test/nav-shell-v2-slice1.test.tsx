// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Navigation & Shell v2 Slice 1 (#13300):
// - Shared --shell-topbar-h token in styles.css (3.75rem mobile, 2.5rem desktop md+)
// - Desktop (>= xl) Customer Inbox zero-dead-header layout (header/footer docked in Col 1 InboxFacetRail)
// - Desktop subsidebar NavItemPinMenu hover/focus overlay so labels never lose 24px at rest in w-56
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  search: {} as Record<string, unknown>,
  split: true,
  modules: ['kernel', 'social', 'crm', 'marketing'] as string[],
}));

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query.includes('96rem') ? false : state.split),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: state.modules,
    channels: { oauth: [], sandbox: false },
    supportUrl: 'mailto:support@example.com',
    statusPage: false,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
}));

vi.mock('../src/components/conversation-contact-panel.tsx', () => ({
  ContactPanel: () => <div data-testid="contact-panel-stub" />,
}));

vi.mock('../src/components/conversation-inbox.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/conversation-inbox.tsx')>();
  return {
    ...actual,
    useMe: () => ({
      userId: 'u1',
      orgSlug: 'acme',
      members: [{ userId: 'u1', displayName: 'Owner', email: 'owner@example.com' }],
      canWrite: true,
      canWriteDirect: true,
      isAdmin: true,
    }),
    ConversationThread: () => <div data-testid="conversation-thread-stub" />,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.search,
    useLocation: () => ({ pathname: '/acme/social' }),
    useNavigate: () => vi.fn(),
    useRouter: () => ({ preloadRoute: () => Promise.resolve() }),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
      [k: string]: unknown;
    }) => {
      const { activeOptions: _a, search: _s, ...anchor } = rest;
      return createElement('a', { href: to.replace('$slug', params?.slug ?? ''), className, ...anchor }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, typeof opts?.input === 'function' ? (opts.input as (cursor: undefined) => unknown)(undefined) : (opts?.input ?? {})],
            initialPageParam: undefined,
            getNextPageParam: () => undefined,
            queryFn: () => Promise.resolve({ conversations: [], more: false }),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    clientForOrg: () => node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

const { SocialInboxPage } = await import('../src/routes/social-inbox.tsx');
const { ShellNav } = await import('../src/components/app-nav.tsx');

describe('Navigation & Shell v2 Slice 1 (#13300)', () => {
  beforeEach(() => {
    state.search = {};
    state.split = true;
    state.modules = ['kernel', 'social', 'crm', 'marketing'];
    setOrgModules(null);
    state.qc.clear();
    state.qc.setQueryData(['org', 'get'], { role: 'owner', members: [], conversationAddress: null });
    state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'acme', role: 'owner' }] });
  });

  afterEach(() => {
    setOrgModules(null);
    setActiveLocale('vi');
  });

  it('defines --shell-topbar-h in styles.css and eliminates hardcoded 3rem/3.5rem/48px shell height offsets across coupled workspaces', () => {
    const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    expect(css).toContain('--shell-topbar-h: 3.75rem;');
    expect(css).toMatch(/@media\s*\(min-width:\s*768px\)\s*\{\s*:root\s*\{\s*--shell-topbar-h:\s*2\.5rem;/);

    const coupledFiles = [
      '../src/components/global-top-bar.tsx',
      '../src/components/app-rail.tsx',
      '../src/components/vy-drawer.tsx',
      '../src/routes/org-layout.tsx',
      '../src/routes/vy-workspace.tsx',
      '../src/routes/calendar.tsx',
      '../src/routes/messenger.tsx',
      '../src/routes/social-inbox.tsx',
      '../src/routes/deals.tsx',
      '../src/routes/projects.tsx',
      '../src/routes/my-work.tsx',
    ];
    for (const rel of coupledFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(src, `${rel} must not hardcode 100dvh-3rem`).not.toContain('100dvh-3rem');
      expect(src, `${rel} must not hardcode 100dvh-3.5rem`).not.toContain('100dvh-3.5rem');
      expect(src, `${rel} must not hardcode 100dvh-48px`).not.toContain('100dvh-48px');
    }
  });

  it('omits <header data-inbox-intro> on desktop (>= xl) and docks title, CRM switcher, availability, and settings inside Col 1 InboxFacetRail', () => {
    state.split = true;
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SocialInboxPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toMatch(/<header\b[^>]*data-inbox-intro/);
    expect(html).not.toContain('<header');
    expect(html).toContain('xl:h-[max(34rem,calc(100dvh-var(--shell-topbar-h)))]');
    expect(html).toContain('data-testid="inbox-facets"');
    expect(html).toContain('data-testid="inbox-facets-header"');
    expect(html).toMatch(/<h1[^>]*>Hộp thư<\/h1>/);
    expect(html).toContain('data-testid="crm-inbox-switcher"');
    expect(html).toContain('data-testid="inbox-facets-footer"');
    expect(html).toContain('data-testid="inbox-settings-trigger"');
  });

  it('overlays desktop subsidebar pin trigger on hover/focus instead of reserving resting horizontal width inside w-56', () => {
    setActiveLocale('vi');
    const apps = installedApps(Object.keys(MODULE_SCREENS));
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={apps}
            app="marketing"
            badges={{}}
            orgs={[{ orgId: '1', slug: 'acme', name: 'Acme' }]}
            email="owner@example.com"
            onOpenPalette={() => undefined}
            paletteKeys="Ctrl K"
            mode="sidebar"
            pinnedPaths={new Set()}
            onTogglePin={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const pinButton = html.match(/<button[^>]*data-testid="nav-pin-trigger-[^"]+"[^>]*>/)?.[0] ?? '';
    expect(pinButton).not.toBe('');
    expect(pinButton).toContain('md:absolute');
    expect(pinButton).toContain('md:right-1');
    expect(pinButton).toContain('md:opacity-0');
    expect(pinButton).toContain('md:group-hover/nav-item:opacity-100');
    expect(pinButton).toContain('md:group-focus-within/nav-item:opacity-100');
    expect(pinButton).toContain('pointer-coarse:opacity-100');
  });
});
