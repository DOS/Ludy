// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailCampaignDetail, EmailCampaignSendTimeSuggestion } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onMutation: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => (client.onQuery ? client.onQuery(path, options?.input) : Promise.reject(new Error('not fetched'))),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: { onSuccess?: (data: unknown) => void }) => ({
            ...options,
            mutationFn: (input: unknown) => (client.onMutation ? client.onMutation(path, input) : Promise.resolve({})),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: () => true,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EmailCampaignsPanel, toDatetimeLocalValue } = await import('../src/components/email-campaigns-panel.tsx');

const CAMPAIGN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AUDIENCE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOPIC_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const APPROVED_DETAIL: EmailCampaignDetail = {
  campaign: {
    id: CAMPAIGN_ID,
    name: 'Chiến dịch cuối năm',
    topicId: TOPIC_ID,
    topicName: 'Khuyến mãi',
    audienceId: AUDIENCE_ID,
    audienceName: 'Khách thân thiết',
    locale: 'vi',
    fromLocalPart: 'news',
    replyTo: null,
    subject: '[QC] Ưu đãi cuối năm',
    preheader: 'Dành riêng cho bạn',
    blocks: [{ type: 'text', text: 'Xin chào {{recipient_name}}' }],
    revision: 1,
    contentHash: 'a'.repeat(64),
    status: 'approved',
    aiDrafted: false,
    scheduledAt: null,
    startedAt: null,
    sentAt: null,
    pausedAt: null,
    pauseReason: null,
    cancelledAt: null,
    totalRecipients: 0,
    queuedCount: 0,
    skippedCount: 0,
    createdBy: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    createdAt: '2026-12-18T02:00:00.000Z',
    updatedAt: '2026-12-18T02:00:00.000Z',
    abEnabled: false,
    abSubjectB: null,
    abPreheaderB: null,
    abSplitPercent: null,
    abWaitHours: null,
    abWinnerMetric: null,
    abTestStartedAt: null,
    abWinner: null,
    abWinnerDecidedAt: null,
    abWinnerReason: null,
    utmEnabled: false,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    lintIssues: [],
  },
  estimatedEligibleCount: 45,
  fourEyesRequired: false,
  approvals: [],
  counts: {
    pending: 0,
    queued: 0,
    skipped: 0,
    sent: 0,
    delivered: 0,
    bounced: 0,
    complained: 0,
    suppressed: 0,
    failed: 0,
    ambiguous: 0,
  },
  recipients: [],
  analytics: {
    sentCount: 0,
    deliveredCount: 0,
    bouncedCount: 0,
    hardBouncedCount: 0,
    softBouncedCount: 0,
    complainedCount: 0,
    unsubscribedCount: 0,
    clickTrackingEnabled: true,
    totalClicks: 0,
    openTrackingEnabled: false,
    openCount: 0,
    links: [],
  },
};

function mockQueriesForSuggestion(suggestion: EmailCampaignSendTimeSuggestion) {
  client.onQuery = async (path) => {
    const key = path.join('.');
    if (key === 'email.campaigns') return { campaigns: [APPROVED_DETAIL.campaign] };
    if (key === 'email.campaign') return APPROVED_DETAIL;
    if (key === 'email.suggestCampaignSendTime') return suggestion;
    if (key === 'email.audiences') return { audiences: [] };
    if (key === 'email.marketingStatus') {
      return {
        setting: {
          qcLabelEnabled: true,
          fourEyesEnabled: true,
          fourEyesAbove: 500,
          clickTrackingEnabled: true,
          openTrackingEnabled: false,
          warmupDailyCap: 200,
          maxDailyCap: 1000,
          monthlySendCap: null,
          guardPausedAt: null,
          guardPauseReason: null,
          guardResumedAt: null,
          guardResumeReason: null,
        },
        metrics: {
          windowDays: 7,
          sentCount: 0,
          complaintCount: 0,
          hardBounceCount: 0,
          complaintRate: 0,
          hardBounceRate: 0,
          sentToday: 0,
          effectiveDailyCap: 200,
          sentThisMonth: 0,
          effectiveMonthlyCap: 1000,
          complaintsSupported: true,
        },
      };
    }
    if (key === 'org.get') return { id: 'org-1', name: 'Test Org', slug: 'test-org' };
    if (key === 'org.members') return { members: [] };
    if (key === 'ai.availability') return { configured: false, enabled: false, reason: 'ai_off' };
    return {};
  };
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  setActiveLocale(locale);
  return (
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

describe('EmailCampaignsPanel send-time suggestion UI (#9835)', () => {
  it('displays Uy send-time suggestion on approved schedule step, fills schedule input on one click, works with AI off, and adds no coworker chat buttons', async () => {
    const historySuggestion: EmailCampaignSendTimeSuggestion = {
      audienceId: AUDIENCE_ID,
      timezone: 'Asia/Ho_Chi_Minh',
      source: 'history',
      fallbackReason: null,
      slots: [
        {
          weekday: 4,
          hour: 20,
          suggestedSendAt: '2026-12-24T20:00:00+07:00',
          deliveredCount: 25,
          clickCount: 12,
          replyCount: 4,
          score: 53.33,
        },
        {
          weekday: 6,
          hour: 10,
          suggestedSendAt: '2026-12-26T10:00:00+07:00',
          deliveredCount: 20,
          clickCount: 6,
          replyCount: 1,
          score: 36,
        },
      ],
      sample: {
        windowDays: 90,
        deliveredCount: 45,
        clickCount: 18,
        replyCount: 5,
        minDelivered: 20,
        minEngagement: 3,
      },
      explanation:
        'Khách của bạn hay bấm và trả lời vào lúc 20:00 thứ Năm (12 lượt bấm, 4 phản hồi từ 45 email gửi thành công trong 90 ngày qua).',
      explanationSource: 'deterministic',
    };

    mockQueriesForSuggestion(historySuggestion);
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap('vi', <EmailCampaignsPanel topics={[]} role="owner" />));
        await Promise.resolve();
      });

      const cardButton = body.querySelectorAll('button').find((b) => b.textContent.includes('Chiến dịch cuối năm'));
      expect(cardButton).toBeDefined();
      await act(async () => {
        cardButton!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      const suggestionBox = body.querySelector('[data-testid="email-send-time-suggestion"]');
      expect(suggestionBox).not.toBeNull();
      const text = suggestionBox!.textContent;
      expect(text).toContain('Khách của bạn hay bấm và trả lời vào lúc 20:00 thứ Năm');
      expect(text).toContain('Từ lịch sử 90 ngày');
      expect(text).toContain('Thứ Năm · 20:00 (GMT+7)');
      expect(text).toContain('Dùng giờ này');
      expect(text).not.toContain('Hỏi Uy');

      const applyButtons = suggestionBox!
        .querySelectorAll('button')
        .filter((b) => b.textContent.trim() === 'Dùng giờ này');
      expect(applyButtons).toHaveLength(2);

      await act(async () => {
        applyButtons[0]!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      });

      const scheduleInput = body.querySelector('#email-campaign-schedule-at');
      expect(scheduleInput).not.toBeNull();
      expect(scheduleInput!.value).toBe(toDatetimeLocalValue('2026-12-24T20:00:00+07:00'));
      expect(suggestionBox!.textContent).toContain('Đã chọn giờ này');
    } finally {
      client.onQuery = null;
      client.current.clear();
      await dom.teardownScopedDom();
    }
  });

  it('displays default fallback badge and explanation in English when history is below threshold', async () => {
    const defaultSuggestion: EmailCampaignSendTimeSuggestion = {
      audienceId: AUDIENCE_ID,
      timezone: 'Asia/Ho_Chi_Minh',
      source: 'default',
      fallbackReason: 'insufficient_deliveries',
      slots: [
        {
          weekday: 2,
          hour: 9,
          suggestedSendAt: '2026-12-22T09:00:00+07:00',
          deliveredCount: 0,
          clickCount: 0,
          replyCount: 0,
          score: 0,
        },
      ],
      sample: {
        windowDays: 90,
        deliveredCount: 5,
        clickCount: 0,
        replyCount: 0,
        minDelivered: 20,
        minEngagement: 3,
      },
      explanation:
        'Not enough delivery history in the last 90 days (5/20 delivered emails), so Uy suggests the default 09:00 Tuesday or Thursday slot (Vietnam time).',
      explanationSource: 'deterministic',
    };

    mockQueriesForSuggestion(defaultSuggestion);
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap('en', <EmailCampaignsPanel topics={[]} role="owner" />));
        await Promise.resolve();
      });

      const cardButton = body.querySelectorAll('button').find((b) => b.textContent.includes('Chiến dịch cuối năm'));
      expect(cardButton).toBeDefined();
      await act(async () => {
        cardButton!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      const suggestionBox = body.querySelector('[data-testid="email-send-time-suggestion"]');
      expect(suggestionBox).not.toBeNull();
      const text = suggestionBox!.textContent;
      expect(text).toContain('Default suggestion');
      expect(text).toContain('Not enough delivery history in the last 90 days (5/20 delivered emails)');
      expect(text).toContain('Tuesday · 09:00 (GMT+7)');
      expect(text).toContain('Use this time');
    } finally {
      client.onQuery = null;
      client.current.clear();
      await dom.teardownScopedDom();
    }
  });
});
