// SPDX-License-Identifier: AGPL-3.0-only
// Frontend tests for Social Listening & Review Alerts UI, BYO sources, Hộp thư urgent strip, and Vy-only guard (#9894 Slice 2).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SocialListeningItem, SocialListeningItemsSummary, SocialListeningSource } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { buildWebhookCurlSnippet, parseKeywordList, parseSocialListeningSearch, safeExternalUrl } from '../src/lib/social-listening.ts';
import { notificationTarget } from '../src/lib/social-notifications.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  aiEnabled: true,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  summary: {
    openCount: 4,
    urgentCount: 2,
    negative24h: 3,
    total7d: 10,
    bySentiment: {
      unclassified: 0,
      positive: 1,
      neutral: 0,
      negative: 1,
      urgent_complaint: 2,
    },
  } satisfies SocialListeningItemsSummary,
  sources: [] as SocialListeningSource[],
  items: [] as SocialListeningItem[],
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
    modules: ['kernel', 'social', 'crm'],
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
      const base = to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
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

vi.mock('../src/components/conversation-inbox-screen.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/conversation-inbox-screen.tsx')>();
  return {
    ...actual,
    InboxScreen: () => <div data-testid="inbox-screen-stub" />,
    AvailabilityControl: () => <div data-testid="availability-stub" />,
  };
});

import { SocialListeningPage } from '../src/routes/social-listening.tsx';
import { SocialInboxPage } from '../src/routes/social-inbox.tsx';

function renderWithProviders(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Social Listening UI & Hộp thư urgent alert strip (#9894 Slice 2)', () => {
  const convId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.aiEnabled = true;
    state.role = 'owner';
    state.summary = {
      openCount: 4,
      urgentCount: 2,
      negative24h: 3,
      total7d: 10,
      bySentiment: {
        unclassified: 0,
        positive: 1,
        neutral: 0,
        negative: 1,
        urgent_complaint: 2,
      },
    };
    state.sources = [
      {
        id: sourceId,
        kind: 'rss',
        name: 'Tin tức ngành',
        secretHint: null,
        feedUrl: 'https://news.example.com/rss.xml',
        connectionIds: [],
        keywords: ['Ludy Coffee'],
        negativeKeywords: ['hỏng'],
        spikeThreshold: 3,
        enabled: true,
        paused: false,
        failures: 2,
        lastEventAt: '2026-12-19T00:00:00.000Z',
        lastCheckedAt: '2026-12-19T00:10:00.000Z',
        lastError: 'timeout',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-19T00:10:00.000Z',
      },
    ];
    state.items = [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        sourceId,
        ingestChannel: 'owned_scan',
        sourceLabel: 'Facebook Comments',
        externalId: 'owned:m1',
        platform: 'facebook',
        itemKind: 'owned_comment',
        authorName: 'Minh Khôi',
        authorHandle: 'minhkhoi',
        title: '<script>alert(1)</script> Đơn bị trễ',
        body: '<img src=x onerror=alert(1)> Giao hàng quá chậm và bị hỏng!',
        externalUrl: 'https://reviews.example.com/item/1',
        rating: 1,
        publishedAt: '2026-12-19T00:05:00.000Z',
        sentiment: 'urgent_complaint',
        triageSource: 'rules',
        matchedKeywords: ['hỏng'],
        aiReason: 'Khách khiếu nại hàng giao hỏng, cần xử lý ngay.',
        aiReplyDraft: 'Chào anh Minh Khôi, shop rất xin lỗi về sự cố giao hàng.',
        aiSuggestCrmFollowup: true,
        aiTriagedAt: '2026-12-19T00:06:00.000Z',
        status: 'open',
        triageNote: null,
        decidedBy: null,
        decidedAt: null,
        conversationId: convId,
        partyId: null,
        taskId: null,
        tainted: true,
        actorOrigin: 'system',
        createdAt: '2026-12-19T00:05:00.000Z',
        updatedAt: '2026-12-19T00:06:00.000Z',
      },
    ];

    state.qc.setQueryData(['me', 'get'], {
      user: { id: 'u1', email: 'owner@acme.test', name: 'Chủ shop' },
      orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: state.role }],
    });
    state.qc.setQueryData(['social', 'listening', 'items', 'summary'], state.summary);
    state.qc.setQueryData(['social', 'listening', 'sources', 'list'], { sources: state.sources });
    state.qc.setQueryData(['social', 'listening', 'items', 'list'], { items: state.items, nextCursor: null });
  });

  it('renders KPI strip, filters, plain-text XSS-safe tainted items, inbox deep-link, and zero coworker chat UI', () => {
    const html = renderWithProviders(<SocialListeningPage />);

    expect(html).toContain('data-testid="listening-kpi-strip"');
    expect(html).toContain('Lắng nghe và Đánh giá');
    expect(html).toContain('1/5');
    expect(html).toContain('aria-label="Đánh giá 1 trên 5 sao"');
    expect(html).toContain(`href="/acme/social/inbox?c=${convId}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('max-md:min-h-11');

    // XSS payload MUST be escaped as text, never rendered as raw HTML tags.
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');

    // Vy-only conversational invariant: ZERO "Hỏi Uy" buttons or coworker chat drawers.
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('Ask Uy');
  });

  it('renders cleanly with AI OFF (core listening workflow fully functional without AI)', () => {
    state.aiEnabled = false;
    const html = renderWithProviders(<SocialListeningPage />);
    expect(html).toContain('Lắng nghe và Đánh giá');
    expect(html).toContain('data-testid="listening-items-list"');
    expect(html).not.toContain('listening-triage-ai-button');
  });

  it('renders Sources tab with RSS error indicator, Scan Now button, and MCP connector info card', () => {
    state.search = { tab: 'sources' };
    const html = renderWithProviders(<SocialListeningPage />);
    expect(html).toContain('data-testid="listening-sources-panel"');
    expect(html).toContain('Tin tức ngành');
    expect(html).toContain('data-testid="listening-source-error"');
    expect(html).toContain(`data-testid="listening-scan-now-${sourceId}"`);
    expect(html).toContain('data-testid="listening-mcp-card"');
    expect(html).toContain('ludy_social_listening_ingest');
    expect(html).toContain('ludy.engage.write');
  });

  it('renders collapsible urgent listening alert strip in Hộp thư when urgentCount > 0 and hides it when 0', () => {
    const withUrgent = renderWithProviders(<SocialInboxPage />);
    expect(withUrgent).toContain('data-testid="inbox-listening-urgent-strip"');
    expect(withUrgent).toContain('href="/acme/social/listening?sentiment=urgent_complaint"');
    expect(withUrgent).toContain('Phản hồi khẩn cấp cần kiểm tra');

    state.qc.setQueryData(['social', 'listening', 'items', 'summary'], { ...state.summary, urgentCount: 0 });
    const withoutUrgent = renderWithProviders(<SocialInboxPage />);
    expect(withoutUrgent).not.toContain('data-testid="inbox-listening-urgent-strip"');
  });

  it('sanitizes external URLs, parses search/keywords, builds signed curl snippet, and routes listening_urgent notifications', () => {
    expect(safeExternalUrl('https://reviews.example.com/1')).toBe('https://reviews.example.com/1');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();

    expect(parseSocialListeningSearch({ sentiment: 'urgent_complaint', status: 'open', tab: 'sources' })).toEqual({
      sentiment: 'urgent_complaint',
      status: 'open',
      tab: 'sources',
    });
    expect(parseSocialListeningSearch({ sentiment: 'bogus', sourceId: 'not-a-uuid' })).toEqual({});

    expect(parseKeywordList(' Brand A , brand a, x, Product B \n Refund ')).toEqual(['Brand A', 'Product B', 'Refund']);

    const curl = buildWebhookCurlSnippet('https://api.example.com/api/social/listening/webhook/abc123', 'secret-hex');
    expect(curl).toContain('x-ludy-timestamp');
    expect(curl).toContain('x-ludy-delivery');
    expect(curl).toContain('x-ludy-signature: sha256=$SIG');
    expect(curl).toContain('https://api.example.com/api/social/listening/webhook/abc123');

    expect(notificationTarget({ kind: 'listening_urgent', postId: null, connectionId: null })).toEqual({ to: 'listening' });
  });
});
