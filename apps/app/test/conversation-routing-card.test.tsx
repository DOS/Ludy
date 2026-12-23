// SPDX-License-Identifier: AGPL-3.0-only
// SSR and helper tests for Inbox smart routing settings card, 7-day deterministic digest, Uy proposal approval, and overdue-reply highlight (#12124, Wave D4).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  aiEnabled: false,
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

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: state.aiEnabled, modules: ['kernel', 'social', 'crm'] }),
}));

const { isConversationOverdue } = await import('../src/components/conversation-inbox.tsx');
const { ConversationRoutingCard } = await import('../src/components/conversation-routing-card.tsx');

const MEMBERS = [
  { userId: '00000000-0000-4000-8000-000000000001', email: 'an@acme.test', displayName: 'Nguyễn Minh An', role: 'owner' },
  { userId: '00000000-0000-4000-8000-000000000002', email: 'ha@acme.test', displayName: 'Trần Thu Hà', role: 'member' },
  { userId: '00000000-0000-4000-8000-000000000003', email: 'xem@acme.test', displayName: 'Người Xem', role: 'viewer' },
];

function renderCard(locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <ConversationRoutingCard members={MEMBERS} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('isConversationOverdue', () => {
  const nowMs = Date.parse('2026-12-23T12:00:00.000Z');

  it('returns false when threshold is null, status is not new, or lastInboundAt is missing', () => {
    expect(isConversationOverdue({ status: 'new', lastInboundAt: '2026-12-23T10:00:00.000Z' }, null, nowMs)).toBe(false);
    expect(isConversationOverdue({ status: 'resolved', lastInboundAt: '2026-12-23T10:00:00.000Z' }, 30, nowMs)).toBe(false);
    expect(isConversationOverdue({ status: 'pending', lastInboundAt: '2026-12-23T10:00:00.000Z' }, 30, nowMs)).toBe(false);
    expect(isConversationOverdue({ status: 'new', lastInboundAt: null }, 30, nowMs)).toBe(false);
  });

  it('returns true only when a new conversation has waited at least overdueReplyMinutes', () => {
    expect(isConversationOverdue({ status: 'new', lastInboundAt: '2026-12-23T11:31:00.000Z' }, 30, nowMs)).toBe(false);
    expect(isConversationOverdue({ status: 'new', lastInboundAt: '2026-12-23T11:30:00.000Z' }, 30, nowMs)).toBe(true);
    expect(isConversationOverdue({ status: 'new', lastInboundAt: '2026-12-23T11:00:00.000Z' }, 30, nowMs)).toBe(true);
  });
});

describe('ConversationRoutingCard', () => {
  it('renders OFF-by-default OPC settings, rule list, and deterministic 7-day workload digest even when AI is off', () => {
    state.aiEnabled = false;
    state.qc.clear();
    state.qc.setQueryData(['conversations', 'routingSettings'], {
      routingEnabled: false,
      fallbackMode: 'unassigned',
      overdueReplyMinutes: 30,
    });
    state.qc.setQueryData(['conversations', 'routingRules'], {
      rules: [
        {
          id: 'rule-1',
          name: 'Báo giá Zalo',
          priority: 10,
          enabled: true,
          channelProvider: 'zalo_oa',
          channelConnectionId: null,
          conversationKind: 'direct',
          keywordTags: ['báo giá'],
          assignMode: 'member',
          assigneeUserId: MEMBERS[1]!.userId,
          poolUserIds: [],
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
      ],
    });
    state.qc.setQueryData(['conversations', 'workloadDigest'], {
      windowDays: 7,
      generatedAt: '2026-12-23T12:00:00.000Z',
      routingEnabled: false,
      fallbackMode: 'unassigned',
      overdueReplyMinutes: 30,
      activeRuleCount: 1,
      totalOpen: 14,
      totalNew: 5,
      totalUnassigned: 3,
      totalOverdue: 2,
      medianFirstReplyMinutes: 18,
      members: [
        {
          userId: MEMBERS[0]!.userId,
          displayName: 'Nguyễn Minh An',
          available: true,
          openCount: 9,
          newCount: 3,
          overdueCount: 2,
          repliedCount: 12,
          medianFirstReplyMinutes: 24,
          sharePercent: 82,
        },
      ],
      channels: [{ provider: 'zalo_oa', openCount: 14, unassignedCount: 3, overdueCount: 2, medianFirstReplyMinutes: 18 }],
    });
    state.qc.setQueryData(['channels', 'list'], []);

    const html = renderCard('vi');
    expect(html).toContain('id="conversation-routing"');
    expect(html).toContain('data-testid="conversation-routing-card"');
    expect(html).toContain('Báo giá Zalo');
    expect(html).toContain('Nguyễn Minh An');
    expect(html).toContain('82%');
    // Core digest renders without AI; Uy button never renders a chat drawer or "Hỏi Uy".
    expect(html).toContain('data-testid="conversation-workload-digest"');
    expect(html).toContain('data-testid="conversation-routing-uy-analyze"');
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('SLA');
    // Mobile 44px touch targets present on interactive buttons.
    expect(html).toMatch(/min-h-11/);
  });

  it('renders cleanly in English locale as well', () => {
    state.aiEnabled = true;
    const html = renderCard('en');
    expect(html).toContain('Inbox auto-assignment');
    expect(html).toContain('Analyze bottlenecks with Uy');
    expect(html).not.toContain('Ask Uy');
  });
});
