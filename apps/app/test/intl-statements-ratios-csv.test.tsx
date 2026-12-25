// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for International Financial Statements Ratio Strip and
// Comparative Formula-Safe CSV Export (Wave 21-4, issue #12742).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_STANDARD_META,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type StatementsVariance,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  INTL_STATEMENTS_CSV_REVOKE_DELAY_MS,
  INTL_STATEMENTS_CSV_UTF8_BOM,
  buildInternationalStatementsCsv,
  computeInternationalFinancialRatios,
  currencyMinorUnits,
  downloadInternationalStatementsCsv,
  escapeIntlStatementsCsvCell,
  formatIntlRatioMultiple,
  formatIntlRatioPercent,
  formatIntlStatementsCsvDecimalCell,
  internationalStatementsCsvFilename,
  neutralizeIntlStatementsCsvCell,
  type InternationalStatementsCsvLabels,
} from '../src/lib/intl-statements-ratios-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    chart: {
      get: {
        queryOptions: () => ({ queryKey: ['chart'], queryFn: async () => ({ agents: [] }) }),
      },
      templates: {
        queryOptions: () => ({ queryKey: ['chart', 'templates'], queryFn: async () => [] }),
      },
    },
    ai: {
      meter: {
        queryOptions: () => ({
          queryKey: ['ai', 'meter'],
          queryFn: async () => ({ aiOn: false, state: 'ok', resetAt: null }),
        }),
      },
    },
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { InternationalStatementsPanel } = await import(
  '../src/components/finance/international-statements-panel.tsx'
);

interface PayloadOverrides {
  currentAssets?: string;
  nonCurrentAssets?: string;
  currentLiabilities?: string;
  nonCurrentLiabilities?: string;
  totalEquity?: string;
  revenue?: string;
  netRevenue?: string;
  cogs?: string;
  grossProfit?: string;
  operatingIncome?: string;
  netIncome?: string;
  includeCashFlow?: boolean;
  cashLineLabelEn?: string;
  unmappedAccountName?: string;
}

function safeDecimalSum(a: string, b: string, fallback: string): string {
  try {
    return new Decimal(a).plus(new Decimal(b)).toFixed();
  } catch {
    return fallback;
  }
}

function makePayload(
  regime: InternationalAccountingRegime,
  currency: string,
  overrides: PayloadOverrides = {},
): InternationalStatementsPayload {
  const ca = overrides.currentAssets ?? '25000.50';
  const nca = overrides.nonCurrentAssets ?? '15000.00';
  const totalAssets =
    overrides.currentAssets !== undefined || overrides.nonCurrentAssets !== undefined
      ? safeDecimalSum(ca, nca, '40000.50')
      : '40000.50';
  const cl = overrides.currentLiabilities ?? '10000.20';
  const ncl = overrides.nonCurrentLiabilities ?? '5000.00';
  const totalLiab =
    overrides.currentLiabilities !== undefined || overrides.nonCurrentLiabilities !== undefined
      ? safeDecimalSum(cl, ncl, '15000.20')
      : '15000.20';
  const eq = overrides.totalEquity ?? '25000.30';
  const rev = overrides.revenue ?? '30000.00';
  const netRev = overrides.netRevenue ?? rev;
  const cogs = overrides.cogs ?? '12000.00';
  const gp = overrides.grossProfit ?? '18000.00';
  const opInc = overrides.operatingIncome ?? '9000.00';
  const netInc = overrides.netIncome ?? '6000.00';
  const meta = ACCOUNTING_STANDARD_META[regime];

  return {
    regime,
    currency,
    balanceSheet: {
      regime,
      titleEn: meta.statementTitles.balanceSheet,
      titleVi: `Bảng cân đối kế toán (${meta.shortLabel})`,
      currency,
      currentAssets: {
        key: 'current_assets',
        labelEn: 'Current Assets',
        labelVi: 'Tài sản ngắn hạn',
        lines: [
          {
            key: 'cash_and_equivalents',
            labelEn: overrides.cashLineLabelEn ?? 'Cash and Cash Equivalents',
            labelVi: 'Tiền và các khoản tương đương tiền',
            amount: ca,
            accountCodes: ['1000', '1010'],
          },
        ],
        total: ca,
      },
      nonCurrentAssets: {
        key: 'non_current_assets',
        labelEn: 'Non-Current Assets',
        labelVi: 'Tài sản dài hạn',
        lines: [
          {
            key: 'property_plant_equipment',
            labelEn: 'Property, Plant and Equipment',
            labelVi: 'Tài sản cố định hữu hình',
            amount: nca,
            accountCodes: ['1500'],
          },
        ],
        total: nca,
      },
      totalAssets,
      currentLiabilities: {
        key: 'current_liabilities',
        labelEn: 'Current Liabilities',
        labelVi: 'Nợ ngắn hạn',
        lines: [
          {
            key: 'accounts_payable',
            labelEn: 'Accounts Payable',
            labelVi: 'Phải trả người bán',
            amount: cl,
            accountCodes: ['2000'],
          },
        ],
        total: cl,
      },
      nonCurrentLiabilities: {
        key: 'non_current_liabilities',
        labelEn: 'Non-Current Liabilities',
        labelVi: 'Nợ dài hạn',
        lines: [
          {
            key: 'long_term_debt',
            labelEn: 'Long-Term Debt',
            labelVi: 'Vay dài hạn',
            amount: ncl,
            accountCodes: ['2500'],
          },
        ],
        total: ncl,
      },
      totalLiabilities: totalLiab,
      equity: {
        key: 'equity',
        labelEn: 'Equity',
        labelVi: 'Vốn chủ sở hữu',
        lines: [
          {
            key: 'retained_earnings',
            labelEn: 'Retained Earnings',
            labelVi: 'Lợi nhuận giữ lại',
            amount: eq,
            accountCodes: ['3200'],
          },
        ],
        total: eq,
      },
      totalEquity: eq,
      totalLiabilitiesAndEquity: totalAssets,
      balanced: true,
      diff: '0',
      unmapped: overrides.unmappedAccountName
        ? [
            {
              accountCode: '9999',
              accountName: overrides.unmappedAccountName,
              partyName: null,
              amount: '12.50',
            },
          ]
        : [],
      totalLabels: {
        totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
        totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
        totalEquity: { en: 'Total Equity', vi: 'Tổng vốn chủ sở hữu' },
        totalLiabilitiesAndEquity: { en: 'Total Liabilities and Equity', vi: 'Tổng nguồn vốn' },
      },
    },
    incomeStatement: {
      regime,
      titleEn: meta.statementTitles.incomeStatement,
      titleVi: `Báo cáo kết quả kinh doanh (${meta.shortLabel})`,
      currency,
      lines: [
        { key: 'revenue', labelEn: 'Revenue', labelVi: 'Doanh thu', amount: rev, accountCodes: ['4000'] },
        { key: 'net_revenue', labelEn: 'Net Revenue', labelVi: 'Doanh thu thuần', amount: netRev, total: true },
        { key: 'cost_of_goods_sold', labelEn: 'Cost of Goods Sold', labelVi: 'Giá vốn hàng bán', amount: cogs, accountCodes: ['5000'] },
        { key: 'gross_profit', labelEn: 'Gross Profit', labelVi: 'Lợi nhuận gộp', amount: gp, total: true },
        { key: 'operating_income', labelEn: 'Operating Income', labelVi: 'Lợi nhuận hoạt động', amount: opInc, total: true },
        { key: 'net_income', labelEn: 'Net Income', labelVi: 'Lợi nhuận sau thuế', amount: netInc, total: true },
      ],
      revenue: rev,
      salesDeductions: '0',
      netRevenue: netRev,
      costOfGoodsSold: cogs,
      grossProfit: gp,
      sellingExpense: '0',
      adminExpense: '9000.00',
      otherOperatingExpense: '0',
      totalOperatingExpenses: '9000.00',
      operatingIncome: opInc,
      financeIncome: '0',
      fxGain: '0',
      financeExpense: '0',
      fxLoss: '0',
      netFinanceAndFx: '0',
      otherIncome: '0',
      otherExpense: '0',
      netOtherIncome: '0',
      profitBeforeTax: opInc,
      incomeTaxExpense: '3000.00',
      netIncome: netInc,
      unmapped: [],
    },
    ...(overrides.includeCashFlow === false
      ? {}
      : {
          cashFlow: {
            regime,
            method: 'direct' as const,
            titleEn: 'Statement of Cash Flows (Direct Method)',
            titleVi: 'Báo cáo lưu chuyển tiền tệ (Trực tiếp)',
            currency,
            operating: {
              key: 'operating',
              labelEn: 'Operating Activities',
              labelVi: 'Hoạt động kinh doanh',
              lines: [
                {
                  key: 'op_receipts_customers',
                  labelEn: 'Cash Received from Customers',
                  labelVi: 'Tiền thu từ khách hàng',
                  amount: '28000.00',
                },
              ],
              total: '11000.00',
            },
            investing: {
              key: 'investing',
              labelEn: 'Investing Activities',
              labelVi: 'Hoạt động đầu tư',
              lines: [],
              total: '-2000.00',
            },
            financing: {
              key: 'financing',
              labelEn: 'Financing Activities',
              labelVi: 'Hoạt động tài chính',
              lines: [],
              total: '0',
            },
            fxEffectOnCash: '0',
            netChangeBeforeFx: '9000.00',
            netChangeInCash: '9000.00',
            openingCash: '16000.50',
            closingCash: '25000.50',
            actualClosingCash: '25000.50',
            balanced: true,
            diff: '0',
            summaryLines: [
              {
                key: 'net_change_in_cash',
                labelEn: 'Net Change in Cash',
                labelVi: 'Lưu chuyển tiền thuần',
                amount: '9000.00',
                total: true,
              },
            ],
          },
        }),
  };
}

function makeEnCsvLabels(periodLabel = '2026-Q2'): InternationalStatementsCsvLabels {
  return {
    headers: {
      statement: 'Statement',
      section: 'Section',
      lineCode: 'Line code',
      lineItem: 'Line item',
      accounts: 'Accounts',
      unit: 'Unit',
      currentPeriod: `Current period (${periodLabel})`,
      priorPeriodLabel: 'Comparative period',
      priorAmount: 'Prior amount',
      varianceAmount: 'Variance amount',
      variancePct: 'Variance (%)',
      secondaryPeriodLabel: 'Prior year period',
      secondaryPriorAmount: 'Prior year amount',
      secondaryVarianceAmount: 'YoY variance amount',
      secondaryVariancePct: 'YoY variance (%)',
      notes: 'Notes',
    },
    sections: {
      totals: 'Totals',
      summary: 'Summary',
      ratiosStatement: 'Financial ratios',
      ratiosSection: 'Key ratios',
      unmapped: 'Unmapped accounts',
    },
    comparisonLabels: {
      startOfYear: 'Start of year (2025-12-31)',
      priorPeriod: 'Prior period (2026-Q1)',
      priorYear: 'Prior year (2025-Q2)',
      cashFlowPriorYear: 'Prior year (2025-Q2)',
    },
    ratioNames: {
      gross_margin: 'Gross margin',
      operating_margin: 'Operating margin',
      net_profit_margin: 'Net profit margin',
      current_ratio: 'Current ratio',
      net_working_capital: 'Net working capital',
      debt_to_equity: 'Debt-to-equity',
    },
    ratioFormulas: {
      gross_margin: 'Gross Profit / Net Revenue x 100',
      operating_margin: 'Operating Income / Net Revenue x 100',
      net_profit_margin: 'Net Income / Net Revenue x 100',
      current_ratio: 'Current Assets / Current Liabilities',
      net_working_capital: 'Current Assets - Current Liabilities',
      debt_to_equity: 'Total Liabilities / Total Equity',
    },
    unavailableLabel: 'N/A',
    unavailableReasonLabels: {
      zero_denominator: 'Unavailable (denominator is zero)',
      negative_denominator: 'Unavailable (denominator is negative)',
      invalid_input: 'Unavailable (missing statement data)',
    },
    balanceStatus: {
      balanced: 'Balanced',
      outOfBalance: (diff) => `Out of balance (diff ${diff})`,
    },
    sectionTotal: (section) => `Total ${section}`,
    metadata: {
      statement: 'Report metadata',
      section: 'Summary',
      entity: 'Entity',
      standard: 'Accounting standard',
      period: 'Reporting period',
      currency: 'Book currency',
      balanceSheetStatus: 'Balance Sheet check',
      cashFlowStatus: 'Cash Flow check',
      warningLabel: 'Data quality warning',
    },
    warnings: {
      mixedCharts: 'Part of this period or a comparison column used a different chart of accounts.',
      compareUnbalanced: (column) => `Balance Sheet for ${column} is out of balance.`,
      compareUnmapped: (column, count) => `Column ${column} has ${count} unmapped account balance(s).`,
    },
  };
}

function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

function findButtons(root: FakeDomNode): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (node.tagName === 'BUTTON') out.push(node);
    for (const child of node.childNodes) {
      if (child instanceof FakeDomNode) walk(child);
    }
  };
  walk(root);
  return out;
}

function collectVisibleText(node: FakeDomNode): string {
  let out = '';
  for (const child of node.childNodes) {
    if (typeof (child as { data?: unknown }).data === 'string') {
      out += (child as { data: string }).data;
    } else if (child instanceof FakeDomNode) {
      if (child.getAttribute('aria-hidden') === 'true') continue;
      out += collectVisibleText(child);
    }
  }
  return out;
}

async function flushAsync() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function renderStatic(element: ReactElement, locale: 'en' | 'vi', currency = 'USD'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{element}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

describe('computeInternationalFinancialRatios exact decimal.js math (#12742)', () => {
  it('computes all 6 ratios accurately across US GAAP (USD), UK GAAP (GBP), and IFRS SME (KWD 3dp / JPY 0dp)', () => {
    // US GAAP in USD (2 minor units)
    const us = computeInternationalFinancialRatios(
      makePayload('us_gaap', 'USD', {
        currentAssets: '25000.50',
        currentLiabilities: '10000.20',
        nonCurrentLiabilities: '5000.00',
        totalEquity: '25000.30',
        netRevenue: '30000.00',
        grossProfit: '18000.00',
        operatingIncome: '9000.00',
        netIncome: '6000.00',
      }),
    );
    expect(us.currency).toBe('USD');
    expect(us.minorUnits).toBe(2);
    expect(us.grossMarginPct.value).toBe('60.00');
    expect(us.operatingMarginPct.value).toBe('30.00');
    expect(us.netProfitMarginPct.value).toBe('20.00');
    expect(us.currentRatio.value).toBe('2.50');
    expect(us.netWorkingCapital.value).toBe('15000.30');
    expect(us.debtToEquity.value).toBe('0.60');
    expect(us.items).toHaveLength(6);

    // UK GAAP in GBP with exact ROUND_HALF_UP repeating decimals (1/3 -> 33.33, 2/3 -> 66.67)
    const uk = computeInternationalFinancialRatios(
      makePayload('uk_gaap', 'GBP', {
        currentAssets: '1000.10',
        currentLiabilities: '300.00',
        nonCurrentLiabilities: '0',
        totalEquity: '700.10',
        netRevenue: '300.00',
        grossProfit: '200.00',
        operatingIncome: '100.00',
        netIncome: '-50.00',
      }),
    );
    expect(uk.grossMarginPct.value).toBe('66.67');
    expect(uk.operatingMarginPct.value).toBe('33.33');
    expect(uk.netProfitMarginPct.value).toBe('-16.67');
    expect(uk.netProfitMarginPct.sign).toBe('negative');
    expect(uk.currentRatio.value).toBe('3.33');
    expect(uk.netWorkingCapital.value).toBe('700.10');
    expect(uk.debtToEquity.value).toBe('0.43');

    // IFRS SME in KWD (3 minor units)
    const ifrsKwd = computeInternationalFinancialRatios(
      makePayload('ifrs_sme', 'KWD', {
        currentAssets: '1250.5',
        currentLiabilities: '250.125',
        nonCurrentLiabilities: '0',
        totalEquity: '1000.375',
        netRevenue: '500.250',
        grossProfit: '300.150',
        operatingIncome: '200.100',
        netIncome: '150.075',
      }),
    );
    expect(ifrsKwd.minorUnits).toBe(3);
    expect(ifrsKwd.netWorkingCapital.value).toBe('1000.375');
    expect(ifrsKwd.grossMarginPct.value).toBe('60.00');
    expect(ifrsKwd.operatingMarginPct.value).toBe('40.00');
    expect(ifrsKwd.netProfitMarginPct.value).toBe('30.00');
    expect(ifrsKwd.currentRatio.value).toBe('5.00');
    expect(ifrsKwd.debtToEquity.value).toBe('0.25');

    // IFRS SME in JPY (0 minor units) and negative working capital
    const ifrsJpy = computeInternationalFinancialRatios(
      makePayload('ifrs_sme', 'JPY', {
        currentAssets: '300000',
        currentLiabilities: '500000',
        nonCurrentLiabilities: '0',
        totalEquity: '1000000',
        netRevenue: '2000000',
        grossProfit: '800000',
        operatingIncome: '400000',
        netIncome: '200000',
      }),
    );
    expect(ifrsJpy.minorUnits).toBe(0);
    expect(ifrsJpy.netWorkingCapital.value).toBe('-200000');
    expect(ifrsJpy.netWorkingCapital.sign).toBe('negative');
    expect(ifrsJpy.currentRatio.value).toBe('0.60');
    expect(ifrsJpy.debtToEquity.value).toBe('0.50');

    // Prototype-safe currency minor unit lookup
    expect(currencyMinorUnits('constructor')).toBe(2);
    expect(currencyMinorUnits('KWD')).toBe(3);
    expect(currencyMinorUnits('JPY')).toBe(0);
    expect(currencyMinorUnits('CLF')).toBe(4);
  });

  it('gracefully returns null ("--") on zero, negative, or missing/malformed denominators without NaN or Infinity', () => {
    const zeroDenoms = computeInternationalFinancialRatios(
      makePayload('us_gaap', 'USD', {
        currentAssets: '5000.00',
        currentLiabilities: '0',
        nonCurrentLiabilities: '0',
        totalEquity: '0',
        netRevenue: '0',
        grossProfit: '0',
        operatingIncome: '0',
        netIncome: '0',
      }),
    );
    expect(zeroDenoms.grossMarginPct).toMatchObject({ value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' });
    expect(zeroDenoms.operatingMarginPct).toMatchObject({ value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' });
    expect(zeroDenoms.netProfitMarginPct).toMatchObject({ value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' });
    expect(zeroDenoms.currentRatio).toMatchObject({ value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' });
    expect(zeroDenoms.debtToEquity).toMatchObject({ value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' });
    // Net Working Capital has no denominator so it still computes accurately!
    expect(zeroDenoms.netWorkingCapital).toMatchObject({ value: '5000.00', unavailableReason: null, sign: 'positive' });

    const negativeDenoms = computeInternationalFinancialRatios(
      makePayload('uk_gaap', 'GBP', {
        currentAssets: '2000.00',
        currentLiabilities: '-100.00',
        nonCurrentLiabilities: '500.00',
        totalEquity: '-1500.00',
        netRevenue: '-250.00',
        grossProfit: '-100.00',
        operatingIncome: '-200.00',
        netIncome: '-300.00',
      }),
    );
    expect(negativeDenoms.grossMarginPct).toMatchObject({ value: null, unavailableReason: 'negative_denominator' });
    expect(negativeDenoms.operatingMarginPct).toMatchObject({ value: null, unavailableReason: 'negative_denominator' });
    expect(negativeDenoms.netProfitMarginPct).toMatchObject({ value: null, unavailableReason: 'negative_denominator' });
    expect(negativeDenoms.currentRatio).toMatchObject({ value: null, unavailableReason: 'negative_denominator' });
    expect(negativeDenoms.debtToEquity).toMatchObject({ value: null, unavailableReason: 'negative_denominator' });

    // Malformed / injected string inputs never throw or produce NaN/Infinity
    const malformed = makePayload('ifrs_sme', 'USD', {
      netRevenue: 'NaN',
      currentLiabilities: 'Infinity',
      totalEquity: '\u200B1000',
    });
    const malformedSummary = computeInternationalFinancialRatios(malformed);
    expect(malformedSummary.grossMarginPct.value).toBeNull();
    expect(malformedSummary.currentRatio.value).toBeNull();
    expect(malformedSummary.debtToEquity.value).toBeNull();
    expect(malformedSummary.netWorkingCapital.value).toBeNull();

    expect(formatIntlRatioPercent(null, 'en')).toBe('--');
    expect(formatIntlRatioMultiple(null, 'vi')).toBe('--');
    expect(formatIntlRatioPercent('42.50', 'en')).toBe('42.50%');
    expect(formatIntlRatioMultiple('2.45', 'en')).toBe('2.45x');
    expect(formatIntlRatioPercent('42.50', 'vi')).toBe('42,50%');
    expect(formatIntlRatioMultiple('2.45', 'vi')).toBe('2,45x');
  });
});

describe('Comparative formula-safe CSV export (#12742)', () => {
  it('neutralizes raw, whitespace-prefixed, and invisible-Unicode-prefixed formula injection triggers', () => {
    const attacks = [
      '=SUM(A1:A10)',
      '+cmd|\' /C calc\'!A0',
      '-2+3+cmd|\' /C calc\'!A0',
      '@SUM(1+1)',
      '\t=1+1',
      '\r=1+1',
      '   =1+1',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u2060-1+1',
      '\u202E@SUM(A1:A2)',
      '\u00AD=HYPERLINK("https://evil.example")',
      '\u3164=1+1',
      '\u034F\u200E\t=1+1',
      '\u{E0001}=1+1',
    ];
    for (const payload of attacks) {
      const neutralized = neutralizeIntlStatementsCsvCell(payload);
      expect(neutralized.startsWith("'"), `Expected apostrophe prefix for ${JSON.stringify(payload)}`).toBe(true);
      const escaped = escapeIntlStatementsCsvCell(payload);
      expect(escaped.startsWith('"\''), `Expected quoted apostrophe cell for ${JSON.stringify(payload)}`).toBe(true);
    }

    // Canonical signed decimals remain numeric (unquoted) while poisoned decimal strings are neutralized
    expect(formatIntlStatementsCsvDecimalCell('-1500.25', 'USD')).toBe('-1500.25');
    expect(formatIntlStatementsCsvDecimalCell('1250.5', 'KWD')).toBe('1250.500');
    expect(formatIntlStatementsCsvDecimalCell('500000', 'JPY')).toBe('500000');
    expect(formatIntlStatementsCsvDecimalCell('-0.00', 'USD')).toBe('0.00');
    expect(formatIntlStatementsCsvDecimalCell('\u200B=1+1', 'USD')).toBe('"\'\u200B=1+1"');
    expect(formatIntlStatementsCsvDecimalCell('=1+1', 'USD')).toBe('"\'=1+1"');
  });

  it('builds a rectangular UTF-8 BOM CRLF comparative CSV covering BS, IS, CF, variances, and all 6 ratios', () => {
    const payload = makePayload('us_gaap', 'USD', {
      cashLineLabelEn: '\u200B=HYPERLINK("https://evil.example","Cash")',
      unmappedAccountName: '+cmd|calc',
    });
    const variance: StatementsVariance = {
      b01StartOfYear: {
        cash_and_equivalents: { prior: '20000.00', deltaVnd: '5000.50', deltaPct: '25.00', direction: 'up', material: true },
      },
      b02Previous: {
        net_revenue: { prior: '25000.00', deltaVnd: '5000.00', deltaPct: '20.00', direction: 'up', material: true },
      },
      b02LastYear: {
        net_revenue: { prior: '0', deltaVnd: '30000.00', deltaPct: null, direction: 'up', material: true },
      },
      b03LastYear: {
        op_receipts_customers: { prior: '22000.00', deltaVnd: '6000.00', deltaPct: '27.27', direction: 'up', material: true },
      },
      topMovers: { b01: [], b02: [], b02Basis: 'previous', b03: [], combined: [] },
    };

    const csv = buildInternationalStatementsCsv({
      international: payload,
      period: { period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' },
      orgName: '=Acme, "Global" LLC',
      comparison: {
        startOfYear: {
          asOf: '2025-12-31',
          amounts: { cash_and_equivalents: '20000.00', total_assets: '35000.00' },
          balanced: true,
          unmapped: 0,
        },
        previous: {
          period: '2026-Q1',
          from: '2026-01-01',
          to: '2026-03-31',
          amounts: { net_revenue: '25000.00', net_income: '4500.00' },
          unmapped: 0,
        },
        lastYear: {
          period: '2025-Q2',
          from: '2025-04-01',
          to: '2025-06-30',
          amounts: { net_revenue: '0', net_income: '3000.00' },
          unmapped: 0,
        },
      },
      cashFlowLastYear: {
        period: '2025-Q2',
        from: '2025-04-01',
        to: '2025-06-30',
        amounts: { op_receipts_customers: '22000.00', net_change_in_cash: '7000.00' },
      },
      variance,
      compareMode: 'both',
      locale: 'en',
      labels: makeEnCsvLabels('2026-Q2'),
    });

    expect(csv.startsWith(INTL_STATEMENTS_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);

    const lines = csv.slice(1).trimEnd().split('\r\n');
    const parsedRows = lines.map(parseCsvRow);
    const header = parsedRows[0]!;
    // 7 base + 4 primary comparison + 4 secondary comparison + 1 notes = 16 columns
    expect(header).toHaveLength(16);
    for (const row of parsedRows) {
      expect(row).toHaveLength(header.length);
    }

    // Metadata entity formula neutralized and RFC 4180 quotes preserved
    const entityRow = parsedRows.find((r) => r[2] === 'entity');
    expect(entityRow?.[6]).toBe('\'=Acme, "Global" LLC');

    // BS cash row has invisible-leading formula neutralized and start-of-year variance
    const bsCashRow = parsedRows.find((r) => r[2] === 'cash_and_equivalents');
    expect(bsCashRow?.[3]).toBe('\'\u200B=HYPERLINK("https://evil.example","Cash")');
    expect(bsCashRow?.[6]).toBe('25000.50');
    expect(bsCashRow?.[8]).toBe('20000.00');
    expect(bsCashRow?.[9]).toBe('5000.50');
    expect(bsCashRow?.[10]).toBe('25.00');

    // Unmapped account formula neutralized
    const unmappedRow = parsedRows.find((r) => r[2] === '9999');
    expect(unmappedRow?.[3]).toBe("'+cmd|calc");

    // IS net_revenue has both previous and lastYear comparative columns (prior=0 -> N/A pct)
    const isNetRevRow = parsedRows.find((r) => r[2] === 'net_revenue');
    expect(isNetRevRow?.[6]).toBe('30000.00');
    expect(isNetRevRow?.[8]).toBe('25000.00');
    expect(isNetRevRow?.[9]).toBe('5000.00');
    expect(isNetRevRow?.[10]).toBe('20.00');
    expect(isNetRevRow?.[12]).toBe('0.00');
    expect(isNetRevRow?.[13]).toBe('30000.00');
    expect(isNetRevRow?.[14]).toBe('N/A');

    // CF row aligns cashFlowLastYear into secondary (YoY) columns when IS has both PoP + YoY comparisons
    const cfReceiptsRow = parsedRows.find((r) => r[2] === 'op_receipts_customers');
    expect(cfReceiptsRow?.[6]).toBe('28000.00');
    expect(cfReceiptsRow?.[8]).toBe('');
    expect(cfReceiptsRow?.[12]).toBe('22000.00');
    expect(cfReceiptsRow?.[13]).toBe('6000.00');
    expect(cfReceiptsRow?.[14]).toBe('27.27');

    // All 6 ratios present in Financial ratios summary section
    const ratioCodes = parsedRows
      .filter((r) => r[0] === 'Financial ratios')
      .map((r) => [r[2], r[5], r[6]]);
    expect(ratioCodes).toEqual([
      ['gross_margin', '%', '60.00'],
      ['operating_margin', '%', '30.00'],
      ['net_profit_margin', '%', '20.00'],
      ['current_ratio', 'x', '2.50'],
      ['net_working_capital', 'USD', '15000.30'],
      ['debt_to_equity', 'x', '0.60'],
    ]);

    // Metadata warning rows emit for mixedCharts, unbalanced comparison, and unmapped comparison
    const warnedCsv = buildInternationalStatementsCsv({
      international: payload,
      period: { period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' },
      mixedCharts: true,
      comparison: {
        startOfYear: { asOf: '2025-12-31', amounts: { total_assets: '30000.00' }, balanced: false, unmapped: 2 },
        previous: { period: '2026-Q1', amounts: { net_revenue: '25000.00' }, unmapped: 1 },
        lastYear: null,
      },
      locale: 'en',
      labels: makeEnCsvLabels('2026-Q2'),
    });
    const warnedRows = warnedCsv.slice(1).trimEnd().split('\r\n').map(parseCsvRow);
    expect(warnedRows.some((r) => r[2] === 'warning_mixed_charts')).toBe(true);
    expect(warnedRows.some((r) => r[2] === 'warning_compare_unbalanced')).toBe(true);
    expect(warnedRows.filter((r) => r[2] === 'warning_compare_unmapped')).toHaveLength(2);

    // Filename sanitization neutralizes traversal, bidi/invisible chars, and diacritics
    expect(
      internationalStatementsCsvFilename({
        regime: 'ifrs_sme',
        period: '2026-Q2',
        orgSlug: '../Công Ty \u202E Test',
      }),
    ).toBe('cong-ty-test-financial-statements-ifrs-sme-2026-q2.csv');
  });

  it('omits comparative columns cleanly when no comparison or cashFlow payload is present', () => {
    const payload = makePayload('ifrs_sme', 'KWD', {
      includeCashFlow: false,
      currentAssets: '1250.5',
      currentLiabilities: '0',
      nonCurrentLiabilities: '0',
      totalEquity: '1250.5',
      netRevenue: '0',
      grossProfit: '0',
      operatingIncome: '0',
      netIncome: '0',
    });
    const csv = buildInternationalStatementsCsv({
      international: payload,
      period: { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' },
      locale: 'en',
      labels: makeEnCsvLabels('2026-Q1'),
    });
    const lines = csv.slice(1).trimEnd().split('\r\n');
    const parsedRows = lines.map(parseCsvRow);
    // 7 base + 1 notes = 8 columns (no comparative columns)
    expect(parsedRows[0]).toHaveLength(8);
    for (const row of parsedRows) {
      expect(row).toHaveLength(8);
    }
    const grossMarginRow = parsedRows.find((r) => r[2] === 'gross_margin');
    expect(grossMarginRow?.[6]).toBe('N/A');
    expect(grossMarginRow?.[7]).toContain('denominator is zero');
    const nwcRow = parsedRows.find((r) => r[2] === 'net_working_capital');
    expect(nwcRow?.[6]).toBe('1250.500');
  });
});

describe('InternationalStatementsPanel Ratio Strip, CSV Download, Tenant Fail-Closed, and WCAG 2.5.3 (#12742)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('renders all 6 ratios with tabular-nums, "--" fallback, InfoPopovers, 44px targets, and zero Hoi Ly / DOS / An Nhan / B01-B03 leakage in EN and VI', () => {
    const payload = makePayload('us_gaap', 'USD', {
      currentAssets: '25000.50',
      currentLiabilities: '0',
      nonCurrentLiabilities: '0',
      totalEquity: '25000.50',
      netRevenue: '30000.00',
      grossProfit: '18000.00',
      operatingIncome: '9000.00',
      netIncome: '6000.00',
    });

    for (const locale of ['en', 'vi'] as const) {
      const html = renderStatic(
        <InternationalStatementsPanel
          international={payload}
          period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
          slug="acme-us"
          orgName="Acme US Inc."
          legalEntityId={ENTITY_A}
          orgMatchesSlug
        />,
        locale,
        'USD',
      );
      expect(html).toContain('data-testid="intl-statements-ratio-strip"');
      expect(html).toContain('data-testid="intl-ratio-card-gross_margin"');
      expect(html).toContain('data-testid="intl-ratio-card-operating_margin"');
      expect(html).toContain('data-testid="intl-ratio-card-net_profit_margin"');
      expect(html).toContain('data-testid="intl-ratio-card-current_ratio"');
      expect(html).toContain('data-testid="intl-ratio-card-net_working_capital"');
      expect(html).toContain('data-testid="intl-ratio-card-debt_to_equity"');
      expect(html).toContain('data-testid="intl-export-csv"');
      expect(html).toContain('data-slot="info-popover-trigger"');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('min-h-11');
      // Current ratio has 0 denominator -> displays "--"
      expect(html).toContain('data-testid="intl-ratio-value-current_ratio">--</p>');
      // Exact formatted ratios
      expect(html).toContain(locale === 'en' ? '60.00%' : '60,00%');
      expect(html).toContain(locale === 'en' ? '30.00%' : '30,00%');
      expect(html).toContain(locale === 'en' ? '20.00%' : '20,00%');
      expect(html).toContain(locale === 'en' ? '0.00x' : '0,00x');
      // Guardrails: zero Hoi Ly / Ask Ly / DOS / An Nhan / VN B01-B03 / TT133 / HTKK
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(html).not.toContain('An Nhân');
      expect(html).not.toContain('An Nhan');
      expect(html).not.toMatch(/\bDOS\b/);
      expect(html).not.toMatch(/\bB0[123]\b/);
      expect(html).not.toContain('TT133');
      expect(html).not.toContain('HTKK');
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
    }
  });

  it('satisfies WCAG 2.5.3 verbatim prefix on Export CSV and all labeled buttons in EN and VI, and downloads UTF-8 BOM CSV on click', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const capturedBlobs: Blob[] = [];
    const downloadAnchors: Array<FakeDomNode & { download?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadAnchors.push(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origSetTimeout = globalThis.setTimeout;
    const scheduledRevokes: Array<() => void> = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === INTL_STATEMENTS_CSV_REVOKE_DELAY_MS) {
        scheduledRevokes.push(() => fn(...args));
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);
    const createObjectURLSpy = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return `blob:intl-statements-test-${capturedBlobs.length}`;
    });
    const revokeSpy = vi.fn();
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeSpy;

    const payload = makePayload('uk_gaap', 'GBP');

    try {
      for (const locale of ['en', 'vi'] as const) {
        setActiveLocale(locale);
        await act(async () => {
          root.render(
            <QueryClientProvider client={qc}>
              <OrgCurrencyProvider currency="GBP">
                <I18nProvider>
                  <InternationalStatementsPanel
                    international={payload}
                    period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                    slug="thames-uk"
                    orgName="Thames Trading Ltd"
                    legalEntityId={ENTITY_A}
                    orgMatchesSlug
                    comparison={{
                      startOfYear: {
                        asOf: '2025-12-31',
                        amounts: { total_assets: '30000.00' },
                        balanced: true,
                        unmapped: 0,
                      },
                      previous: null,
                      lastYear: null,
                    }}
                  />
                </I18nProvider>
              </OrgCurrencyProvider>
            </QueryClientProvider>,
          );
        });
        await flushAsync();

        const csvBtn = container.querySelector('[data-testid="intl-export-csv"]');
        expect(csvBtn, locale).not.toBeNull();
        expect(csvBtn?.getAttribute('class') ?? '').toContain('min-h-11');

        // WCAG 2.5.3 Label in Name check for EVERY button with aria-label in the mounted panel
        const buttons = findButtons(container);
        const labeledButtons = buttons.filter((b) => Boolean(b.getAttribute('aria-label')));
        expect(labeledButtons.length).toBeGreaterThanOrEqual(7); // 6 InfoPopovers + Export CSV
        for (const btn of labeledButtons) {
          const visibleText = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
          const ariaLabel = (btn.getAttribute('aria-label') ?? '').trim();
          expect(
            ariaLabel.startsWith(visibleText),
            `[${locale}] aria-label "${ariaLabel}" must start with visible text "${visibleText}"`,
          ).toBe(true);
        }

        // Click first InfoPopover trigger and verify formula notes render in DOM
        const firstInfoTrigger = container.querySelector('[data-slot="info-popover-trigger"]');
        expect(firstInfoTrigger, locale).not.toBeNull();
        expect(firstInfoTrigger?.getAttribute('class') ?? '').toContain('min-h-11');
        await act(async () => {
          firstInfoTrigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        await flushAsync();
        const expectedFormula =
          locale === 'en'
            ? en.globalBooks.statements.ratios.items.gross_margin.formula
            : viMessages.globalBooks.statements.ratios.items.gross_margin.formula;
        expect(body.textContent ?? '').toContain(expectedFormula);
        // Close InfoPopover cleanly before next locale iteration so toggle stays deterministic
        await act(async () => {
          firstInfoTrigger?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        await flushAsync();

        // Click Export CSV and confirm UTF-8 BOM Blob download
        await act(async () => {
          csvBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        await flushAsync();
      }

      expect(createObjectURLSpy).toHaveBeenCalledTimes(2);
      expect(downloadAnchors).toHaveLength(2);
      expect(downloadAnchors[0]?.download).toBe('thames-uk-financial-statements-uk-gaap-2026-q2.csv');
      expect(capturedBlobs).toHaveLength(2);

      // Verify raw UTF-8 BOM bytes [0xEF, 0xBB, 0xBF] (Blob.prototype.text() strips BOM per WHATWG spec)
      const enBuf = await capturedBlobs[0]!.arrayBuffer();
      const viBuf = await capturedBlobs[1]!.arrayBuffer();
      expect(Array.from(new Uint8Array(enBuf).slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      expect(Array.from(new Uint8Array(viBuf).slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

      const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
      const enCsvText = decoder.decode(enBuf);
      const viCsvText = decoder.decode(viBuf);
      expect(enCsvText.startsWith(INTL_STATEMENTS_CSV_UTF8_BOM)).toBe(true);
      expect(viCsvText.startsWith(INTL_STATEMENTS_CSV_UTF8_BOM)).toBe(true);
      expect(enCsvText).toContain('gross_margin');
      expect(enCsvText).toContain('net_working_capital');
      expect(viCsvText).toContain('Chỉ số tài chính');

      // Execute deferred revoke timers cleanly (zero lingering timers)
      for (const fn of scheduledRevokes) fn();
      expect(revokeSpy).toHaveBeenCalledWith('blob:intl-statements-test-1');
      expect(revokeSpy).toHaveBeenCalledWith('blob:intl-statements-test-2');
    } finally {
      setTimeoutSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('fails closed on tenant mismatch (orgMatchesSlug=false) and resets local state on [slug, legalEntityId] change', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const payload = makePayload('us_gaap', 'USD');
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLSpy = vi.fn(() => 'blob:test');

    try {
      // Simulate createObjectURL throwing so csvExportError state is surfaced safely (never uncaught)
      URL.createObjectURL = vi.fn(() => {
        throw new Error('object url blocked');
      });
      expect(downloadInternationalStatementsCsv('test.csv', 'a,b')).toBe(false);

      // Verify immediate revoke when anchor.click() throws
      const immediateRevoke = vi.fn();
      URL.createObjectURL = vi.fn(() => 'blob:fail-click');
      URL.revokeObjectURL = immediateRevoke;
      expect(downloadInternationalStatementsCsv('test.csv', 'a,b')).toBe(false);
      expect(immediateRevoke).toHaveBeenCalledWith('blob:fail-click');

      // Keep createObjectURL throwing for the mounted click test below
      URL.createObjectURL = vi.fn(() => {
        throw new Error('object url blocked');
      });

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <InternationalStatementsPanel
                  international={payload}
                  period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                  slug="org-a"
                  orgName="Org A"
                  legalEntityId={ENTITY_A}
                  orgMatchesSlug
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      expect(container.querySelector('[data-testid="intl-statements-ratio-strip"]')).not.toBeNull();
      const csvBtn = container.querySelector('[data-testid="intl-export-csv"]');
      await act(async () => {
        csvBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flushAsync();
      expect(container.querySelector('[data-testid="intl-csv-export-error"]')).not.toBeNull();

      // Restore spy for remaining checks
      URL.createObjectURL = createObjectURLSpy;

      // Switching legalEntityId clears stale csvExportError immediately
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <InternationalStatementsPanel
                  international={payload}
                  period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                  slug="org-a"
                  orgName="Org A"
                  legalEntityId={ENTITY_B}
                  orgMatchesSlug
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
      expect(container.querySelector('[data-testid="intl-csv-export-error"]')).toBeNull();

      // Switching slug with orgMatchesSlug=false fails closed: hides ratio strip and disables CSV export
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <InternationalStatementsPanel
                  international={payload}
                  period={{ period: '2026-Q2', kind: 'quarter', from: '2026-04-01', to: '2026-06-30' }}
                  slug="org-b"
                  orgName="Org A"
                  legalEntityId={ENTITY_B}
                  orgMatchesSlug={false}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      expect(container.querySelector('[data-testid="intl-statements-ratio-strip"]')).toBeNull();
      const disabledCsvBtn = container.querySelector('[data-testid="intl-export-csv"]');
      expect(disabledCsvBtn?.getAttribute('disabled')).not.toBeNull();
      await act(async () => {
        disabledCsvBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await flushAsync();
      expect(createObjectURLSpy).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('maintains EN/VI key parity, WCAG 2.5.3 message contract, SPDX headers, and zero em dashes', () => {
    const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v !== null && typeof v === 'object'
          ? flattenKeys(v as Record<string, unknown>, `${prefix}${k}.`)
          : [`${prefix}${k}`],
      );

    expect(flattenKeys(en.globalBooks.statements.ratios).sort()).toEqual(
      flattenKeys(viMessages.globalBooks.statements.ratios).sort(),
    );
    expect(flattenKeys(en.globalBooks.statements.csv).sort()).toEqual(
      flattenKeys(viMessages.globalBooks.statements.csv).sort(),
    );

    // WCAG 2.5.3 verbatim visible-text prefix contract in both EN and VI
    expect(
      en.globalBooks.statements.csv.exportButtonAria.startsWith(
        en.globalBooks.statements.csv.exportButton,
      ),
    ).toBe(true);
    expect(
      viMessages.globalBooks.statements.csv.exportButtonAria.startsWith(
        viMessages.globalBooks.statements.csv.exportButton,
      ),
    ).toBe(true);

    const files = [
      '../src/lib/intl-statements-ratios-csv.ts',
      '../src/components/finance/international-statements-panel.tsx',
      './intl-statements-ratios-csv.test.tsx',
    ];
    for (const rel of files) {
      const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(source.includes('\u2014'), `${rel} must not contain em dashes`).toBe(false);
    }
  });
});
