// SPDX-License-Identifier: AGPL-3.0-only
// Frontend tests for Social Listening & Review Alerts UI, BYO sources, Hộp thư urgent strip, and Vy-only guard (#9894 Slice 2).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SocialListeningItem,
  SocialListeningItemsSummary,
  SocialListeningItemsTrends,
  SocialListeningSource,
  SocialListeningWeeklyDigest,
} from '@ludy/kernel-contract';
import { zSocialListeningWebhookPayload } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  WEBHOOK_PRESET_IDS,
  WEBHOOK_SECRET_PLACEHOLDER,
  WEBHOOK_URL_PLACEHOLDER,
  buildListeningResponseTemplate,
  buildWebhookCurlSnippet,
  buildWebhookPresetSnippet,
  isUrgentOrNegativeListeningItem,
  parseKeywordList,
  parseSocialListeningSearch,
  safeExternalUrl,
  sanitizePublicAuthorName,
} from '../src/lib/social-listening.ts';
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
  trends: {
    range: '30d',
    granularity: 'day',
    buckets: [
      {
        bucketStart: '2026-12-18T00:00:00.000Z',
        total: 2,
        positive: 1,
        neutral: 0,
        negative: 1,
        urgentComplaint: 0,
        unclassified: 0,
      },
      {
        bucketStart: '2026-12-19T00:00:00.000Z',
        total: 3,
        positive: 1,
        neutral: 1,
        negative: 0,
        urgentComplaint: 1,
        unclassified: 0,
      },
    ],
    totals: {
      total: 5,
      positive: 2,
      neutral: 1,
      negative: 1,
      urgentComplaint: 1,
      unclassified: 0,
    },
    ratings: {
      average: 3.5,
      count: 4,
    },
    topKeywords: [
      { keyword: 'hỏng', count: 3 },
      { keyword: 'giao chậm', count: 2 },
    ],
    topPlatforms: [
      { platform: 'google_reviews', count: 3, negativeCount: 1 },
      { platform: 'facebook', count: 2, negativeCount: 1 },
    ],
  } satisfies SocialListeningItemsTrends,
  digest: {
    windowStart: '2026-12-12T00:00:00.000Z',
    windowEnd: '2026-12-19T00:00:00.000Z',
    total: 5,
    prevTotal: 3,
    totalDelta: 2,
    sentiment: {
      positive: 2,
      neutral: 1,
      negative: 1,
      urgent_complaint: 1,
      unclassified: 0,
    },
    negativeAndUrgent: 2,
    prevNegativeAndUrgent: 1,
    negativeDelta: 1,
    reviewCount: 4,
    avgRating: 3.5,
    prevAvgRating: 4.0,
    ratingDelta: -0.5,
    unresolvedUrgentCount: 2,
    topUrgentItems: [
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        platform: 'facebook',
        itemKind: 'owned_comment',
        authorName: 'Minh Khôi',
        snippet: 'Giao hàng quá chậm và bị hỏng!',
        rating: 1,
        sentiment: 'urgent_complaint',
        publishedAt: '2026-12-19T00:05:00.000Z',
      },
    ],
    topKeywords: [
      { keyword: 'hỏng', count: 3 },
      { keyword: 'giao chậm', count: 2 },
    ],
    topPlatforms: [
      { platform: 'google_reviews', count: 3, negativeCount: 1 },
      { platform: 'facebook', count: 2, negativeCount: 1 },
    ],
  } satisfies SocialListeningWeeklyDigest,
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
    state.qc.setQueryData(['social', 'listening', 'items', 'trends'], state.trends);
    state.qc.setQueryData(['social', 'listening', 'digest', 'weekly'], state.digest);
    state.qc.setQueryData(['social', 'listening', 'sources', 'list'], { sources: state.sources });
    state.qc.setQueryData(['social', 'listening', 'items', 'list'], { items: state.items, nextCursor: null });
  });

  it('renders KPI strip, filters, plain-text XSS-safe tainted items, inbox deep-link, and zero coworker chat UI', () => {
    const html = renderWithProviders(<SocialListeningPage />);

    expect(html).toContain('data-testid="listening-kpi-strip"');
    expect(html).toContain('data-testid="listening-digest-card"');
    expect(html).toContain('href="/acme/social/notifications"');
    expect(html).toContain('data-testid="listening-trends-card"');
    expect(html).toContain('data-testid="listening-trends-chart"');
    expect(html).toContain('3.5 / 5');
    expect(html).toContain('data-testid="listening-keyword-chip-hỏng"');
    expect(html).toContain('data-testid="listening-platform-row-google_reviews"');
    expect(html).toContain('Lắng nghe và Đánh giá');
    expect(html).toContain('1/5');
    expect(html).toContain('aria-label="Đánh giá 1 trên 5 sao"');
    expect(html).toContain(`href="/acme/social/inbox?c=${convId}"`);
    expect(html).toContain(`href="/acme/social/new?listening=${state.items[0]!.id}"`);
    expect(html).toContain(`data-testid="listening-draft-response-${state.items[0]!.id}"`);
    expect(html).toContain('Soạn bài phản hồi');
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

  it('renders cleanly with AI OFF (core listening workflow and sentiment trends fully functional without AI)', () => {
    state.aiEnabled = false;
    const html = renderWithProviders(<SocialListeningPage />);
    expect(html).toContain('Lắng nghe và Đánh giá');
    expect(html).toContain('data-testid="listening-digest-card"');
    expect(html).toContain('data-testid="listening-trends-card"');
    expect(html).toContain('data-testid="listening-items-list"');
    expect(html).not.toContain('listening-triage-ai-button');
    expect(html).not.toContain('Hỏi Uy');
  });

  it('renders empty trends state cleanly when there are no mentions in range', () => {
    state.qc.setQueryData(['social', 'listening', 'items', 'trends'], {
      range: '7d',
      granularity: 'day',
      buckets: [
        {
          bucketStart: '2026-12-19T00:00:00.000Z',
          total: 0,
          positive: 0,
          neutral: 0,
          negative: 0,
          urgentComplaint: 0,
          unclassified: 0,
        },
      ],
      totals: { total: 0, positive: 0, neutral: 0, negative: 0, urgentComplaint: 0, unclassified: 0 },
      ratings: { average: null, count: 0 },
      topKeywords: [],
      topPlatforms: [],
    } satisfies SocialListeningItemsTrends);
    const html = renderWithProviders(<SocialListeningPage />);
    expect(html).toContain('data-testid="listening-trends-empty"');
    expect(html).toContain('data-testid="listening-trends-rating-empty"');
    expect(html).toContain('Chưa có đánh giá sao');
  });

  it('renders Sources tab with RSS error indicator, Scan Now button, and MCP connector info card', () => {
    state.search = { tab: 'sources' };
    const html = renderWithProviders(<SocialListeningPage />);
    expect(html).toContain('data-testid="listening-sources-panel"');
    expect(html).toContain('Tin tức ngành');
    expect(html).toContain('data-testid="listening-source-error"');
    expect(html).toContain(`data-testid="listening-scan-now-${sourceId}"`);
    expect(html).toContain('data-testid="listening-webhook-presets-card"');
    expect(html).toContain('data-testid="listening-webhook-presets-toggle"');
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

    // Open-standard BYO webhook presets cover all 4 targets with accurate headers, valid payload fields, and zero vendor lock-in.
    for (const preset of WEBHOOK_PRESET_IDS) {
      const snippet = buildWebhookPresetSnippet(preset, WEBHOOK_URL_PLACEHOLDER, WEBHOOK_SECRET_PLACEHOLDER);
      expect(snippet).toContain('Content-Type: application/json');
      expect(snippet).toContain('x-ludy-timestamp');
      expect(snippet).toContain('x-ludy-delivery');
      expect(snippet).toContain('x-ludy-signature');
      expect(snippet).toContain(WEBHOOK_URL_PLACEHOLDER);
      expect(snippet).toContain(WEBHOOK_SECRET_PLACEHOLDER);
      expect(snippet).not.toContain('—');
      expect(snippet.toLowerCase()).not.toContain('dos.vn');
    }

    // Extract and validate JSON payloads embedded in Zapier/Make and External Reviews presets against the real webhook Zod schema.
    const zapierSnippet = buildWebhookPresetSnippet('zapier_make');
    const zapierMarker = 'JSON body:\n';
    const zapierIdx = zapierSnippet.indexOf(zapierMarker);
    expect(zapierIdx).toBeGreaterThan(-1);
    const zapierJson = zapierSnippet.slice(zapierIdx + zapierMarker.length);
    expect(zSocialListeningWebhookPayload.safeParse(JSON.parse(zapierJson)).success).toBe(true);

    const reviewsSnippet = buildWebhookPresetSnippet('external_reviews');
    const reviewsMarker = '\n{\n  "items":';
    const reviewsIdx = reviewsSnippet.indexOf(reviewsMarker);
    expect(reviewsIdx).toBeGreaterThan(-1);
    const reviewsJson = reviewsSnippet.slice(reviewsIdx + 1);
    expect(zSocialListeningWebhookPayload.safeParse(JSON.parse(reviewsJson)).success).toBe(true);

    expect(notificationTarget({ kind: 'listening_urgent', postId: null, connectionId: null })).toEqual({ to: 'listening' });
  });

  it('hides 1-click draft response button on urgent cards for viewer role and on non-negative cards', () => {
    const positiveId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    state.items = [
      state.items[0]!,
      {
        ...state.items[0]!,
        id: positiveId,
        sentiment: 'positive',
        rating: 5,
        body: 'Rất hài lòng với sản phẩm!',
      },
    ];
    state.qc.setQueryData(['social', 'listening', 'items', 'list'], { items: state.items, nextCursor: null });

    // Owner sees 1-click button on urgent card, not on positive 5-star card.
    const ownerHtml = renderWithProviders(<SocialListeningPage />);
    expect(ownerHtml).toContain(`data-testid="listening-draft-response-${state.items[0]!.id}"`);
    expect(ownerHtml).not.toContain(`data-testid="listening-draft-response-${positiveId}"`);

    // Member also sees 1-click button on urgent card.
    state.qc.setQueryData(['me', 'get'], {
      user: { id: 'u2', email: 'member@acme.test', name: 'Nhân viên' },
      orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: 'member' }],
    });
    const memberHtml = renderWithProviders(<SocialListeningPage />);
    expect(memberHtml).toContain(`data-testid="listening-draft-response-${state.items[0]!.id}"`);

    // Viewer never sees 1-click draft response button.
    state.qc.setQueryData(['me', 'get'], {
      user: { id: 'u3', email: 'viewer@acme.test', name: 'Người xem' },
      orgs: [{ id: 'o1', slug: 'acme', name: 'Acme', role: 'viewer' }],
    });
    const viewerHtml = renderWithProviders(<SocialListeningPage />);
    expect(viewerHtml).not.toContain(`data-testid="listening-draft-response-${state.items[0]!.id}"`);
  });

  it('builds deterministic AI-off response templates (VI/EN) without leaking raw URLs, emails, phones, or HTML (#10225)', () => {
    expect(isUrgentOrNegativeListeningItem({ sentiment: 'urgent_complaint', rating: null })).toBe(true);
    expect(isUrgentOrNegativeListeningItem({ sentiment: 'negative', rating: 3 })).toBe(true);
    expect(isUrgentOrNegativeListeningItem({ sentiment: 'unclassified', rating: 2 })).toBe(true);
    expect(isUrgentOrNegativeListeningItem({ sentiment: 'positive', rating: 5 })).toBe(false);
    expect(isUrgentOrNegativeListeningItem({ sentiment: 'neutral', rating: null })).toBe(false);

    // Safe names pass; untrusted URLs, emails, handles, phones, HTML, newlines, and overly long strings are rejected.
    expect(sanitizePublicAuthorName('Minh Khôi')).toBe('Minh Khôi');
    expect(sanitizePublicAuthorName('Sarah Tran')).toBe('Sarah Tran');
    expect(sanitizePublicAuthorName('user@evil.test')).toBeNull();
    expect(sanitizePublicAuthorName('@minhkhoi')).toBeNull();
    expect(sanitizePublicAuthorName('https://phish.example.com/login')).toBeNull();
    expect(sanitizePublicAuthorName('Visit evil.com now')).toBeNull();
    expect(sanitizePublicAuthorName('0901 234 567')).toBeNull();
    expect(sanitizePublicAuthorName('+84-901-234-567')).toBeNull();
    expect(sanitizePublicAuthorName('<script>alert(1)</script>')).toBeNull();
    expect(sanitizePublicAuthorName('Minh\nClick evil link')).toBeNull();
    expect(sanitizePublicAuthorName('A'.repeat(45))).toBeNull();
    expect(sanitizePublicAuthorName('12345')).toBeNull();

    // Urgent complaint in VI & EN.
    const urgentVi = buildListeningResponseTemplate(
      { authorName: 'Minh Khôi', sentiment: 'urgent_complaint', itemKind: 'owned_comment', rating: 1 },
      'vi',
    );
    expect(urgentVi).toContain('Chào Minh Khôi,');
    expect(urgentVi).toContain('xin lỗi');
    expect(urgentVi).not.toContain('\u2014');

    const urgentEn = buildListeningResponseTemplate(
      { authorName: 'Sarah Tran', sentiment: 'urgent_complaint', itemKind: 'mention', rating: null },
      'en',
    );
    expect(urgentEn).toContain('Hi Sarah Tran,');
    expect(urgentEn).toContain('apologize');
    expect(urgentEn).not.toContain('\u2014');

    // Low-star review with untrusted authorName falls back to generic polite greeting and never leaks untrusted data.
    const reviewVi = buildListeningResponseTemplate(
      { authorName: 'https://evil.test user@example.com 0901234567', sentiment: 'negative', itemKind: 'review', rating: 1 },
      'vi',
    );
    expect(reviewVi).toContain('Chào Quý khách,');
    expect(reviewVi).toContain('đánh giá');
    expect(reviewVi).not.toContain('evil.test');
    expect(reviewVi).not.toContain('example.com');
    expect(reviewVi).not.toContain('0901234567');

    const reviewEn = buildListeningResponseTemplate(
      { authorName: null, sentiment: 'negative', itemKind: 'review', rating: 2 },
      'en',
    );
    expect(reviewEn).toContain('Hello,');
    expect(reviewEn).toContain('review');

    // Neutral fallback works cleanly too.
    const neutralVi = buildListeningResponseTemplate(
      { authorName: 'Lan Anh', sentiment: 'neutral', itemKind: 'mention', rating: 4 },
      'vi',
    );
    expect(neutralVi).toContain('Chào Lan Anh,');
    expect(neutralVi).toContain('Cảm ơn');
  });
});
