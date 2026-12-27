// SPDX-License-Identifier: AGPL-3.0-only
// SSR tests for Inbox fixed FAQ auto-reply settings card, Uy/Dy repeated-question suggestions, and mobile 44px touch targets (#12306, Wave E4).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryKey' || prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { ConversationFaqCard } = await import('../src/components/conversation-faq-card.tsx');

function renderCard(locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <ConversationFaqCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function seedCardData() {
  state.qc.clear();
  state.qc.setQueryData(['conversations', 'faqSettings'], {
    enabled: false,
    cooldownMinutes: 15,
    humanSilenceMinutes: 60,
    miningLastWeek: '2026-W52',
  });
  state.qc.setQueryData(['conversations', 'faqRules'], {
    rules: [
      {
        id: 'rule-1',
        name: 'Giờ mở cửa',
        priority: 10,
        matchMode: 'contains',
        keywords: ['giờ mở cửa', 'mấy giờ mở'],
        replyText: 'Cửa hàng mở cửa từ 08:30 đến 17:30 mỗi ngày.',
        channels: ['facebook_page', 'zalo_oa'],
        enabled: true,
        approved: true,
        approvedAt: '2026-12-20T00:00:00.000Z',
        approvedBy: '00000000-0000-4000-8000-000000000001',
        templateKey: 'hours',
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: 'rule-2',
        name: 'Phí giao hàng',
        priority: 20,
        matchMode: 'contains',
        keywords: ['phí ship'],
        replyText: 'Nội thành giao trong ngày.',
        channels: ['zalo_oa'],
        enabled: false,
        approved: false,
        approvedAt: null,
        approvedBy: null,
        templateKey: 'shipping',
        createdAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
      },
    ],
  });
  state.qc.setQueryData(['conversations', 'faqSuggestions'], {
    suggestions: [
      {
        id: 'sug-1',
        weekKey: '2026-W52',
        clusterKey: 'bao-hanh',
        coworker: 'dy',
        title: 'Chính sách bảo hành',
        keywords: ['bảo hành', 'đổi trả'],
        matchMode: 'contains',
        suggestedReply: 'Sản phẩm được bảo hành [thời gian bảo hành].',
        sampleCount: 4,
        sampleQuestions: ['Bảo hành mấy tháng vậy shop?'],
        source: 'deterministic',
        tainted: true,
        status: 'pending',
        approvedRuleId: null,
        decidedAt: null,
        decidedBy: null,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    ],
  });
}

describe('ConversationFaqCard (#12306)', () => {
  it('renders OFF-by-default settings, starter templates, rule list, live test-match, and Uy/Dy tainted suggestions without coworker chat buttons', () => {
    seedCardData();

    const html = renderCard('vi');
    expect(html).toContain('data-testid="conversation-faq"');
    expect(html).toContain('data-testid="conversation-faq-starter-hours"');
    expect(html).toContain('data-testid="conversation-faq-starter-address"');
    expect(html).toContain('data-testid="conversation-faq-starter-shipping"');
    expect(html).toContain('data-testid="conversation-faq-starter-pricing"');
    expect(html).toContain('Giờ mở cửa');
    expect(html).toContain('data-testid="conversation-faq-approve-rule-2"');
    expect(html).toContain('data-testid="conversation-faq-test"');
    expect(html).toContain('data-testid="conversation-faq-suggestion-item"');
    expect(html).toContain('Chính sách bảo hành');
    expect(html).toContain('Chờ chủ shop duyệt');
    expect(html).toContain('thay thế các chỗ trống trong dấu [ ]');
    // Vy is the sole user-facing chat/Q&A interface: zero coworker chat buttons.
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('Hỏi Dy');
    // Mobile 44px touch targets present.
    expect(html).toMatch(/min-h-11/);
  });

  it('renders cleanly in English locale', () => {
    seedCardData();
    const html = renderCard('en');
    expect(html).toContain('Keyword &amp; FAQ auto-replies');
    expect(html).toContain('Uy / Dy weekly repeated-question FAQ suggestions');
    expect(html).toContain('Owner approval required');
    expect(html).toContain('Replace every [placeholder]');
    expect(html).not.toContain('Ask Uy');
    expect(html).not.toContain('Ask Dy');
  });
});
