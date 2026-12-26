// SPDX-License-Identifier: AGPL-3.0-only
// The panels of the Reports screen (#2435), rendered on the server with each read answered from a seeded cache: the figures
// and where they link, and the states a fresh or partial org has (an empty board, no post, an ad account with no figures yet,
// a total the earlier period lacks), none of which may break the page.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import { adsRange } from '../src/lib/ads.ts';
import { formatMoney, formatNumber } from '../src/lib/format.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (o?: { input?: unknown }) => ({ queryKey: [...path, o?.input ?? null], queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});
vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return { Link: ({ to, children }: { to: string; children?: import('react').ReactNode }) => createElement('a', { href: to }, children) };
});

vi.mock('../src/components/social-metrics.tsx', () => ({ SocialMetrics: () => 'stub:metrics' }));
vi.mock('../src/components/social-goals.tsx', () => ({ GoalsCard: () => 'stub:goals' }));
vi.mock('../src/components/social-team-report.tsx', () => ({ TeamReport: () => 'stub:team' }));
vi.mock('../src/components/social-report-links.tsx', () => ({ ReportLinks: () => 'stub:links' }));
vi.mock('../src/components/social-report-schedules.tsx', () => ({ ReportSchedules: () => 'stub:schedules' }));

const { AdsPanel, ConversationsPanel, PostsPanel, QuotesPanel, SalesPanel } = await import('../src/components/report-panels.tsx');

function render(ui: import('react').ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {ui}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const stage = (id: string, name: string, kind: 'open' | 'won' | 'lost', position: number) => ({ id, name, kind, position, winProbability: kind === 'won' ? 100 : 0 });
const T = viMessages.reports;

describe('the report panels', () => {
  beforeEach(() => client.current.clear());

  it('shows the conversations by state and links to them', () => {
    client.current.setQueryData(['conversations', 'counts', {}], { new: 3, pending: 2, resolved: 10, unread: 1 });
    const html = render(<ConversationsPanel slug="acme" />);
    for (const label of [T.conversations.new, T.conversations.pending, T.conversations.resolved, T.conversations.unread]) expect(html, label).toContain(label);
    for (const n of ['3', '2', '10', '1']) expect(html, n).toContain(`>${n}<`);
    expect(html).toContain('data-slot="stat-strip"');
    expect(html).toContain('data-slot="stat-card"');
    expect(html).not.toContain('<dl');
    expect(html).toContain('href="/$slug/social/inbox"');
  });

  it('says there is no deal yet for a board with no stage or no card, instead of a table of zeros', () => {
    client.current.setQueryData(['crm', 'deals', 'board', {}], { columns: [] });
    expect(render(<SalesPanel slug="acme" />)).toContain(T.sales.empty);
    client.current.setQueryData(['crm', 'deals', 'board', {}], { columns: [{ stage: stage('s1', 'Mới', 'open', 1), count: 0, total: '0', cards: [], truncated: false }] });
    expect(render(<SalesPanel slug="acme" />)).toContain(T.sales.empty);
  });

  it('sums the open, won and lost stages as decimals and lists each stage with its numbers right-aligned', () => {
    client.current.setQueryData(['crm', 'deals', 'board', {}], {
      columns: [
        { stage: stage('s1', 'Mới', 'open', 1), count: 2, total: '1000000.10', cards: [], truncated: false },
        { stage: stage('s2', 'Báo giá', 'open', 2), count: 1, total: '500000.20', cards: [], truncated: false },
        { stage: stage('s3', 'Thắng', 'won', 3), count: 1, total: '250000', cards: [], truncated: false },
        { stage: stage('s4', 'Thua', 'lost', 4), count: 0, total: '0', cards: [], truncated: false },
      ],
    });
    const html = render(<SalesPanel slug="acme" />);
    expect(html).not.toContain(T.sales.empty);
    for (const name of ['Mới', 'Báo giá', 'Thắng', 'Thua']) expect(html, name).toContain(name);
    expect(html).toContain(formatMoney('1500000.3', activeLocale()));
    expect(html).toContain(formatMoney('250000', activeLocale()));
    expect(html).toContain('text-right');
    expect(html).toContain('href="/$slug/deals"');
  });

  it('renders conversion funnel, lost-reason breakdown, and Dy insights entrypoint cleanly (#9084)', () => {
    client.current.setQueryData(['crm', 'deals', 'board', {}], {
      columns: [
        { stage: stage('s1', 'Mới', 'open', 1), count: 2, total: '1000000', cards: [], truncated: false },
        { stage: stage('s3', 'Thắng', 'won', 2), count: 1, total: '2000000', cards: [], truncated: false },
        { stage: stage('s4', 'Thua', 'lost', 3), count: 1, total: '500000', cards: [], truncated: false },
      ],
    });
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], {
      days: 90,
      totalDeals: 4,
      totalAmount: '3500000',
      openCount: 2,
      openAmount: '1000000',
      wonCount: 1,
      wonAmount: '2000000',
      lostCount: 1,
      lostAmount: '500000',
      winRatePct: 50,
      avgCycleDays: 12.5,
      funnel: [
        { stageId: 's1', name: 'Mới', kind: 'open', position: 1, currentCount: 2, currentAmount: '1000000', reachedCount: 4, reachedAmount: '3500000', conversionFromPrevPct: 100, conversionFromTopPct: 100 },
        { stageId: 's3', name: 'Thắng', kind: 'won', position: 2, currentCount: 1, currentAmount: '2000000', reachedCount: 1, reachedAmount: '2000000', conversionFromPrevPct: 25, conversionFromTopPct: 25 },
        { stageId: 's4', name: 'Thua', kind: 'lost', position: 3, currentCount: 1, currentAmount: '500000', reachedCount: 1, reachedAmount: '500000', conversionFromPrevPct: null, conversionFromTopPct: 25 },
      ],
      lostReasons: [{ reason: 'Giá cao quá', category: 'price', count: 1, amount: '500000', sharePct: 100 }],
    });
    const html = render(<SalesPanel slug="acme" />);
    expect(html).toContain('data-testid="sales-funnel-analytics"');
    expect(html).toContain(T.sales.analyticsTitle);
    expect(html).toContain('Giá cao quá');
    expect(html).toContain(T.sales.lostCategories.price);
    expect(html).toContain('data-testid="sales-insights-ask"');
    expect(html).toContain('data-slot="stat-strip"');
    expect(html).toContain('data-slot="info-popover-trigger"');
    expect(html).toContain(`aria-label="${T.sales.title}"`);
    expect(html).toContain(`aria-label="${T.sales.analyticsTitle}"`);
    expect(html).toContain('motion-safe:starting:scale-x-0');
    expect(html).not.toContain('{sales}');

    // Empty lost-reasons state uses <Empty> inside sales-lost-reasons-empty (#9225).
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], {
      days: 90,
      totalDeals: 2,
      totalAmount: '1000000',
      openCount: 2,
      openAmount: '1000000',
      wonCount: 0,
      wonAmount: '0',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: null,
      avgCycleDays: null,
      funnel: [],
      lostReasons: [],
    });
    const noLostHtml = render(<SalesPanel slug="acme" />);
    expect(noLostHtml).toContain('data-testid="sales-lost-reasons-empty"');
    expect(noLostHtml).toContain('data-slot="empty"');

    // When board and default 90d window have 0 deals (e.g. only 91-365d historical deals exist), period selector remains accessible.
    client.current.clear();
    client.current.setQueryData(['crm', 'deals', 'board', {}], { columns: [] });
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], {
      days: 90,
      totalDeals: 0,
      totalAmount: '0',
      openCount: 0,
      openAmount: '0',
      wonCount: 0,
      wonAmount: '0',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: null,
      avgCycleDays: null,
      funnel: [],
      lostReasons: [],
    });
    const empty90Html = render(<SalesPanel slug="acme" />);
    expect(empty90Html).toContain('data-testid="sales-analytics-period"');
    expect(empty90Html).toContain(T.sales.empty);
  });

  it('formats USD Global Mode board and analytics figures in org base currency with non-base currency notices (#11193)', () => {
    client.current.setQueryData(['crm', 'deals', 'board', {}], {
      currency: 'USD',
      otherCurrencyCount: 1,
      otherCurrencies: ['EUR'],
      columns: [
        { stage: stage('s1', 'New', 'open', 1), count: 2, total: '12500.50', otherCurrencyCount: 1, cards: [], truncated: false },
        { stage: stage('s3', 'Won', 'won', 2), count: 1, total: '5000.00', cards: [], truncated: false },
      ],
    });
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], {
      days: 90,
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR'],
      totalDeals: 2,
      totalAmount: '17500.5',
      openCount: 1,
      openAmount: '12500.5',
      wonCount: 1,
      wonAmount: '5000',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: 100,
      avgCycleDays: 7,
      funnel: [
        { stageId: 's1', name: 'New', kind: 'open', position: 1, currentCount: 1, currentAmount: '12500.5', reachedCount: 2, reachedAmount: '17500.5', conversionFromPrevPct: 100, conversionFromTopPct: 100 },
      ],
      lostReasons: [],
    });

    const html = render(<SalesPanel slug="acme" />);
    expect(html).toContain(formatMoney('12500.5', activeLocale(), 'USD'));
    expect(html).toContain(formatMoney('5000', activeLocale(), 'USD'));
    expect(html).not.toContain('₫');
    expect(html).toContain('data-testid="sales-board-other-currency-notice"');
    expect(html).toContain('data-testid="sales-analytics-other-currency-notice"');
    expect(html).toContain('EUR');
  });

  it('holds all the post report output in one place, with the figures only once (#3658)', () => {
    const html = render(<PostsPanel slug="acme" />);
    expect(html).toContain(T.posts.title);
    // The figures, the goals, the team report, the links for clients and the e-mail schedules, in this order.
    const order = ['stub:metrics', 'stub:goals', 'stub:team', 'stub:links', 'stub:schedules'].map((m) => html.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    // No figure card of its own beside the figures of the report.
    expect(html).not.toContain('<dl');
    expect(html).toContain('href="/$slug/social"');
  });

  it('lists the ad accounts, one with no figures yet, one with its month, with no result kind chosen', () => {
    const base = { connectionId: 'c', connectionStatus: 'active', provider: 'sandbox', resultKind: null };
    const range = adsRange('thisMonth', 'Asia/Ho_Chi_Minh', new Date());
    client.current.setQueryData(['ads', 'accounts', null], [
      { ...base, id: 'a1', name: 'Tài khoản mới', currency: null, timeZone: null },
      { ...base, id: 'a2', name: 'Tài khoản chạy', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' },
      { ...base, id: 'a3', name: 'Tài khoản đang tải', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' },
    ]);
    client.current.setQueryData(['ads', 'summary', { adAccountId: 'a2', from: range.from, to: range.to }], {
      total: { spend: '120000', impressions: 5000, clicks: 40, results: null, costPerResult: null },
      resultKind: null,
    });
    const html = render(<AdsPanel slug="acme" />);
    expect(html).toContain('Tài khoản mới');
    expect(html).toContain(T.ads.noFigures);
    expect(html).toContain('Tài khoản chạy');
    expect(html).toContain('Tài khoản đang tải');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('>…<');
    expect(html).toContain(formatMoney('120000', activeLocale(), 'VND'));
    expect(html).toContain(formatNumber(5000, activeLocale()));
    expect(html).toContain('href="/$slug/ads"');
  });

  it('renders QuotesPanel using StatStrip, StatCard, and InfoPopover note (#9225)', () => {
    client.current.setQueryData(['crm', 'quotes', 'report', { days: 90 }], {
      sent: { count: 2, total: '5000000' },
      byStatus: [
        { status: 'sent', count: 1, total: '2000000' },
        { status: 'accepted', count: 1, total: '3000000' },
      ],
    });
    const html = render(<QuotesPanel slug="acme" />);
    expect(html).toContain('data-slot="stat-strip"');
    expect(html).toContain('data-slot="stat-card"');
    expect(html).toContain('data-slot="info-popover-trigger"');
    expect(html).toContain(`aria-label="${T.quotes.title}"`);
    expect(html).not.toContain('<dl');
  });

  it('renders QuotesPanel per currency without summing mixed currencies (#11194)', () => {
    client.current.setQueryData(['org', 'get', null], { role: 'owner', members: [], baseCurrency: 'USD', localizationPack: 'global' });
    client.current.setQueryData(['crm', 'quotes', 'report', { days: 90 }], {
      days: 90,
      currency: null,
      mixedCurrencies: true,
      sent: { count: 2, total: '2501' },
      byStatus: [
        { status: 'sent', count: 1, total: '1250.50' },
        { status: 'accepted', count: 1, total: '1250.50' },
      ],
      byCurrency: [
        {
          currency: 'USD',
          sent: { count: 2, total: '2501' },
          byStatus: [
            { status: 'sent', count: 1, total: '1250.50' },
            { status: 'accepted', count: 1, total: '1250.50' },
          ],
        },
        {
          currency: 'EUR',
          sent: { count: 1, total: '800.00' },
          byStatus: [{ status: 'sent', count: 1, total: '800.00' }],
        },
      ],
    });
    const html = render(<QuotesPanel slug="acme" />);
    expect(html).toContain(formatMoney('2501', activeLocale(), 'USD'));
    expect(html).toContain(formatMoney('1250.50', activeLocale(), 'USD'));
    expect(html).toContain(formatMoney('800.00', activeLocale(), 'EUR'));
    expect(html).toContain(' · ');
    expect(html).toContain(T.quotes.count.replace('{count, number}', '3'));
    expect(html).not.toContain('3.301');
    expect(html).not.toContain('3,301');
  });

  it('renders mixed-currency QuotesPanel even when org base currency has zero quotes (#11194)', () => {
    client.current.setQueryData(['org', 'get', null], { role: 'owner', members: [], baseCurrency: 'USD', localizationPack: 'global' });
    client.current.setQueryData(['crm', 'quotes', 'report', { days: 90 }], {
      days: 90,
      currency: null,
      mixedCurrencies: true,
      sent: { count: 0, total: '0' },
      byStatus: [
        { status: 'sent', count: 0, total: '0' },
        { status: 'accepted', count: 0, total: '0' },
        { status: 'declined', count: 0, total: '0' },
      ],
      byCurrency: [
        {
          currency: 'EUR',
          sent: { count: 1, total: '800.00' },
          byStatus: [{ status: 'sent', count: 1, total: '800.00' }],
        },
        {
          currency: 'VND',
          sent: { count: 1, total: '5000000' },
          byStatus: [{ status: 'accepted', count: 1, total: '5000000' }],
        },
      ],
    });
    const html = render(<QuotesPanel slug="acme" />);
    expect(html).not.toContain(T.quotes.empty);
    expect(html).toContain(formatMoney('800.00', activeLocale(), 'EUR'));
    expect(html).toContain(formatMoney('5000000', activeLocale(), 'VND'));
    expect(html).toContain(T.quotes.count.replace('{count, number}', '2'));
  });

  it('says no ad account is connected yet', () => {
    client.current.setQueryData(['ads', 'accounts', null], []);
    expect(render(<AdsPanel slug="acme" />)).toContain(T.ads.empty);
  });

  it('scopes both board and analytics to the sole active (default) pipeline so archived-pipeline deals do not skew analytics (#12026)', () => {
    const solePipelineId = '01900000-0000-7000-8000-000000000501';
    client.current.setQueryData(['crm', 'pipeline', 'list', {}], [
      {
        id: solePipelineId,
        name: 'Quy trình chính',
        isDefault: true,
        position: 1,
        archivedAt: null,
        openDealCount: 1,
        stageCount: 3,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ]);
    client.current.setQueryData(['crm', 'deals', 'board', { pipelineId: solePipelineId }], {
      pipelineId: solePipelineId,
      currency: 'VND',
      columns: [
        { stage: stage('s1', 'Mới', 'open', 1), count: 1, total: '1000000', cards: [], truncated: false },
        { stage: stage('s2', 'Thắng', 'won', 2), count: 1, total: '2000000', cards: [], truncated: false },
      ],
    });
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90, pipelineId: solePipelineId }], {
      days: 90,
      pipelineId: solePipelineId,
      totalDeals: 2,
      totalAmount: '3000000',
      openCount: 1,
      openAmount: '1000000',
      wonCount: 1,
      wonAmount: '2000000',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: 100,
      avgCycleDays: 5,
      funnel: [
        { stageId: 's1', pipelineId: solePipelineId, name: 'Mới', kind: 'open', position: 1, currentCount: 1, currentAmount: '1000000', reachedCount: 2, reachedAmount: '3000000', conversionFromPrevPct: 100, conversionFromTopPct: 100 },
      ],
      lostReasons: [{ reason: 'Chỉ thuộc quy trình chính', category: 'other', count: 1, amount: '500000', sharePct: 100 }],
    });
    // Poison unscoped analytics cache representing an archived second pipeline's deals in range.
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], {
      days: 90,
      pipelineId: null,
      totalDeals: 9,
      totalAmount: '99000000',
      openCount: 1,
      openAmount: '1000000',
      wonCount: 8,
      wonAmount: '98000000',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: 100,
      avgCycleDays: 20,
      funnel: [],
      lostReasons: [{ reason: 'Từ quy trình đã lưu trữ', category: 'other', count: 1, amount: '98000000', sharePct: 100 }],
    });

    const html = render(<SalesPanel slug="acme" />);
    // Single active pipeline keeps the header clean without a pipeline switcher.
    expect(html).not.toContain('data-testid="reports-sales-pipeline-select"');
    // Both board and analytics read the sole active pipeline's scoped query keys.
    expect(html).toContain(formatMoney('2000000', activeLocale()));
    expect(html).toContain('Chỉ thuộc quy trình chính');
    expect(html).not.toContain('Từ quy trình đã lưu trữ');
    expect(html).not.toContain(formatMoney('99000000', activeLocale()));
  });

  it('shows pipeline switcher when 2+ active pipelines exist and scopes both board and analytics to the default pipeline (#12026)', () => {
    const pl1 = '01900000-0000-7000-8000-000000000511';
    const pl2 = '01900000-0000-7000-8000-000000000512';
    client.current.setQueryData(['crm', 'pipeline', 'list', {}], [
      { id: pl1, name: 'Bán lẻ', isDefault: true, position: 1, archivedAt: null, openDealCount: 1, stageCount: 3, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
      { id: pl2, name: 'Bán sỉ B2B', isDefault: false, position: 2, archivedAt: null, openDealCount: 1, stageCount: 3, createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' },
    ]);
    client.current.setQueryData(['crm', 'deals', 'board', { pipelineId: pl1 }], {
      pipelineId: pl1,
      currency: 'VND',
      columns: [{ stage: stage('s1', 'Mới', 'open', 1), count: 1, total: '4000000', cards: [], truncated: false }],
    });
    client.current.setQueryData(['crm', 'deals', 'analytics', { days: 90, pipelineId: pl1 }], {
      days: 90,
      pipelineId: pl1,
      totalDeals: 1,
      totalAmount: '4000000',
      openCount: 1,
      openAmount: '4000000',
      wonCount: 0,
      wonAmount: '0',
      lostCount: 0,
      lostAmount: '0',
      winRatePct: null,
      avgCycleDays: null,
      funnel: [],
      lostReasons: [],
    });

    const html = render(<SalesPanel slug="acme" />);
    expect(html).toContain('data-testid="reports-sales-pipeline-select"');
    expect(html).toContain('Bán lẻ');
    expect(html).toContain('Bán sỉ B2B');
    expect(html).toContain(formatMoney('4000000', activeLocale()));
  });
});
