// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Dy AI CSKH & Sales Slice 2 CRM UI (#13463):
// - buildSafeFollowupMailtoHref validates recipient email and URL-encodes subject/body safely.
// - DyStaleDealsBanner renders stale open deals in VI/EN with idle days, priority badges, internal tags,
//   exact MoneyText, owner/admin threshold controls, and Email sequence pause guard banner.
// - DyDealFollowupCard hides on won/lost deals & viewer role, renders channel switcher + 1-tap draft trigger,
//   and strictly enforces DESIGN.md 1.1 (ZERO "Hỏi Dy" / "Ask Dy" buttons or coworker chat drawers).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DyStaleDealsListResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  staleListData: null as DyStaleDealsListResult | null,
  locale: 'vi' as 'vi' | 'en',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useLocaleSetting: () => ({ locale: state.locale, setLocale: vi.fn() }),
}));

vi.mock('../src/lib/api.ts', () => ({
  client: {
    crm: {
      dyCskh: {
        staleDealsTriage: vi.fn(),
        staleThresholdSet: vi.fn(),
        dealFollowupDraft: vi.fn(),
      },
    },
  },
  orpc: {
    chart: {
      get: { queryOptions: () => ({ queryKey: ['chart', 'get'], queryFn: async () => null }) },
      templates: { queryOptions: () => ({ queryKey: ['chart', 'templates'], queryFn: async () => [] }) },
    },
    crm: {
      dyCskh: {
        staleDealsList: {
          queryOptions: (opts: { input: unknown }) => ({
            queryKey: ['crm', 'dyCskh', 'staleDealsList', opts.input],
            queryFn: async () => state.staleListData,
          }),
        },
      },
    },
  },
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: state.staleListData, isPending: false, isError: false }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));

const {
  DyDealFollowupCard,
  DyStaleDealsBanner,
  buildSafeFollowupMailtoHref,
} = await import('../src/components/deal-dy-stale-followup.tsx');

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') => {
  state.locale = locale;
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
};

describe('Dy CSKH & Sales Slice 2 CRM UI (#13463)', () => {
  beforeEach(() => {
    state.staleListData = null;
    state.locale = 'vi';
  });

  it('builds safe mailto: hrefs and rejects malformed or unsafe recipient addresses', () => {
    const href = buildSafeFollowupMailtoHref(
      'lan@example.com',
      'Trao đổi gói dịch vụ',
      'Chào chị Lan,\nBên mình gửi nhắc theo dõi.',
    );
    expect(href).toContain('mailto:lan@example.com?');
    expect(href).toContain('subject=Trao%20%C4%91%E1%BB%95i%20g%C3%B3i%20d%E1%BB%8Bch%20v%E1%BB%A5');
    expect(href).toContain('body=');

    expect(buildSafeFollowupMailtoHref('bad email@example.com', 'Sub', 'Body')).toBeNull();
    expect(buildSafeFollowupMailtoHref('lan@example.com?bcc=evil@example.com', 'Sub', 'Body')).toBeNull();
    expect(buildSafeFollowupMailtoHref('lan@example.com,evil@example.com', 'Sub', 'Body')).toBeNull();
    expect(buildSafeFollowupMailtoHref('lan@example.com;evil@example.com', 'Sub', 'Body')).toBeNull();
    expect(buildSafeFollowupMailtoHref(null, 'Sub', 'Body')).toBeNull();

    // Lone UTF-16 surrogates from split emojis must never throw URIError during render.
    const surrogateHref = buildSafeFollowupMailtoHref(
      'lan@example.com',
      `${'A'.repeat(100)}🚀\uD83D`,
      `Chào chị Lan \uD83D 🚀`,
    );
    expect(surrogateHref).toContain('mailto:lan@example.com?');
    expect(surrogateHref).not.toContain('\uD83D');

    // Never silently truncate user-edited text past safe mailto: bounds; return null so UI prompts Copy/shorten.
    expect(buildSafeFollowupMailtoHref('lan@example.com', 'A'.repeat(201), 'Body')).toBeNull();
    expect(buildSafeFollowupMailtoHref('lan@example.com', 'Sub', 'B'.repeat(1_801))).toBeNull();
  });

  it('renders DyStaleDealsBanner in VI and EN with priorities, tags, threshold controls, and zero coworker chat buttons', () => {
    state.staleListData = {
      thresholdDays: 5,
      isDefaultThreshold: true,
      emailGuardPaused: false,
      excludedSuppressedCount: 2,
      items: [
        {
          dealId: '11111111-1111-4111-8111-111111111111',
          title: 'Gói ERP 2027',
          partyId: '22222222-2222-4222-8222-222222222222',
          partyName: 'Công ty Minh Anh',
          partyEmail: 'lan@example.com',
          stageId: '33333333-3333-4333-8333-333333333333',
          stageName: 'Đã gửi báo giá',
          amount: '15000000',
          currency: 'VND',
          expectedClose: '2026-12-20',
          ownerUserId: null,
          lastActivityAt: '2026-12-18T00:00:00.000Z',
          idleDays: 10,
          thresholdDays: 5,
          isOverdue: true,
          hasUnansweredQuote: true,
          priority: 'high',
          tags: ['stale-deal', 'high-value', 'past-close', 'quote-waiting'],
          triage: {
            priority: 'high',
            idleDays: 10,
            thresholdDays: 5,
            tags: ['stale-deal', 'high-value', 'past-close', 'quote-waiting'],
            activityWatermark: '2026-12-18T00:00:00.000Z',
            triagedAt: '2026-12-28T00:00:00.000Z',
          },
        },
      ],
    };

    const htmlVi = wrap(
      <DyStaleDealsBanner canEdit canManage onOpenDeal={vi.fn()} />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="dy-stale-deals-banner"');
    expect(htmlVi).toContain('1 cơ hội cần theo dõi');
    expect(htmlVi).toContain('Gói ERP 2027');
    expect(htmlVi).toContain('Ưu tiên cao');
    expect(htmlVi).toContain('10 ngày im lặng');
    expect(htmlVi).toContain('Giá trị lớn');
    expect(htmlVi).toContain('data-testid="dy-stale-deals-triage-btn"');
    expect(htmlVi).toContain('data-testid="dy-stale-threshold-input"');
    expect(htmlVi).not.toContain('Hỏi Dy');

    const htmlEn = wrap(
      <DyStaleDealsBanner canEdit canManage={false} onOpenDeal={vi.fn()} />,
      'en',
    );
    expect(htmlEn).toContain('1 stale deals');
    expect(htmlEn).toContain('High priority');
    expect(htmlEn).toContain('10d idle');
    expect(htmlEn).not.toContain('data-testid="dy-stale-threshold-input"');
    expect(htmlEn).not.toContain('Ask Dy');
  });

  it('renders Email sequence pause guard banner and hides triage button when paused', () => {
    state.staleListData = {
      thresholdDays: 5,
      isDefaultThreshold: true,
      emailGuardPaused: true,
      excludedSuppressedCount: 3,
      items: [],
    };

    const htmlVi = wrap(
      <DyStaleDealsBanner canEdit canManage={false} onOpenDeal={vi.fn()} />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="dy-stale-deals-guard-paused"');
    expect(htmlVi).toContain('Đang tạm dừng nhắc theo dõi');
    expect(htmlVi).not.toContain('data-testid="dy-stale-deals-triage-btn"');
  });

  it('renders DyDealFollowupCard only for editable open deals with zero coworker Q&A chat UI', () => {
    const dealId = '11111111-1111-4111-8111-111111111111';
    const partyId = '22222222-2222-4222-8222-222222222222';

    const openVi = wrap(<DyDealFollowupCard dealId={dealId} partyId={partyId} stageKind="open" canEdit />, 'vi');
    expect(openVi).toContain('data-testid="dy-deal-followup-card"');
    expect(openVi).toContain('data-testid="dy-deal-followup-generate"');
    expect(openVi).toContain('data-testid="dy-deal-followup-channel-email"');
    expect(openVi).toContain('data-testid="dy-deal-followup-channel-chat"');
    expect(openVi).toContain('Soạn tin nhắc');
    expect(openVi).not.toContain('Hỏi Dy');

    const openEn = wrap(<DyDealFollowupCard dealId={dealId} partyId={partyId} stageKind="open" canEdit />, 'en');
    expect(openEn).toContain('Draft follow-up');
    expect(openEn).not.toContain('Ask Dy');

    expect(wrap(<DyDealFollowupCard dealId={dealId} partyId={partyId} stageKind="won" canEdit />)).toBe('');
    expect(wrap(<DyDealFollowupCard dealId={dealId} partyId={partyId} stageKind="lost" canEdit />)).toBe('');
    expect(wrap(<DyDealFollowupCard dealId={dealId} partyId={partyId} stageKind="open" canEdit={false} />)).toBe('');
  });
});
