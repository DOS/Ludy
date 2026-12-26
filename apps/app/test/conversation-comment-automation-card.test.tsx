// SPDX-License-Identifier: AGPL-3.0-only
// Render tests for ConversationCommentAutomationCard (#12845, Wave I1):
// verifies default-OFF toggles, keyword rules, pending hidden-phone leads (zero raw phone),
// Dy tainted rule suggestions with {sales} placeholder (zero "Hỏi Dy" / chat drawers), and opt-out list.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientHolder = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientHolder.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryKey') return (opts?: { input?: unknown }) => [...path, opts?.input ?? {}];
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: [...path, opts?.input ?? {}], queryFn: () => Promise.resolve(null) });
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: queryClientHolder.current,
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className }: { to: string; children: unknown; className?: string }) => (
    <a href={to} className={className}>
      {children as never}
    </a>
  ),
}));

const { ConversationCommentAutomationCard } = await import('../src/components/conversation-comment-automation-card.tsx');

function renderCard(locale: 'vi' | 'en' = 'vi'): string {
  const qc = queryClientHolder.current;
  qc.clear();
  qc.setQueryData(['conversations', 'commentSettings', {}], {
    autoHidePhoneEnabled: false,
    autoDmEnabled: false,
    cooldownHours: 24,
    miningLastWeek: null,
  });
  qc.setQueryData(['conversations', 'commentRules', {}], {
    canManage: true,
    rules: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Hỏi báo giá',
        priority: 10,
        matchMode: 'contains',
        keywords: ['báo giá', 'ib'],
        replyText: 'Chào anh/chị, shop gửi bảng giá chi tiết ạ!',
        channels: ['facebook_page', 'instagram'],
        linkKind: 'landing_page',
        linkSlug: 'bang-gia',
        enabled: true,
        approved: true,
        approvedAt: '2026-12-20T08:00:00.000Z',
        approvedBy: '22222222-2222-4222-8222-222222222222',
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z',
      },
    ],
  });
  qc.setQueryData(['conversations', 'commentLinkTargets', {}], {
    targets: [{ kind: 'landing_page', slug: 'bang-gia', label: 'Bảng giá 2026', path: '/p/bang-gia' }],
  });
  const sampleLogsData = {
    counts: { autoHidden7d: 3, privateReplies7d: 5, pendingPhoneLeads: 1 },
    logs: [
      {
        id: '33333333-3333-4333-8333-333333333333',
        actionKind: 'auto_hide',
        conversationId: '44444444-4444-4444-8444-444444444444',
        commentMessageId: '55555555-5555-4555-8555-555555555555',
        channelConnectionId: '66666666-6666-4666-8666-666666666666',
        provider: 'facebook_page',
        channelName: 'Ludy Shop Page',
        ruleId: null,
        ruleName: null,
        dmConversationId: null,
        status: 'done',
        reasonCode: 'vn_phone',
        matchedKeyword: null,
        leadFollowUpStatus: 'pending',
        decidedAt: null,
        createdAt: '2026-12-25T08:00:00.000Z',
      },
    ],
  };
  qc.setQueryData(['conversations', 'commentLogs', { limit: 50 }], sampleLogsData);
  qc.setQueryData(
    ['conversations', 'commentLogs', { actionKind: 'auto_hide', leadStatus: 'pending', limit: 100 }],
    sampleLogsData,
  );
  qc.setQueryData(['conversations', 'commentOptOuts', {}], {
    canManage: true,
    optOuts: [
      {
        id: '77777777-7777-4777-8777-777777777777',
        channelConnectionId: '66666666-6666-4666-8666-666666666666',
        provider: 'facebook_page',
        channelName: 'Ludy Shop Page',
        hashTail: 'a1b2c3d4',
        reason: 'stop_request',
        recordedAt: '2026-12-25T07:00:00.000Z',
      },
    ],
  });
  qc.setQueryData(['conversations', 'commentSuggestions', {}], {
    suggestions: [
      {
        id: '88888888-8888-4888-8888-888888888888',
        weekKey: '2026-W52',
        clusterKey: 'dat-lich',
        coworker: 'dy',
        title: 'Đặt lịch tư vấn',
        keywords: ['đặt lịch'],
        matchMode: 'contains',
        suggestedReply: 'Chào anh/chị, shop gửi thông tin đặt lịch nhé.',
        channels: ['facebook_page', 'instagram'],
        sampleCount: 4,
        sampleComments: ['Shop cho mình đặt lịch [số điện thoại]'],
        source: 'deterministic',
        tainted: true,
        status: 'pending',
        approvedRuleId: null,
        decidedAt: null,
        decidedBy: null,
        createdAt: '2026-12-25T07:30:00.000Z',
      },
    ],
  });

  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <ConversationCommentAutomationCard orgSlug="demo-org" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('ConversationCommentAutomationCard (#12845)', () => {
  it('renders toggles, rules, link badge, hidden phone leads, tainted suggestions, and opt-outs in Vietnamese', () => {
    const html = renderCard('vi');
    expect(html).toContain('data-testid="conversation-comment-automation"');
    expect(html).toContain('Đang tắt');
    expect(html).toContain('Hỏi báo giá');
    expect(html).toContain('/p/bang-gia');
    expect(html).toContain('Ludy Shop Page');
    expect(html).toContain('Đặt lịch tư vấn');
    expect(html).toContain('••••a1b2c3d4');
    // Zero coworker chat buttons or assistant labels.
    expect(html).not.toMatch(/Hỏi Dy|Ask Dy|trợ lý/i);
  });

  it('renders cleanly in English locale', () => {
    const html = renderCard('en');
    expect(html).toContain('Comment anti-sniping');
    expect(html).toContain('Disabled');
    expect(html).toContain('Auto-hidden phone comment leads');
    expect(html).not.toMatch(/Ask Dy|assistant/i);
  });
});
