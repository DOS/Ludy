// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for Unified Ludy Inbox (#11990):
// module gating, unread badge aggregation, 256px sub-sidebar geometry, >= 44px mobile targets,
// tab switching, empty/loading states, and zero unauthorized queries for disabled modules.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { DESKTOP_SUB_SIDEBAR_WIDTH_CLASS } from '../src/lib/sidebar-rail.ts';
import {
  aggregateInboxCounts,
  countReportDeclinedQuotes,
  formatInboxBadge,
  isEmailIssueStatus,
  isExactInboxRootPath,
  isInboxWorkspacePath,
  isQuoteActionNeeded,
  isRecentDeclinedQuote,
  isRecentEmailIssue,
  isSignEnvelopeActionNeeded,
  resolveInboxCategory,
  sortUnifiedStream,
  visibleInboxCategories,
} from '../src/lib/unified-inbox.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'social', 'email', 'crm', 'sign'] as string[],
  search: {} as { status?: string; category?: string },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.search,
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      [key: string]: unknown;
    }) => {
      const href = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k === 'aria-current' || k.startsWith('data-')) domProps[k] = v;
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => false };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false }),
  oauthSignInConfig: () => null,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: null }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Acme Co', isDefault: true }], settled: true }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  return { ...real, useReviewShortcuts: () => undefined };
});

const { UnifiedInboxSidebar } = await import('../src/components/unified-inbox-panels.tsx');
const { InboxPage } = await import('../src/routes/inbox.tsx');

function renderWithProviders(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.qc.clear();
  state.modules = ['kernel', 'finance', 'social', 'email', 'crm', 'sign'];
  state.search = {};
});

describe('unified-inbox pure helpers (#11990)', () => {
  it('matches inbox workspace and exact root paths cleanly without false positives', () => {
    expect(isInboxWorkspacePath('/acme/inbox')).toBe(true);
    expect(isInboxWorkspacePath('/acme/inbox/')).toBe(true);
    expect(isInboxWorkspacePath('/acme/inbox/prop-1')).toBe(true);
    expect(isInboxWorkspacePath('/o/acme/inbox')).toBe(true);
    expect(isInboxWorkspacePath('/acme/social/inbox')).toBe(false);
    expect(isInboxWorkspacePath('/acme/inbox-archive')).toBe(false);

    expect(isExactInboxRootPath('/acme/inbox')).toBe(true);
    expect(isExactInboxRootPath('/acme/inbox/')).toBe(true);
    expect(isExactInboxRootPath('/o/acme/inbox')).toBe(true);
    expect(isExactInboxRootPath('/acme/inbox/prop-1')).toBe(false);
    expect(isExactInboxRootPath('/acme/social/inbox')).toBe(false);
  });

  it('gates visible categories and resolves fallback safely when modules are disabled', () => {
    expect(visibleInboxCategories(['kernel'])).toEqual(['all', 'approvals']);
    expect(visibleInboxCategories(['kernel', 'social'])).toEqual(['all', 'approvals', 'social']);
    expect(visibleInboxCategories(['kernel', 'email'])).toEqual(['all', 'approvals', 'email']);
    expect(visibleInboxCategories(['kernel', 'crm'])).toEqual(['all', 'approvals', 'quotes-esign']);
    expect(visibleInboxCategories(['kernel', 'sign'])).toEqual(['all', 'approvals', 'quotes-esign']);
    expect(visibleInboxCategories(['kernel', 'social', 'email', 'crm', 'sign'])).toEqual([
      'all',
      'approvals',
      'social',
      'email',
      'quotes-esign',
    ]);

    expect(resolveInboxCategory('social', ['kernel', 'finance'])).toBe('all');
    expect(resolveInboxCategory('email', ['kernel', 'social'])).toBe('all');
    expect(resolveInboxCategory('quotes-esign', ['kernel'])).toBe('all');
    expect(resolveInboxCategory('quotes-esign', ['kernel', 'sign'])).toBe('quotes-esign');
    expect(resolveInboxCategory(undefined, ['kernel'])).toBe('all');
  });

  it('aggregates counts strictly for enabled modules and formats badge caps cleanly', () => {
    const allEnabled = aggregateInboxCounts({
      modules: ['kernel', 'finance', 'social', 'email', 'crm', 'sign'],
      pendingApprovals: 3,
      failedJobs: 1,
      socialUnread: 4,
      socialAttention: 2,
      socialReviews: 1,
      emailIssues: 2,
      quotesAction: 3,
      esignAction: 1,
    });
    expect(allEnabled).toEqual({
      all: 17,
      approvals: 4,
      social: 7,
      email: 2,
      quotesEsign: 4,
    });

    // Disabled modules must never leak counts into category or total badges.
    const kernelOnly = aggregateInboxCounts({
      modules: ['kernel'],
      pendingApprovals: 2,
      failedJobs: -5,
      socialUnread: 10,
      socialAttention: 5,
      socialReviews: 3,
      emailIssues: 4,
      quotesAction: 6,
      esignAction: 2,
    });
    expect(kernelOnly).toEqual({
      all: 2,
      approvals: 2,
      social: 0,
      email: 0,
      quotesEsign: 0,
    });

    expect(formatInboxBadge(0)).toBeNull();
    expect(formatInboxBadge(-3)).toBeNull();
    expect(formatInboxBadge(9)).toBe(9);
    expect(formatInboxBadge(99)).toBe(99);
    expect(formatInboxBadge(100)).toBe('99+');
  });

  it('identifies actionable email/quote/eSign statuses and sorts unified stream newest-first', () => {
    expect(isEmailIssueStatus('bounced')).toBe(true);
    expect(isEmailIssueStatus('complained')).toBe(true);
    expect(isEmailIssueStatus('failed')).toBe(true);
    expect(isEmailIssueStatus('delivered')).toBe(false);

    expect(isQuoteActionNeeded({ status: 'declined' })).toBe(true);
    expect(isQuoteActionNeeded({ status: 'sent' })).toBe(true);
    expect(isQuoteActionNeeded({ status: 'accepted' })).toBe(false);

    expect(isSignEnvelopeActionNeeded({ status: 'declined', declineAcknowledgedAt: null })).toBe(true);
    expect(isSignEnvelopeActionNeeded({ status: 'declined', declineAcknowledgedAt: '2026-12-01T00:00:00Z' })).toBe(false);
    expect(isSignEnvelopeActionNeeded({ status: 'in_progress' })).toBe(true);
    expect(isSignEnvelopeActionNeeded({ status: 'completed' })).toBe(false);

    const nowMs = Date.parse('2026-12-23T00:00:00Z');
    // Old quote created 45 days ago but declined recently counts as actionable; stale declines > 30d do not.
    expect(isRecentDeclinedQuote({ status: 'declined', updatedAt: '2026-12-20T00:00:00Z' }, nowMs)).toBe(true);
    expect(isRecentDeclinedQuote({ status: 'declined', updatedAt: '2026-10-01T00:00:00Z' }, nowMs)).toBe(false);
    // Email alerts also enforce the 30-day recency window so historical campaign bounces never stick badges at 99+.
    expect(isRecentEmailIssue({ status: 'bounced', updatedAt: '2026-12-20T00:00:00Z' }, nowMs)).toBe(true);
    expect(isRecentEmailIssue({ status: 'bounced', updatedAt: '2026-10-01T00:00:00Z' }, nowMs)).toBe(false);
    expect(isRecentEmailIssue({ status: 'delivered', updatedAt: '2026-12-20T00:00:00Z' }, nowMs)).toBe(false);
    expect(
      countReportDeclinedQuotes({
        byStatus: [{ status: 'declined', count: 2 }],
        byCurrency: [
          { byStatus: [{ status: 'declined', count: 2 }] },
          { byStatus: [{ status: 'declined', count: 3 }] },
        ],
      }),
    ).toBe(5);

    const sorted = sortUnifiedStream([
      { id: 'b', source: 'email', title: 'B', subtitle: '', badge: 'Failed', tone: 'destructive', timestamp: '2026-12-20T08:00:00Z', target: { to: '/$slug/email' } },
      { id: 'a', source: 'social', title: 'A', subtitle: '', badge: 'Social', tone: 'warning', timestamp: '2026-12-21T09:00:00Z', target: { to: '/$slug/social/inbox', search: { c: 'c1' } } },
      { id: 'c', source: 'quote', title: 'C', subtitle: '', badge: 'Declined', tone: 'warning', timestamp: null, target: { to: '/$slug/deals/$dealId', dealId: 'd1' } },
    ]);
    expect(sorted.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('UnifiedInboxSidebar (#11990)', () => {
  it('renders 256px desktop sub-sidebar, >= 44px mobile tabs, module gating, and badges', () => {
    const html = renderWithProviders(
      <UnifiedInboxSidebar
        slug="acme"
        activeCategory="social"
        modules={['kernel', 'finance', 'social']}
        counts={{ all: 6, approvals: 2, social: 4, email: 0, quotesEsign: 0 }}
        onSelectCategory={vi.fn()}
      />,
      'en',
    );

    expect(html).toContain('data-testid="unified-inbox-sidebar"');
    expect(html).toContain(DESKTOP_SUB_SIDEBAR_WIDTH_CLASS);
    expect(html).toContain('data-testid="unified-inbox-mobile-nav"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="inbox-category-all"');
    expect(html).toContain('data-testid="inbox-category-approvals"');
    expect(html).toContain('data-testid="inbox-category-social"');
    // Disabled modules are cleanly omitted.
    expect(html).not.toContain('data-testid="inbox-category-email"');
    expect(html).not.toContain('data-testid="inbox-category-quotes-esign"');
    // Active state and badge rendering.
    expect(html).toContain('data-testid="inbox-category-badge-social"');
    expect(html).toContain('href="/acme/documents"');
  });
});

describe('Unified InboxPage category switching & rendering (#11990)', () => {
  function seedBase() {
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], baseCurrency: 'VND', inboundAddress: 'hd@example.com' });
    state.qc.setQueryData(['files', 'recent'], []);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending' }], []);
    state.qc.setQueryData(['inbox', 'raised', {}], { total: 0, items: [] });
    state.qc.setQueryData(['conversations', 'counts', {}], { new: 1, pending: 2, resolved: 0, unread: 3 });
    state.qc.setQueryData(['conversations', 'list', { status: 'new', limit: 20 }], {
      conversations: [
        {
          id: 'conv-1',
          kind: 'dm',
          status: 'new',
          preview: 'Hello, need quote update',
          unread: true,
          lastMessageAt: '2026-12-22T10:00:00Z',
          channel: { connectionId: 'ch-1', provider: 'facebook', displayName: 'Acme Page' },
          contact: { displayName: 'Minh', partyName: 'Minh Nguyen', idTail: '1234' },
        },
      ],
      more: false,
    });
    state.qc.setQueryData(['social', 'attentionInbox', {}], { total: 0, channels: [], posts: [] });
    state.qc.setQueryData(['social', 'reviewInbox', {}], { total: 0, items: [] });
    const recentIso = new Date().toISOString();
    state.qc.setQueryData(['email', 'messages', { status: 'bounced', limit: 20, offset: 0 }], {
      messages: [
        {
          id: 'em-1',
          toAddress: 'buyer@example.com',
          status: 'bounced',
          templateKey: 'campaign_dec',
          errorCode: '550',
          updatedAt: recentIso,
        },
      ],
      total: 1,
    });
    state.qc.setQueryData(['email', 'messages', { status: 'complained', limit: 20, offset: 0 }], { messages: [], total: 0 });
    state.qc.setQueryData(['email', 'messages', { status: 'failed', limit: 20, offset: 0 }], { messages: [], total: 0 });
    state.qc.setQueryData(['conversations', 'list', { kind: 'email', status: 'new', limit: 20 }], { conversations: [], more: false });
    state.qc.setQueryData(['crm', 'quotes', 'list', { status: 'declined', limit: 20 }], {
      items: [
        {
          id: 'q-1',
          dealId: 'd-1',
          dealTitle: 'Annual Plan',
          partyName: 'Cong ty ABC',
          number: 'BG-2026-01',
          status: 'declined',
          total: '15000000',
          currency: 'VND',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: recentIso,
        },
      ],
      next: null,
    });
    state.qc.setQueryData(['crm', 'quotes', 'list', { status: 'sent', limit: 20 }], { items: [], next: null });
    state.qc.setQueryData(['sign', 'envelope', 'list', { status: 'declined', limit: 20 }], { items: [] });
    state.qc.setQueryData(['sign', 'envelope', 'list', { status: 'in_progress', limit: 20 }], {
      items: [
        {
          id: 'env-1',
          title: 'Service Agreement MSA',
          status: 'in_progress',
          updatedAt: '2026-12-22T07:00:00Z',
        },
      ],
    });
    state.qc.setQueryData(['sign', 'envelope', 'list', { status: 'sent', limit: 20 }], { items: [] });
  }

  it('renders unified cross-channel stream on All and category panels on Social, Email, and Quotes & eSign', () => {
    seedBase();

    state.search = {};
    const allHtml = renderWithProviders(<InboxPage />, 'en');
    expect(allHtml).toContain('data-testid="unified-inbox-workspace"');
    expect(allHtml).toContain('data-testid="unified-all-stream"');
    expect(allHtml).toContain('Minh Nguyen');
    expect(allHtml).toContain('buyer@example.com');
    expect(allHtml).toContain('BG-2026-01');
    expect(allHtml).toContain('Service Agreement MSA');

    state.search = { category: 'social' };
    const socialHtml = renderWithProviders(<InboxPage />, 'en');
    expect(socialHtml).toContain('data-testid="unified-inbox-social-panel"');
    expect(socialHtml).toContain('Minh Nguyen');
    expect(socialHtml).toContain('href="/acme/social/inbox"');

    state.search = { category: 'email' };
    const emailHtml = renderWithProviders(<InboxPage />, 'en');
    expect(emailHtml).toContain('data-testid="unified-inbox-email-panel"');
    expect(emailHtml).toContain('buyer@example.com');
    expect(emailHtml).toContain('href="/acme/email"');

    state.search = { category: 'quotes-esign' };
    const quotesHtml = renderWithProviders(<InboxPage />, 'en');
    expect(quotesHtml).toContain('data-testid="unified-inbox-quotes-esign-panel"');
    expect(quotesHtml).toContain('BG-2026-01');
    expect(quotesHtml).toContain('Service Agreement MSA');
    expect(quotesHtml).toContain('href="/acme/deals/d-1"');
    expect(quotesHtml).toContain('href="/acme/sign/envelopes/env-1"');
  });

  it('renders matched loading skeletons and falls back safely when a requested module is disabled', () => {
    state.modules = ['kernel', 'finance'];
    state.search = { category: 'social' };
    const fallbackHtml = renderWithProviders(<InboxPage />, 'en');
    // Social module is disabled: falls back to All/Approvals without rendering Social panel.
    expect(fallbackHtml).not.toContain('data-testid="unified-inbox-social-panel"');
    expect(fallbackHtml).not.toContain('data-testid="inbox-category-social"');

    // When Social is enabled and data is not yet seeded, matched loading skeleton renders (zero CLS).
    state.modules = ['kernel', 'social'];
    state.search = { category: 'social' };
    const loadingHtml = renderWithProviders(<InboxPage />, 'en');
    expect(loadingHtml).toContain('data-testid="unified-inbox-social-panel"');
    expect(loadingHtml).toContain('data-testid="unified-inbox-skeleton"');
  });

  it('shows managers-only hint for non-manager roles on Email tab and counts only new Social threads', () => {
    seedBase();
    state.qc.setQueryData(['org', 'get'], { role: 'member', permissions: [], baseCurrency: 'VND', inboundAddress: 'hd@example.com' });
    state.search = { category: 'email' };
    const memberEmailHtml = renderWithProviders(<InboxPage />, 'en');
    expect(memberEmailHtml).toContain('data-testid="email-managers-only-hint"');
    // Social badge reflects counts.new (1), not counts.unread (3) which includes pending threads.
    expect(memberEmailHtml).toMatch(/data-testid="inbox-category-badge-social"[^>]*>1</);
  });
});
