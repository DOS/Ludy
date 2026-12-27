// SPDX-License-Identifier: AGPL-3.0-only
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AccrualToCashBridge, FinanceOverview } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { CashVsAccrualBridgeCard } from '../src/components/cash-vs-accrual-bridge.tsx';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));

const { OverviewCards } = await import('../src/routes/accounting-overview.tsx');

const vnBridge: AccrualToCashBridge = {
  accrualNetProfit: '80000000',
  deltaAr: '-60000000',
  deltaAp: '10000000',
  nonCashDepreciation: '5000000',
  otherOperatingAdjustments: '0',
  cashNetOperatingProfit: '35000000',
  arAccountCode: '131',
  apAccountCode: '331',
  depreciationAccountCode: '214',
};

const intlBridge: AccrualToCashBridge = {
  accrualNetProfit: '1000.50',
  deltaAr: '-250.25',
  deltaAp: '50',
  nonCashDepreciation: '30',
  otherOperatingAdjustments: '-10',
  cashNetOperatingProfit: '820.25',
  arAccountCode: '1100',
  apAccountCode: '2000',
  depreciationAccountCode: '1510',
};

const figure = { amount: '35000000', previous: '20000000', change: '15000000', changePercent: '75.0' };
const overviewData: FinanceOverview = {
  range: 'this_month',
  from: '2026-05-01',
  to: '2026-05-31',
  previousFrom: '2026-04-01',
  previousTo: '2026-04-30',
  comparison: 'month',
  empty: false,
  cash: figure,
  profit: figure,
  receivables: figure,
  payables: figure,
  months: [
    { month: '2025-12', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-04', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-05', revenue: '0', costs: '0', profit: '0' },
  ],
  expenses: [],
  unmapped: 0,
  basis: 'cash',
  cashBridge: vnBridge,
};

async function renderCards(locale: 'vi' | 'en', data: FinanceOverview): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OverviewCards data={data} slug="demo" basis={data.basis ?? 'accrual'} />
      </IntlProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

describe('CashVsAccrualBridgeCard (#12903)', () => {
  it('renders deterministic Accrual-to-Cash Bridge with VN COA codes (131/331/214) in Vietnamese', () => {
    const html = renderToString(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CashVsAccrualBridgeCard bridge={vnBridge} activeBasis="cash" />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="cash-vs-accrual-bridge-card"');
    expect(html).toContain('Cầu nối Dồn tích sang Thực thu - Thực chi');
    expect(html).toContain('131');
    expect(html).toContain('331');
    expect(html).toContain('214');
    expect(html).toContain('Thực thu - Thực chi');
    expect(html).not.toContain('bridge-amount-otherOperatingAdjustments');
  });

  it('renders international COA codes (1100/2000/1510) and non-zero residual row in English', () => {
    const html = renderToString(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
        <CashVsAccrualBridgeCard bridge={intlBridge} activeBasis="accrual" />
      </IntlProvider>,
    );
    expect(html).toContain('Accrual-to-Cash Bridge');
    expect(html).toContain('1100');
    expect(html).toContain('2000');
    expect(html).toContain('1510');
    expect(html).toContain('bridge-amount-otherOperatingAdjustments');
  });

  it('switches the profit card label to Cash operating profit when basis is cash', async () => {
    const viHtml = await renderCards('vi', overviewData);
    expect(viHtml).toContain(catalog('vi').financeOverview.cards.profitCash.label);
    const enHtml = await renderCards('en', overviewData);
    expect(enHtml).toContain(catalog('en').financeOverview.cards.profitCash.label);
  });
});
