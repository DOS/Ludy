// SPDX-License-Identifier: AGPL-3.0-only
// Elevated top-header CRM workspace navigation on Customer Inbox (#13245):
// shows Hộp thư (aria-current="page"), Liên hệ, Deals, and Lịch hẹn in <header data-inbox-intro>
// when crm module is installed, keeps sr-only <h1> to avoid duplicate "Hộp thư" text,
// preserves visible <h1> when crm module is off, and enforces >= 44px mobile touch targets.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  aiEnabled: false,
  modules: ['kernel', 'social', 'crm'] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.resolve({}) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: state.aiEnabled,
    modules: state.modules,
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.search,
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      search,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace('$slug', params?.slug ?? '');
      const entries = search
        ? Object.entries(search)
            .filter(([, v]) => v !== undefined && v !== '')
            .map(([k, v]) => [k, String(v)] as [string, string])
        : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/components/conversation-inbox-screen.tsx', () => ({
  AvailabilityControl: () => <div data-testid="availability-stub" />,
  InboxScreen: () => <div data-testid="inbox-screen-stub" />,
}));

const { SocialInboxPage } = await import('../src/routes/social-inbox.tsx');

function seed(role: 'owner' | 'admin' | 'member' | 'viewer' = 'owner') {
  state.qc.clear();
  state.qc.setQueryData(['org', 'get'], { role, members: [], conversationAddress: null });
  state.qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [{ slug: 'acme', role }] });
}

const renderPage = (locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <SocialInboxPage />
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('Customer Inbox promoted top CRM workspace nav (#13245)', () => {
  beforeEach(() => {
    state.search = {};
    state.aiEnabled = false;
    state.modules = ['kernel', 'social', 'crm'];
    setOrgModules(null);
    seed('owner');
  });

  afterEach(() => {
    setOrgModules(null);
  });

  it('renders Hộp thư (aria-current="page"), Liên hệ, Deals, and Lịch hẹn in the top header when crm module is installed', () => {
    const viHtml = renderPage('vi');
    expect(viHtml).toContain('data-testid="crm-inbox-top-nav"');
    expect(viHtml).toContain('aria-label="Điều hướng CRM"');
    expect(viHtml).toContain('<h1 class="sr-only">Hộp thư</h1>');
    expect(viHtml).toContain('overflow-x-clip');
    expect(viHtml).toContain('max-md:min-h-11 pointer-coarse:min-h-11');

    // Canonical order and links with active aria-current="page" only on Hộp thư.
    const inboxIdx = viHtml.indexOf('data-testid="crm-inbox-nav-socialInbox"');
    const contactsIdx = viHtml.indexOf('data-testid="crm-inbox-nav-contacts"');
    const dealsIdx = viHtml.indexOf('data-testid="crm-inbox-nav-deals"');
    const bookingsIdx = viHtml.indexOf('data-testid="crm-inbox-nav-bookings"');
    expect(inboxIdx).toBeGreaterThan(-1);
    expect(contactsIdx).toBeGreaterThan(inboxIdx);
    expect(dealsIdx).toBeGreaterThan(contactsIdx);
    expect(bookingsIdx).toBeGreaterThan(dealsIdx);

    expect(viHtml).toMatch(/<a[^>]*href="\/acme\/social\/inbox"[^>]*aria-current="page"[^>]*data-testid="crm-inbox-nav-socialInbox"|<a[^>]*aria-current="page"[^>]*data-testid="crm-inbox-nav-socialInbox"[^>]*href="\/acme\/social\/inbox"/);
    expect(viHtml).toContain('href="/acme/contacts"');
    expect(viHtml).toContain('href="/acme/deals"');
    expect(viHtml).toContain('href="/acme/bookings"');
    expect(viHtml).toContain('<span>Hộp thư</span>');
    expect(viHtml).toContain('<span>Liên hệ</span>');
    expect(viHtml).toContain('<span>Deals</span>');
    expect(viHtml).toContain('<span>Lịch hẹn</span>');
    expect((viHtml.match(/aria-current="page"/g) ?? []).length).toBe(1);

    const enHtml = renderPage('en');
    expect(enHtml).toContain('aria-label="CRM navigation"');
    expect(enHtml).toContain('<h1 class="sr-only">Inbox</h1>');
    expect(enHtml).toContain('<span>Inbox</span>');
    expect(enHtml).toContain('<span>Contacts</span>');
    expect(enHtml).toContain('<span>Deals</span>');
    expect(enHtml).toContain('<span>Bookings</span>');
  });

  it('keeps the standalone visible <h1> and omits the CRM top nav when crm module is disabled', () => {
    state.modules = ['kernel', 'social'];
    const viHtml = renderPage('vi');
    expect(viHtml).not.toContain('data-testid="crm-inbox-top-nav"');
    expect(viHtml).not.toContain('<h1 class="sr-only">');
    expect(viHtml).toMatch(/<h1[^>]*>Hộp thư<\/h1>/);

    const enHtml = renderPage('en');
    expect(enHtml).not.toContain('data-testid="crm-inbox-top-nav"');
    expect(enHtml).toMatch(/<h1[^>]*>Inbox<\/h1>/);
  });

  it('respects org-level module overrides and viewer role visibility', () => {
    seed('viewer');
    setOrgModules(['kernel', 'social']);
    expect(renderPage('vi')).not.toContain('data-testid="crm-inbox-top-nav"');

    setOrgModules(['kernel', 'social', 'crm']);
    const html = renderPage('vi');
    expect(html).toContain('data-testid="crm-inbox-top-nav"');
    expect(html).toContain('href="/acme/contacts"');
    expect(html).toContain('href="/acme/deals"');
    expect(html).toContain('href="/acme/bookings"');
  });
});
