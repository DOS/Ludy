// SPDX-License-Identifier: AGPL-3.0-only
// Frontend regression tests for International Financial Statements comparative columns,
// currency-aware variance badges, Ly commentary, WCAG 2.5.3 labels, and Global 1100/2000
// ledger balance confirmation unlock (Wave 18-1, issue #12568).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_STANDARD_META,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type StatementLineDrilldown,
  type StatementsVariance,
  type StatementVarianceCommentaryOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { buildInternationalStatementsPrintHtml } from '../src/lib/intl-statements-print.ts';
import {
  computeFallbackLineVariance,
  isDrillableStatementLineCode,
  statementVarianceFingerprint,
  statementVarianceMinAmount,
} from '../src/lib/statement-variance.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTRY_UUID_1 = '22222222-3333-4444-8555-666666666661';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  slug: 'acme-us',
  orgSlug: 'acme-us',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  localizationPack: 'global' as 'vn' | 'global',
  currency: 'USD',
  entityId: '00000000-0000-4000-8000-0000000000a1',
  search: { report: 'parties', period: '2026-Q2' } as Record<string, string>,
  aiMeter: { aiOn: true, state: 'ok' as 'ok' | 'stop', resetAt: null as string | null },
  commentaryCalls: [] as Array<Record<string, unknown>>,
  confirmDialogProps: [] as Array<Record<string, unknown>>,
  ledgerReport: null as null | Record<string, unknown>,
  statementsPayload: null as null | Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    hash,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      href = `${href}?${new URLSearchParams(search).toString()}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: testState.slug }),
  useSearch: () => testState.search,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.entityId,
    entities: [
      { id: ENTITY_A, name: 'Acme US Inc.', isDefault: true, kind: 'company' },
      { id: ENTITY_B, name: 'Acme UK Ltd.', isDefault: false, kind: 'company' },
    ],
  }),
}));

vi.mock('../src/components/party-balance-confirmation-dialog.tsx', () => ({
  PartyBalanceConfirmationDialog: (props: Record<string, unknown>) => {
    testState.confirmDialogProps.push(props);
    return <div data-testid="mock-balance-confirmation-dialog" data-account={String(props.defaultAccountCode)} />;
  },
}));

vi.mock('../src/components/period-lock.tsx', () => ({ PeriodLockPanel: () => null }));
vi.mock('../src/components/year-archive.tsx', () => ({ YearArchivePanel: () => null }));
vi.mock('../src/components/tt58-books-panel.tsx', () => ({ Tt58BooksPanel: () => null }));
vi.mock('../src/components/tt58-statements-panel.tsx', () => ({ Tt58StatementsPanel: () => null }));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h('div', { 'data-mock-sheet': open ? 'open' : 'closed' }, open ? children : null),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      ...rest
    }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = [...path, opts?.input ?? null];
            const route = path.join('.');
            if (route === 'org.get') {
              return {
                queryKey: [...key, testState.orgSlug, testState.localizationPack, testState.role],
                queryFn: async () => ({
                  slug: testState.orgSlug,
                  role: testState.role,
                  localizationPack: testState.localizationPack,
                  baseCurrency: testState.currency,
                  countryCode: testState.localizationPack === 'global' ? 'US' : 'VN',
                }),
              };
            }
            if (route === 'org.taxProfile') {
              return { queryKey: key, queryFn: async () => ({ fiscalYearEndMonth: 12 }) };
            }
            if (route === 'ai.meter') {
              return {
                queryKey: [...key, testState.aiMeter.aiOn, testState.aiMeter.state],
                queryFn: async () => testState.aiMeter,
              };
            }
            if (route === 'ledger.period') {
              return { queryKey: [...key, testState.entityId], queryFn: async () => testState.ledgerReport };
            }
            if (route === 'ledger.statements') {
              return { queryKey: [...key, testState.entityId], queryFn: async () => testState.statementsPayload };
            }
            if (route === 'ledger.statementVarianceCommentary') {
              return {
                queryKey: key,
                queryFn: async (): Promise<StatementVarianceCommentaryOut> => {
                  testState.commentaryCalls.push(opts?.input ?? {});
                  return {
                    ai: 'used',
                    headline: 'Review 2 key financial statement variances for 2026-Q2.',
                    highlights: ['Consider reviewing IS line net_revenue: up 6,000.00 USD (50.00%).'],
                    fallback: false,
                  };
                },
              };
            }
            if (route === 'ledger.statementLineDrilldown') {
              return {
                queryKey: key,
                queryFn: async (): Promise<StatementLineDrilldown> => ({
                  legalEntityId: testState.entityId,
                  regime: 'us_gaap',
                  statement: 'b02',
                  lineCode: 'revenue',
                  lineLabel: 'Operating Revenue',
                  fromDate: '2026-04-01',
                  toDate: '2026-06-30',
                  compareFromDate: '2025-04-01',
                  compareToDate: '2025-06-30',
                  lineTotal: {
                    current: '18000',
                    prior: '0',
                    deltaVnd: '18000',
                    deltaPct: null,
                    direction: 'up',
                  },
                  accounts: [
                    {
                      accountCode: '4000',
                      accountName: 'Operating Revenue',
                      current: '18000',
                      prior: '0',
                      deltaVnd: '18000',
                      deltaPct: null,
                      direction: 'up',
                    },
                  ],
                  vouchers: [
                    {
                      entryId: ENTRY_UUID_1,
                      voucherLabel: 'INV-2026-001',
                      entryDate: '2026-05-12',
                      description: 'Enterprise SaaS subscription Q2',
                      sourceKind: 'invoice',
                      accountCodes: ['4000'],
                      partyName: 'Northwind LLC',
                      amountVnd: '18000',
                      reversal: false,
                    },
                  ],
                  truncated: false,
                }),
              };
            }
            if (route === 'chart.get') {
              return { queryKey: key, queryFn: async () => ({ agents: [] }) };
            }
            if (route === 'chart.templates') {
              return { queryKey: key, queryFn: async () => [] };
            }
            return { queryKey: key, queryFn: async () => null };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({ queryKey: path, queryFn: async () => null });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => undefined, ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: testState.queryClient,
    apiFetch: () => Promise.reject(new Error('not called')),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => testState.orgSlug,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { InternationalStatementsPanel } = await import(
  '../src/components/finance/international-statements-panel.tsx'
);
const { StatementDrilldownSheet } = await import('../src/components/finance/statement-drilldown-sheet.tsx');
const { LedgerPage } = await import('../src/routes/ledger.tsx');

function makeIntlPayload(regime: InternationalAccountingRegime, currency: string): InternationalStatementsPayload {
  return {
    regime,
    currency,
    balanceSheet: {
      regime,
      titleEn: ACCOUNTING_STANDARD_META[regime].statementTitles.balanceSheet,
      titleVi: `Bảng cân đối kế toán (${ACCOUNTING_STANDARD_META[regime].shortLabel})`,
      currency,
      currentAssets: {
        key: 'current_assets',
        labelEn: 'Current Assets',
        labelVi: 'Tài sản ngắn hạn',
        lines: [
          {
            key: 'cash_and_equivalents',
            labelEn: 'Cash and Cash Equivalents',
            labelVi: 'Tiền và các khoản tương đương tiền',
            amount: '12500.00',
            accountCodes: ['1000', '1010'],
          },
        ],
        total: '12500.00',
      },
      nonCurrentAssets: {
        key: 'non_current_assets',
        labelEn: 'Non-Current Assets',
        labelVi: 'Tài sản dài hạn',
        lines: [],
        total: '0',
      },
      totalAssets: '12500.00',
      currentLiabilities: {
        key: 'current_liabilities',
        labelEn: 'Current Liabilities',
        labelVi: 'Nợ ngắn hạn',
        lines: [],
        total: '0',
      },
      nonCurrentLiabilities: {
        key: 'non_current_liabilities',
        labelEn: 'Non-Current Liabilities',
        labelVi: 'Nợ dài hạn',
        lines: [],
        total: '0',
      },
      totalLiabilities: '0',
      equity: {
        key: 'equity',
        labelEn: "Stockholders' Equity",
        labelVi: 'Vốn chủ sở hữu',
        lines: [
          {
            key: 'retained_earnings',
            labelEn: 'Retained Earnings',
            labelVi: 'Lợi nhuận giữ lại',
            amount: '12500.00',
            accountCodes: ['3200'],
          },
        ],
        total: '12500.00',
      },
      totalEquity: '12500.00',
      totalLiabilitiesAndEquity: '12500.00',
      balanced: true,
      diff: '0',
      unmapped: [],
      totalLabels: {
        totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
        totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
        totalEquity: { en: "Total Stockholders' Equity", vi: 'Tổng vốn chủ sở hữu' },
        totalLiabilitiesAndEquity: { en: "Total Liabilities and Stockholders' Equity", vi: 'Tổng nguồn vốn' },
      },
    },
    incomeStatement: {
      regime,
      titleEn: ACCOUNTING_STANDARD_META[regime].statementTitles.incomeStatement,
      titleVi: `Báo cáo kết quả hoạt động kinh doanh (${ACCOUNTING_STANDARD_META[regime].shortLabel})`,
      currency,
      lines: [
        { key: 'revenue', labelEn: 'Operating Revenue', labelVi: 'Doanh thu', amount: '18000.00', accountCodes: ['4000'] },
        { key: 'net_revenue', labelEn: 'Net Revenue', labelVi: 'Doanh thu thuần', amount: '18000.00', total: true },
        { key: 'net_income', labelEn: 'Net Income', labelVi: 'Lợi nhuận sau thuế', amount: '7500.00', total: true },
      ],
      revenue: '18000.00',
      salesDeductions: '0',
      netRevenue: '18000.00',
      costOfGoodsSold: '0',
      grossProfit: '18000.00',
      sellingExpense: '0',
      adminExpense: '10500.00',
      otherOperatingExpense: '0',
      totalOperatingExpenses: '10500.00',
      operatingIncome: '7500.00',
      financeIncome: '0',
      fxGain: '0',
      financeExpense: '0',
      fxLoss: '0',
      netFinanceAndFx: '0',
      otherIncome: '0',
      otherExpense: '0',
      netOtherIncome: '0',
      profitBeforeTax: '7500.00',
      incomeTaxExpense: '0',
      netIncome: '7500.00',
      unmapped: [],
    },
    cashFlow: {
      regime,
      method: 'direct',
      titleEn: 'Statement of Cash Flows (Direct Method)',
      titleVi: 'Báo cáo lưu chuyển tiền tệ - Phương pháp trực tiếp',
      currency,
      operating: {
        key: 'operating',
        labelEn: 'Cash Flows from Operating Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động kinh doanh',
        lines: [
          {
            key: 'op_receipts_customers',
            labelEn: 'Cash Received from Customers',
            labelVi: 'Tiền thu từ khách hàng',
            amount: '16500.00',
          },
        ],
        total: '16500.00',
      },
      investing: {
        key: 'investing',
        labelEn: 'Cash Flows from Investing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động đầu tư',
        lines: [],
        total: '0',
      },
      financing: {
        key: 'financing',
        labelEn: 'Cash Flows from Financing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động tài chính',
        lines: [],
        total: '0',
      },
      fxEffectOnCash: '0',
      netChangeBeforeFx: '4500.00',
      netChangeInCash: '4500.00',
      openingCash: '8000.00',
      closingCash: '12500.00',
      actualClosingCash: '12500.00',
      balanced: true,
      diff: '0',
      summaryLines: [
        { key: 'net_change_in_cash', labelEn: 'Net Change in Cash', labelVi: 'Lưu chuyển tiền thuần', amount: '4500.00', total: true },
      ],
    },
  };
}

const SAMPLE_COMPARISON = {
  startOfYear: {
    asOf: '2025-12-31',
    amounts: {
      cash_and_equivalents: '8000.00',
      current_assets_total: '8000.00',
      total_assets: '8000.00',
      retained_earnings: '8000.00',
      total_equity: '8000.00',
      total_liabilities_and_equity: '8000.00',
    },
    balanced: true,
    unmapped: 0,
  },
  previous: {
    period: '2026-Q1',
    from: '2026-01-01',
    to: '2026-03-31',
    amounts: { revenue: '12000.00', net_revenue: '12000.00', net_income: '4000.00' },
    unmapped: 0,
  },
  lastYear: {
    period: '2025-Q2',
    from: '2025-04-01',
    to: '2025-06-30',
    amounts: { revenue: '0', net_revenue: '0', net_income: '2500.00' },
    unmapped: 0,
  },
};

const SAMPLE_VARIANCE: StatementsVariance = {
  b01StartOfYear: {
    cash_and_equivalents: { prior: '8000', deltaVnd: '4500', deltaPct: '56.25', direction: 'up', material: true },
    total_assets: { prior: '8000', deltaVnd: '4500', deltaPct: '56.25', direction: 'up', material: true },
  },
  b02Previous: {
    revenue: { prior: '12000', deltaVnd: '6000', deltaPct: '50.00', direction: 'up', material: true },
    net_revenue: { prior: '12000', deltaVnd: '6000', deltaPct: '50.00', direction: 'up', material: true },
    net_income: { prior: '4000', deltaVnd: '3500', deltaPct: '87.50', direction: 'up', material: true },
  },
  b02LastYear: {
    revenue: { prior: '0', deltaVnd: '18000', deltaPct: null, direction: 'up', material: true },
    net_revenue: { prior: '0', deltaVnd: '18000', deltaPct: null, direction: 'up', material: true },
    net_income: { prior: '2500', deltaVnd: '5000', deltaPct: '200.00', direction: 'up', material: true },
  },
  b03LastYear: {
    op_receipts_customers: { prior: '11500', deltaVnd: '5000', deltaPct: '43.48', direction: 'up', material: true },
    net_change_in_cash: { prior: '2500', deltaVnd: '2000', deltaPct: '80.00', direction: 'up', material: true },
  },
  topMovers: {
    b01: [
      {
        statement: 'b01',
        code: 'cash_and_equivalents',
        label: 'Cash and Cash Equivalents',
        category: 'cash',
        total: false,
        current: '12500',
        prior: '8000',
        deltaVnd: '4500',
        deltaPct: '56.25',
        direction: 'up',
        isNew: false,
      },
    ],
    b02: [
      {
        statement: 'b02',
        code: 'net_revenue',
        label: 'Net Revenue',
        category: 'revenue',
        total: true,
        current: '18000',
        prior: '12000',
        deltaVnd: '6000',
        deltaPct: '50.00',
        direction: 'up',
        isNew: false,
      },
    ],
    b02Basis: 'previous',
    b03: [],
    combined: [
      {
        statement: 'b02',
        code: 'net_revenue',
        label: 'Net Revenue',
        category: 'revenue',
        total: true,
        current: '18000',
        prior: '12000',
        deltaVnd: '6000',
        deltaPct: '50.00',
        direction: 'up',
        isNew: false,
      },
      {
        statement: 'b01',
        code: 'cash_and_equivalents',
        label: 'Cash and Cash Equivalents',
        category: 'cash',
        total: false,
        current: '12500',
        prior: '8000',
        deltaVnd: '4500',
        deltaPct: '56.25',
        direction: 'up',
        isNew: false,
      },
    ],
  },
};

function renderHtml(element: ReactElement, locale: 'en' | 'vi', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{element}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('frontend statement-variance helpers for international keys & currencies (#12568)', () => {
  it('accepts underscore semantic line codes and applies currency-aware fallback materiality floors', () => {
    expect(isDrillableStatementLineCode('cash_and_equivalents')).toBe(true);
    expect(isDrillableStatementLineCode('cost_of_goods_sold')).toBe(true);
    expect(isDrillableStatementLineCode('420a')).toBe(true);
    expect(isDrillableStatementLineCode('I. Assets')).toBe(false);

    expect(statementVarianceMinAmount('VND')).toBe('1000000');
    expect(statementVarianceMinAmount('USD')).toBe('50');
    expect(statementVarianceMinAmount('GBP')).toBe('40');
    expect(statementVarianceMinAmount('KWD')).toBe('15');
    expect(statementVarianceMinAmount('constructor')).toBe('50');

    expect(computeFallbackLineVariance('275', '200', 'USD').material).toBe(true);
    expect(computeFallbackLineVariance('125', '100', 'USD').material).toBe(false);
    expect(computeFallbackLineVariance('1500000', '1000000', 'VND').material).toBe(false);

    const fpUs = statementVarianceFingerprint({
      legalEntityId: ENTITY_A,
      period: '2026-Q2',
      regime: 'us_gaap',
      currency: 'USD',
      b01Balanced: true,
      b02Basis: 'previous',
      compareB02Period: '2026-Q1',
      compareB01AsOf: '2025-12-31',
      locale: 'en',
      variance: SAMPLE_VARIANCE,
    });
    const fpUk = statementVarianceFingerprint({
      legalEntityId: ENTITY_A,
      period: '2026-Q2',
      regime: 'uk_gaap',
      currency: 'GBP',
      b01Balanced: true,
      b02Basis: 'previous',
      compareB02Period: '2026-Q1',
      compareB01AsOf: '2025-12-31',
      locale: 'en',
      variance: SAMPLE_VARIANCE,
    });
    expect(fpUs).not.toBe(fpUk);
  });
});

describe('InternationalStatementsPanel comparative columns, variance badges, print HTML, and Ly commentary (#12568)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
    testState.commentaryCalls = [];
    testState.aiMeter = { aiOn: true, state: 'ok', resetAt: null };
  });

  it('renders Start-of-Year, Prior Period, Prior Year, Cash Flow Prior Year columns, variance badges, and Ly commentary with zero B01/B02/B03 leakage', () => {
    const payload = makeIntlPayload('us_gaap', 'USD');
    const enHtml = renderHtml(
      <InternationalStatementsPanel
        international={payload}
        period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
        orgName="Acme US Inc."
        legalEntityId={ENTITY_A}
        orgMatchesSlug
        comparison={SAMPLE_COMPARISON}
        cashFlowLastYear={{
          period: '2025-Q2',
          from: '2025-04-01',
          to: '2025-06-30',
          amounts: { op_receipts_customers: '11500.00', net_change_in_cash: '2500.00' },
        }}
        variance={SAMPLE_VARIANCE}
      />,
      'en',
      'USD',
    );

    expect(enHtml).toContain('Start of year');
    expect(enHtml).toContain('Prior period (2026-Q1)');
    expect(enHtml).toContain('Prior year (2025-Q2)');
    expect(enHtml).toContain('Change PoP (USD)');
    expect(enHtml).toContain('Change YoY (USD)');
    expect(enHtml).toContain('+56.25%');
    expect(enHtml).toContain('+50.00%');
    expect(enHtml).toContain('+200.00%');
    expect(enHtml).toContain('data-testid="intl-compare-select"');
    expect(enHtml).toContain('data-testid="statement-variance-commentary"');
    expect(enHtml).toContain('BS vs');
    expect(enHtml).toContain('IS vs 2026-Q1');
    expect(enHtml).not.toMatch(/\bB0[123]\b/);
    expect(enHtml).not.toMatch(/Hỏi Ly|Ask Ly/);

    // Printable HTML includes comparative columns + key variances summary + zero B01/B02/B03
    const printHtml = buildInternationalStatementsPrintHtml({
      international: payload,
      period: { period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' },
      orgName: 'Acme US Inc.',
      comparison: SAMPLE_COMPARISON,
      cashFlowLastYear: {
        period: '2025-Q2',
        from: '2025-04-01',
        to: '2025-06-30',
        amounts: { op_receipts_customers: '11500.00', net_change_in_cash: '2500.00' },
      },
      variance: SAMPLE_VARIANCE,
      locale: 'en',
      printHint: 'Print to PDF',
    });
    expect(printHtml).toContain('Start of Year (2025-12-31)');
    expect(printHtml).toContain('Prior Period (2026-Q1)');
    expect(printHtml).toContain('Prior Year Period (2025-Q2)');
    expect(printHtml).toContain('+56.25%');
    expect(printHtml).toContain('data-print-section="key-variances"');
    expect(printHtml).not.toMatch(/\bB0[123]\b/);
  });

  it('fails closed on StatementVarianceCommentaryCard when orgMatchesSlug is false (mounted with AI ready)', async () => {
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const payload = makeIntlPayload('ifrs_sme', 'SGD');
    setActiveLocale('en');
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <OrgCurrencyProvider currency="SGD">
            <I18nProvider>
              <InternationalStatementsPanel
                international={payload}
                period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                legalEntityId={ENTITY_A}
                orgMatchesSlug
                comparison={SAMPLE_COMPARISON}
                variance={SAMPLE_VARIANCE}
              />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    // With orgMatchesSlug=true and AI ready, the opt-in trigger is available.
    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).not.toBeNull();

    // Flipping orgMatchesSlug=false immediately hides the AI trigger and skips commentary RPC calls.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <OrgCurrencyProvider currency="SGD">
            <I18nProvider>
              <InternationalStatementsPanel
                international={payload}
                period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                legalEntityId={ENTITY_A}
                orgMatchesSlug={false}
                comparison={SAMPLE_COMPARISON}
                variance={SAMPLE_VARIANCE}
              />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).toBeNull();
    expect(testState.commentaryCalls).toHaveLength(0);
    await dom.teardownScopedDom();
  });
});

describe('WCAG 2.5.3 Label in Name in StatementDrilldownSheet and Global 1100/2000 ledger confirmation (#12568)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.confirmDialogProps = [];
    testState.slug = 'acme-us';
    testState.orgSlug = 'acme-us';
    testState.role = 'owner';
    testState.localizationPack = 'global';
    testState.currency = 'USD';
    testState.entityId = ENTITY_A;
    testState.search = { report: 'parties', period: '2026-Q2' };
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('satisfies WCAG 2.5.3 verbatim prefix for openVoucher/openVoucherAria and N/A/priorZeroAria in BOTH EN and VI', async () => {
    // Message catalog contract check in both locales
    expect(en.ledger.variance.priorZeroAria.startsWith(en.ledger.variance.notAvailable)).toBe(true);
    expect(viMessages.ledger.variance.priorZeroAria.startsWith(viMessages.ledger.variance.notAvailable)).toBe(true);
    expect(en.ledger.drilldown.openVoucherAria.startsWith(en.ledger.drilldown.openVoucher)).toBe(true);
    expect(viMessages.ledger.drilldown.openVoucherAria.startsWith(viMessages.ledger.drilldown.openVoucher)).toBe(true);

    // Mounted DOM verification in both EN and VI
    for (const locale of ['en', 'vi'] as const) {
      testState.queryClient.clear();
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      setActiveLocale(locale);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <StatementDrilldownSheet
                  open
                  orgMatchesSlug
                  onClose={() => undefined}
                  slug="acme-us"
                  period="2026-Q2"
                  legalEntityId={ENTITY_A}
                  sheetId={`sheet-${locale}`}
                  target={{
                    statement: 'b02',
                    lineCode: 'revenue',
                    lineLabel: 'Operating Revenue',
                    fromDate: '2026-04-01',
                    toDate: '2026-06-30',
                    compareFromDate: '2025-04-01',
                    compareToDate: '2025-06-30',
                    regime: 'us_gaap',
                    currency: 'USD',
                  }}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      const naBadge = container.querySelector('[data-testid="statement-drilldown-delta-pct"]');
      expect(naBadge, locale).not.toBeNull();
      const naVisible = (naBadge?.textContent ?? '').trim();
      const naAria = naBadge?.getAttribute('aria-label') ?? '';
      expect(naVisible, locale).toBe('N/A');
      expect(naAria.startsWith(naVisible), `${locale}: ${naAria}`).toBe(true);

      const voucherLink = container.querySelector('[data-testid="statement-drilldown-voucher-link-0"]');
      expect(voucherLink, locale).not.toBeNull();
      const linkVisible = (voucherLink?.textContent ?? '').trim();
      const linkAria = voucherLink?.getAttribute('aria-label') ?? '';
      expect(linkVisible.length, locale).toBeGreaterThan(0);
      expect(linkAria.startsWith(linkVisible), `${locale}: ${linkAria}`).toBe(true);

      await dom.teardownScopedDom();
    }
  });

  it('unlocks Global 1100/2000 balance confirmation on LedgerPage, fails closed on orgMatchesSlug mismatch, and resets dialog on entity switch', async () => {
    testState.ledgerReport = {
      period: { kind: 'quarter', period: '2026-Q2', from: '2026-04-01', to: '2026-06-30' },
      trialBalance: {
        rows: [],
        totals: { openingDebit: '0', openingCredit: '0', debit: '0', credit: '0', closingDebit: '0', closingCredit: '0' },
        balanced: true,
      },
      receivables: {
        accountCode: '1100',
        rows: [
          {
            partyId: 'p-cust-1',
            partyName: 'Northwind LLC',
            partyTaxCode: 'US-99-1234567',
            opening: '1000',
            increase: '500',
            decrease: '0',
            closing: '1500',
          },
        ],
        totals: { opening: '1000', increase: '500', decrease: '0', closing: '1500' },
      },
      payables: {
        accountCode: '2000',
        rows: [
          {
            partyId: 'p-vend-1',
            partyName: 'Contoso Supplies',
            partyTaxCode: 'US-88-7654321',
            opening: '200',
            increase: '300',
            decrease: '0',
            closing: '500',
          },
        ],
        totals: { opening: '200', increase: '300', decrease: '0', closing: '500' },
      },
    };

    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const renderLedger = async () => {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency={testState.currency}>
              <I18nProvider>
                <LedgerPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    await renderLedger();

    const arBtn = container.querySelectorAll('button').find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('Northwind LLC'),
    );
    expect(arBtn).toBeDefined();
    expect(arBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    await act(async () => {
      arBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.confirmDialogProps.at(-1)).toMatchObject({
      partyId: 'p-cust-1',
      defaultAccountCode: '131',
      isGlobalPack: true,
    });

    const apBtn = container.querySelectorAll('button').find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('Contoso Supplies'),
    );
    expect(apBtn).toBeDefined();
    await act(async () => {
      apBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.confirmDialogProps.at(-1)).toMatchObject({
      partyId: 'p-vend-1',
      defaultAccountCode: '331',
      isGlobalPack: true,
    });

    // Switch entity -> open confirmation dialog MUST reset cleanly
    testState.entityId = ENTITY_B;
    await renderLedger();
    expect(container.querySelector('[data-testid="mock-balance-confirmation-dialog"]')).toBeNull();

    // Fail-closed when org.slug !== route slug -> confirmation buttons MUST NOT render
    testState.orgSlug = 'other-org';
    testState.queryClient.clear();
    await renderLedger();
    const blockedBtn = container.querySelectorAll('button').find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('Northwind LLC'),
    );
    expect(blockedBtn).toBeUndefined();
  });

  it('enforces 1:1 EN/VI i18n parity, SPDX line 1, zero em dashes, and Vy-only guardrails', () => {
    const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v !== null && typeof v === 'object' ? flattenKeys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(flattenKeys(en.globalBooks.statements).sort()).toEqual(flattenKeys(viMessages.globalBooks.statements).sort());
    expect(flattenKeys(en.ledger.variance).sort()).toEqual(flattenKeys(viMessages.ledger.variance).sort());
    expect(flattenKeys(en.ledger.drilldown).sort()).toEqual(flattenKeys(viMessages.ledger.drilldown).sort());
    expect(flattenKeys(en.ledger.commentary).sort()).toEqual(flattenKeys(viMessages.ledger.commentary).sort());

    const files = [
      join(import.meta.dirname, '..', 'src', 'lib', 'statement-variance.ts'),
      join(import.meta.dirname, '..', 'src', 'lib', 'intl-statements-print.ts'),
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'international-statements-panel.tsx'),
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'statement-drilldown-sheet.tsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toContain('\u2014');
      expect(src, file).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);
    }
  });
});
