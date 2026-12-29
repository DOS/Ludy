// SPDX-License-Identifier: AGPL-3.0-only
// UI test for the AI-off CRM "Tuần rồi" block (#8181; plan docs/plan/vy.md section 5 C5):
// renders deterministic weekly sales figures, fixed Vietnamese/English template sentence, decimal-string
// currency totals, source breakdown, open deals by stage, stale deals, and empty-week copy with zero AI calls.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SalesWeekSummary } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) =>
        prop === 'queryOptions'
          ? (opts?: { input?: unknown }) => ({
              queryKey: [...path, opts?.input ?? {}],
              queryFn: () => Promise.reject(new Error('not fetched in static test')),
            })
          : node([...path, prop]),
    });
  return { orpc: node([]), client: {}, queryClient: qcHolder.current, errorMessage: (e: unknown) => String(e) };
});

const { SalesWeekCard } = await import('../src/components/sales-week-card.tsx');

const SEEDED_SUMMARY: SalesWeekSummary = {
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  newContacts: {
    total: 5,
    bySource: [
      { source: 'facebook_page', count: 3 },
      { source: 'zalo_oa', count: 2 },
    ],
  },
  newDeals: 4,
  quotes: { sent: 6, accepted: 2, declined: 1, expired: 1 },
  orders: { count: 2, valueByCurrency: { VND: '35000000' } },
  deliveries: { delivered: 3, failed: 1 },
  support: { inquiries: 12, answered: 10, waiting: 2, medianReplyMinutes: 95, partial: false },
  openDealsByStage: [
    { stageId: '00000000-0000-4000-8000-000000000001', stageName: 'Báo giá', position: 3, count: 3, valueByCurrency: { VND: '45000000' } },
  ],
  staleDeals: [
    {
      dealId: '00000000-0000-4000-8000-000000000010',
      stageId: '00000000-0000-4000-8000-000000000001',
      amount: '25000000',
      currency: 'VND',
      reason: 'past_close',
      sinceOn: '2026-12-01',
    },
  ],
  figures: ['1', '2', '25000000', '3', '35000000', '4', '45000000', '5', '6'],
  tainted: true,
};

function renderCard(summary: SalesWeekSummary, locale: 'vi' | 'en' = 'vi'): string {
  const qc = qcHolder.current;
  qc.clear();
  qc.setQueryData(['crm', 'salesWeek', 'summary', {}], summary);
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale) as never}>
          <SalesWeekCard onOpenDeal={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('SalesWeekCard (AI-off CRM "Tuần rồi" block, #8181)', () => {
  it('renders deterministic Vietnamese figures, template sentence, decimal money, open stages, and stale deals without AI', () => {
    const html = renderCard(SEEDED_SUMMARY, 'vi');
    expect(html).toContain('data-testid="crm-sales-week-card"');
    expect(html).toContain('Tuần rồi');
    expect(html).toContain('5 liên hệ, 4 deal, 6 báo giá (2 chốt), 2 đơn');
    expect(html).toContain('35.000.000');
    expect(html).toContain('Facebook: 3, Zalo OA: 2');
    expect(html).toContain('6 gửi · 2 chốt');
    expect(html).toContain('1 từ chối · 1 hết hạn');
    expect(html).toContain('3 giao · 1 thất bại');
    expect(html).toContain('Báo giá');
    expect(html).toContain('25.000.000');
    expect(html).toContain('Quá hạn chốt');
    expect(html).toContain('Số liệu tổng hợp trực tiếp từ Ludy (không dùng AI).');
    expect(html).not.toContain('data-testid="proposal-source-tag"');
  });

  it('renders the calm empty-week template when there was no sales activity', () => {
    const empty: SalesWeekSummary = {
      weekStart: '2026-12-07',
      weekEnd: '2026-12-13',
      newContacts: { total: 0, bySource: [] },
      newDeals: 0,
      quotes: { sent: 0, accepted: 0, declined: 0, expired: 0 },
      orders: { count: 0, valueByCurrency: {} },
      deliveries: { delivered: 0, failed: 0 },
      support: { inquiries: 0, answered: 0, waiting: 0, medianReplyMinutes: null, partial: false },
      openDealsByStage: [],
      staleDeals: [],
      figures: ['0'],
      tainted: true,
    };
    const html = renderCard(empty, 'vi');
    expect(html).toContain('chưa có hoạt động bán hàng mới');
    expect(html).not.toContain('data-testid="sales-week-contacts"');
  });

  it('shows customer care: inquiries, answers, the typical reply time and who still waits (#13654)', () => {
    const vi = renderCard(SEEDED_SUMMARY, 'vi');
    expect(vi).toContain('Chăm sóc khách hàng');
    expect(vi).toContain('12 lượt khách nhắn · 10 đã trả lời');
    expect(vi).toContain('Thường trả lời sau 1 giờ 35 phút · 2 khách còn chờ trả lời');
    const one = renderCard({ ...SEEDED_SUMMARY, support: { inquiries: 1, answered: 0, waiting: 1, medianReplyMinutes: null, partial: false } }, 'en');
    expect(one).toContain('1 inquiry · 0 answered');
    expect(one).toContain('1 customer still waiting for a reply');
    expect(one).not.toContain('Typical reply after');
    const exact = renderCard({ ...SEEDED_SUMMARY, support: { inquiries: 1, answered: 1, waiting: 0, medianReplyMinutes: 120, partial: false } }, 'en');
    expect(exact).toContain('Typical reply after 2 h');
    expect(exact).not.toContain('still waiting');
    const partial = renderCard({ ...SEEDED_SUMMARY, support: { ...SEEDED_SUMMARY.support, partial: true } }, 'vi');
    expect(partial).toContain('chỉ tính trên các hội thoại mới nhất');
  });

  it('leaves customer care out when nobody wrote or the member reads no channel', () => {
    const html = renderCard({ ...SEEDED_SUMMARY, support: { inquiries: 0, answered: 0, waiting: 0, medianReplyMinutes: null, partial: false } }, 'vi');
    expect(html).not.toContain('data-testid="sales-week-support"');
  });

  it('shows the partial-data warning even when inquiries is 0 and there is no other activity (#13694)', () => {
    const truncatedEmpty: SalesWeekSummary = {
      weekStart: '2026-12-07',
      weekEnd: '2026-12-13',
      newContacts: { total: 0, bySource: [] },
      newDeals: 0,
      quotes: { sent: 0, accepted: 0, declined: 0, expired: 0 },
      orders: { count: 0, valueByCurrency: {} },
      deliveries: { delivered: 0, failed: 0 },
      support: { inquiries: 0, answered: 0, waiting: 0, medianReplyMinutes: null, partial: true },
      openDealsByStage: [],
      staleDeals: [],
      figures: ['0'],
      tainted: true,
    };
    const html = renderCard(truncatedEmpty, 'vi');
    expect(html).not.toContain('chưa có hoạt động bán hàng mới');
    expect(html).toContain('data-testid="sales-week-support"');
    expect(html).toContain('chỉ tính trên các hội thoại mới nhất');
  });

  it('uses org baseCurrency for zero-order fallback and USD stage totals in Global Mode (#11193)', () => {
    const usdSummary: SalesWeekSummary = {
      ...SEEDED_SUMMARY,
      baseCurrency: 'USD',
      orders: { count: 0, valueByCurrency: {} },
      openDealsByStage: [
        {
          stageId: '00000000-0000-4000-8000-000000000001',
          stageName: 'Proposal',
          position: 2,
          count: 2,
          valueByCurrency: { USD: '12500.50' },
        },
      ],
      staleDeals: [],
    };
    const html = renderCard(usdSummary, 'en');
    expect(html).toContain(formatMoney('0', 'en', 'USD'));
    expect(html).toContain(formatMoney('12500.50', 'en', 'USD'));
    expect(html).not.toContain('₫');
  });
});
