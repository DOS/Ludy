// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware UX parity tests for International Accounting Standards (US GAAP, UK GAAP, IFRS for SMEs)
// across Accounting Overview, Finance Reports, and Tax Calendar (Refs #11956).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_STANDARD_META,
  type FinanceOverview,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { VN_ONLY_SHELL_ROUTES } from '../src/lib/apps.ts';
import {
  FINANCE_REPORTS_CATALOG,
  filterFinanceReports,
  resolveFinanceReportDisplay,
} from '../src/lib/finance-reports-catalog.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    org: {
      get: {
        queryOptions: () => ({ queryKey: ['org.get'], queryFn: async () => null }),
      },
    },
    booksRegime: {
      effective: {
        queryOptions: () => ({ queryKey: ['booksRegime.effective'], queryFn: async () => null }),
      },
    },
    financeWorkbench: {
      summary: {
        queryOptions: () => ({ queryKey: ['workbench'], queryFn: async () => null }),
      },
    },
    financeDebtOffset: {
      candidates: {
        queryOptions: () => ({ queryKey: ['financeDebtOffset.candidates'], queryFn: async () => null }),
      },
      propose: {
        mutationOptions: () => ({ mutationFn: async () => ({}) }),
      },
    },
  },
  client: {},
  queryClient: {},
  apiFetch: () => undefined,
  getCurrentOrg: () => null,
  errorMessage: String,
}));

const { InternationalOverviewBanner, OverviewCards } = await import('../src/routes/accounting-overview.tsx');
const { InternationalReportsHero } = await import('../src/routes/finance-reports.tsx');
const { InternationalTaxCalendarView } = await import('../src/routes/tax-calendar.tsx');
const { FrequentReportsCard } = await import('../src/components/frequent-reports-card.tsx');
const { AccountingWorkbench } = await import('../src/components/accounting-workbench.tsx');

const sampleFigure = { amount: '12500.00', previous: '10000.00', change: '2500.00', changePercent: '25.0' };
const sampleOverview: FinanceOverview = {
  range: 'this_month',
  from: '2026-05-01',
  to: '2026-05-31',
  previousFrom: '2026-04-01',
  previousTo: '2026-04-30',
  comparison: 'month',
  empty: false,
  cash: sampleFigure,
  profit: sampleFigure,
  receivables: sampleFigure,
  payables: sampleFigure,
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
};

async function renderInRouter(locale: 'vi' | 'en', node: ReactNode): Promise<string> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

const VN_JARGON = /(?:Thông tư\s*(?:133|200|99|80|103)|Circular\s*(?:133|200|99|80|103)|HTKK|01\/GTGT|01\/NTNN|TK\s*131|TK\s*331|B01-DN|B01a-DNN)/i;
const COWORKER_CHAT_JARGON = /(?:hỏi\s+ly|ask\s+ly)/i;

describe('International accounting UX parity (#11956)', () => {
  describe('Accounting Overview', () => {
    it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)(
      'renders active standard badge, 4-digit COA hints, and 1-click statements link for %s without VN jargon',
      async (regime: InternationalAccountingRegime) => {
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInRouter(
            locale,
            <>
              <InternationalOverviewBanner
                slug="acme-global"
                regime={regime}
                fiscalYearEndMonth={ACCOUNTING_STANDARD_META[regime].defaultFiscalYearEndMonth}
                chartVersion="2026.1"
              />
              <OverviewCards data={sampleOverview} slug="acme-global" isInternational />
              <FrequentReportsCard slug="acme-global" isGlobalPack activeRegime={regime} />
            </>,
          );
          expect(html).toContain(ACCOUNTING_STANDARD_META[regime].displayLabel);
          expect(html).toContain('1000/1010');
          expect(html).toContain('1100');
          expect(html).toContain('2000');
          expect(html).toContain('/acme-global/ledger?report=statements');
          expect(html).toContain('/acme-global/accounting/tax-calendar');
          expect(html).toContain('data-testid="overview-intl-standard-badge"');
          expect(html).toContain('data-testid="overview-intl-tax-calendar-link"');
          expect(html).toContain('data-testid="overview-card-coa-cash"');
          expect(html).toContain('data-testid="overview-card-coa-receivables"');
          expect(html).toContain('data-testid="overview-card-coa-payables"');
          expect(html).toContain('data-testid="frequent-report-intl-statements"');
          expect(html).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
        }
      },
    );

    it('hides VN-only workbench shortcuts, enables Global DebtOffsetAdvancePanel (1100/2000), and links to Filing Reminders', async () => {
      const html = await renderInRouter(
        'en',
        <AccountingWorkbench slug="acme-global" ready={false} isGlobalPack />,
      );
      expect(html).toContain('data-testid="workbench-utility-intl-statements"');
      expect(html).toContain('data-testid="workbench-utility-tax-calendar"');
      expect(html).toContain('data-testid="workbench-utility-month-end"');
      expect(html).toContain('data-testid="debt-offset-panel"');
      expect(html).toContain('1100 / 2000');
      expect(html).toContain('/acme-global/accounting/tax-calendar');
      expect(html).toContain('/acme-global/accounting/month-end');
      expect(html).not.toContain('data-testid="workbench-utility-portal-sync"');
      expect(html).not.toContain('Bù trừ công nợ');
      expect(html).not.toContain('131');
      expect(html).not.toContain('331');
      expect(html).not.toMatch(VN_JARGON);
      expect(html).not.toMatch(COWORKER_CHAT_JARGON);
      expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/tax-calendar')).toBe(false);
      expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/month-end')).toBe(false);
    });

    it('preserves Vietnam TT133 OverviewCards and FrequentReportsCard untouched', async () => {
      const html = await renderInRouter(
        'vi',
        <>
          <OverviewCards data={sampleOverview} slug="acme-vn" />
          <FrequentReportsCard slug="acme-vn" />
        </>,
      );
      expect(html).not.toContain('data-testid="overview-card-coa-cash"');
      expect(html).not.toContain('data-testid="frequent-report-intl-statements"');
      expect(html).toContain('CN-131');
      expect(html).toContain('SQ-111/112');
      expect(html).toContain('01/GTGT');
    });
  });

  describe('Finance Reports Hub', () => {
    it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)(
      'renders International Financial Statements hero with PDF/Excel export and standard titles for %s',
      async (regime: InternationalAccountingRegime) => {
        const meta = ACCOUNTING_STANDARD_META[regime];
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInRouter(
            locale,
            <InternationalReportsHero
              slug="acme-global"
              regime={regime}
              period="2026-05"
              onExportExcel={() => undefined}
            />,
          );
          expect(html).toContain(meta.displayLabel);
          expect(html).toContain(meta.statementTitles.balanceSheet);
          expect(html).toContain(meta.statementTitles.incomeStatement);
          expect(html).toContain(meta.statementTitles.cashFlow);
          expect(html).toContain('data-testid="finance-reports-intl-open-statements"');
          expect(html).toContain('data-testid="finance-reports-intl-export-xlsx"');
          expect(html).toContain('4000-8999');
          expect(html).toContain('1000-8999');
          expect(html).toContain('/acme-global/ledger?report=statements&amp;period=2026-05');
          expect(html).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
        }
      },
    );

    it('replaces VN 3-digit account codes in catalog display for Global orgs while keeping VN catalog intact', () => {
      const globalItems = filterFinanceReports('', 'all', [], { isGlobalPack: true });
      for (const item of globalItems) {
        const enDisplay = resolveFinanceReportDisplay(item, 'en', true);
        const viDisplay = resolveFinanceReportDisplay(item, 'vi', true);
        const combined = `${enDisplay.code} ${enDisplay.title} ${enDisplay.description} ${viDisplay.code} ${viDisplay.title} ${viDisplay.description}`;
        expect(combined, item.id).not.toMatch(VN_JARGON);
        expect(combined, item.id).not.toMatch(/\b(?:CN-131|CN-331|TN-131|SQ-111\/112|TK-156|TSCD-211|S38-DN|S10-DN|2294|TT 48\/2019|Circular 48\/2019)\b/i);
      }

      // 4-digit international COA search works for Global orgs.
      expect(filterFinanceReports('1010', 'all', [], { isGlobalPack: true }).map((r) => r.id)).toContain('cash_bank');
      expect(filterFinanceReports('1100', 'all', [], { isGlobalPack: true }).map((r) => r.id)).toContain('ar_customers');
      expect(filterFinanceReports('2000', 'all', [], { isGlobalPack: true }).map((r) => r.id)).toContain('ap_vendors');

      // VN catalog display remains 100% unchanged.
      const vnAr = FINANCE_REPORTS_CATALOG.find((r) => r.id === 'ar_customers')!;
      expect(resolveFinanceReportDisplay(vnAr, 'vi', false).code).toBe('CN-131');
      expect(resolveFinanceReportDisplay(vnAr, 'en', false).description).toContain('131');
    });
  });

  describe('Tax Calendar (International filing guidance)', () => {
    it.each([
      { regime: 'us_gaap' as const, countryCode: 'US', baseCurrency: 'USD', fyMonth: 12, expectedNote: 'IRS Form 1120' },
      { regime: 'uk_gaap' as const, countryCode: 'GB', baseCurrency: 'GBP', fyMonth: 3, expectedNote: 'CT600' },
      { regime: 'ifrs_sme' as const, countryCode: 'SG', baseCurrency: 'SGD', fyMonth: 12, expectedNote: '1000/1010' },
    ])(
      'renders fiscal year-end & jurisdiction guidance for $regime ($countryCode) without VN statutory deadlines',
      async ({ regime, countryCode, baseCurrency, fyMonth, expectedNote }) => {
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInRouter(
            locale,
            <InternationalTaxCalendarView
              slug="acme-global"
              countryCode={countryCode}
              baseCurrency={baseCurrency}
              regime={regime}
              fiscalYearEndMonth={fyMonth}
            />,
          );
          expect(html).toContain(ACCOUNTING_STANDARD_META[regime].displayLabel);
          expect(html).toContain(countryCode);
          expect(html).toContain(baseCurrency);
          expect(html).toContain(expectedNote);
          expect(html).toContain('1000/1010');
          expect(html).toContain('1100');
          expect(html).toContain('2000');
          expect(html).toContain('/acme-global/ledger?report=statements');
          expect(html).toContain('data-testid="intl-tax-calendar-summary"');
          expect(html).toContain('data-testid="intl-tax-calendar-guidance"');
          expect(html).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
        }
      },
    );
  });
});
