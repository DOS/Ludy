// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 22-3 (#12787):
// - Global-safe local calendar quarter defaults vs Vietnam calendar zero-regression
// - Exact decimal.js Quarterly CFO Ratio Strip (Net Profit Margin % + QoQ/YoY pp deltas,
//   Cost-to-Revenue %, Cash-to-AP Liquidity ratio, Net Working Balance) with "--" fallback on <= 0 denominators
// - Formula-safe UTF-8 BOM RFC 4180 CRLF Quarterly Comparative CSV export neutralizing leading
//   =, +, -, @, tab, CR, LF, whitespace, and invisible Unicode controls
// - Fail-closed orgMatchesSlug tenant gating, [slug, legalEntityId] state reset, verified bookCurrency,
//   WCAG 2.5.3 Label in Name verbatim prefix in EN & VI, >= 44px touch targets, AI-off operation,
//   and zero coworker chat controls.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceQuarterSummary, QuarterSummaryFigure } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  defaultQuarter,
  localCalendarToday,
  pickerQuarters,
  quarterTodayForOrg,
} from '../src/lib/quarter-summary.ts';
import {
  QUARTER_RATIO_UNAVAILABLE,
  QUARTER_SUMMARY_CSV_REVOKE_DELAY_MS,
  QUARTER_SUMMARY_CSV_UTF8_BOM,
  buildQuarterSummaryComparativeCsv,
  computeQuarterCfoRatios,
  downloadQuarterSummaryCsv,
  escapeQuarterSummaryCsvCell,
  formatQuarterSummaryCsvDecimalCell,
  neutralizeQuarterSummaryCsvCell,
  quarterSummaryCsvFilename,
  type QuarterSummaryCsvLabels,
} from '../src/lib/quarter-summary-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co' as string | undefined,
  org: null as Record<string, unknown> | null,
  summaries: new Map<string, FinanceQuarterSummary>(),
  getCalls: [] as Array<{ quarter: string; legalEntityId?: string }>,
  explainResult: { ai: 'off' as const, notes: [] as Array<{ row: QuarterSummaryFigure['key']; text: string }> },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => (testState.slug === undefined ? undefined : { slug: testState.slug }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                if (joined === 'org.get') return testState.org;
                if (joined === 'financeQuarterSummary.get') {
                  const input = (opts?.input ?? {}) as { quarter: string; legalEntityId?: string };
                  testState.getCalls.push(input);
                  return (
                    testState.summaries.get(input.quarter) ??
                    testState.summaries.values().next().value ??
                    null
                  );
                }
                if (joined === 'financeQuarterSummary.explain') {
                  return testState.explainResult;
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    apiFetch: async () => new Response(''),
    getCurrentOrg: () => testState.slug ?? null,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { QuarterSummaryCard, QuarterSummaryTable } = await import('../src/routes/quarter-summary-card.tsx');

const fig = (
  key: QuarterSummaryFigure['key'],
  amount: string,
  previous: string | null,
  lastYear: string | null,
  vsPrevious: QuarterSummaryFigure['vsPrevious'],
  vsLastYear: QuarterSummaryFigure['vsLastYear'],
): QuarterSummaryFigure => ({
  key,
  amount,
  previous,
  lastYear,
  vsPrevious,
  vsLastYear,
});

const GLOBAL_USD_SUMMARY: FinanceQuarterSummary = {
  quarter: '2026-Q3',
  from: '2026-07-01',
  to: '2026-09-30',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  kind: 'company',
  regime: 'us_gaap',
  booksStart: '2025-01-01',
  partialBasis: false,
  previousQuarter: '2026-Q2',
  lastYearQuarter: '2025-Q3',
  steadyPercent: '5',
  empty: false,
  includesUnmapped: false,
  figures: [
    fig('revenue', '250000.00', '200000.00', '180000.00', 'rose', 'rose'),
    fig('other_income', '1250.50', '500.00', '0.00', 'rose', 'first_time'),
    fig('costs', '150000.00', '130000.00', '126000.00', 'rose', 'rose'),
    fig('profit', '100000.00', '70000.00', '54000.00', 'rose', 'rose'),
    fig('cash', '90000.10', '75000.00', '60000.00', 'rose', 'rose'),
    fig('receivables', '40000.20', '35000.00', '30000.00', 'rose', 'rose'),
    fig('payables', '50000.00', '50000.00', '40000.00', 'steady', 'rose'),
  ],
  overdue: { oldestDueOn: '2026-08-15', amount: '12000.00', count: 2, truncated: false },
  vat: null,
  householdTax: null,
  stockProvisional: null,
  lock: { state: 'locked', lockedThrough: '2026-09-30' },
};

const VN_VND_SUMMARY: FinanceQuarterSummary = {
  quarter: '2026-Q3',
  from: '2026-07-01',
  to: '2026-09-30',
  legalEntityId: '0190a000-0000-7000-8000-000000000002',
  kind: 'company',
  regime: 'tt99',
  booksStart: '2025-08-10',
  partialBasis: true,
  previousQuarter: '2026-Q2',
  lastYearQuarter: '2025-Q3',
  steadyPercent: '5',
  empty: false,
  includesUnmapped: true,
  figures: [
    fig('revenue', '100000000', '50000000', '100000000', 'rose', 'steady'),
    fig('other_income', '0', '0', '0', 'none', 'none'),
    fig('costs', '40000000', '20000000', '0', 'rose', 'first_time'),
    fig('profit', '60000000', '30000000', '100000000', 'rose', 'fell'),
    fig('cash', '40000000', '12345678', '0', 'rose', 'first_time'),
    fig('receivables', '210000000', '150000000', '100000000', 'rose', 'rose'),
    fig('payables', '60000000', '20000000', null, 'rose', 'none'),
    fig('stock', '15000000', '12000000', null, 'rose', 'none'),
  ],
  overdue: { oldestDueOn: '2026-08-09', amount: '100000000', count: 2, truncated: true },
  vat: { output: '10000000', input: '4000000', difference: '6000000', filed: false },
  householdTax: null,
  stockProvisional: true,
  lock: { state: 'partly', lockedThrough: '2026-07-31' },
};

const ZERO_DENOM_SUMMARY: FinanceQuarterSummary = {
  ...GLOBAL_USD_SUMMARY,
  figures: [
    fig('revenue', '0', '0', '-100.00', 'none', 'rose'),
    fig('other_income', '0', '0', '0', 'none', 'none'),
    fig('costs', '5000.00', '2000.00', '1000.00', 'rose', 'rose'),
    fig('profit', '-5000.00', '-2000.00', '-1100.00', 'fell', 'fell'),
    fig('cash', '10000.00', '15000.00', '20000.00', 'fell', 'fell'),
    fig('receivables', '0', '0', '0', 'none', 'none'),
    fig('payables', '0', '-500.00', '0', 'rose', 'none'),
  ],
};

function makeEnCsvLabels(data: FinanceQuarterSummary): QuarterSummaryCsvLabels {
  const q = en.financeOverview.quarter;
  return {
    headers: {
      section: q.csv.headers.section,
      metric: q.csv.headers.metric,
      unit: q.csv.headers.unit,
      currentQuarter: `Current quarter (${data.quarter})`,
      previousQuarter: data.previousQuarter ? `Prior quarter (${data.previousQuarter})` : q.csv.headers.previousQuarterGeneric,
      qoqDelta: q.csv.headers.qoqDelta,
      qoqDeltaPct: q.csv.headers.qoqDeltaPct,
      qoqTrend: q.csv.headers.qoqTrend,
      lastYearQuarter: data.lastYearQuarter ? `Same quarter last year (${data.lastYearQuarter})` : q.csv.headers.lastYearQuarterGeneric,
      yoyDelta: q.csv.headers.yoyDelta,
      yoyDeltaPct: q.csv.headers.yoyDeltaPct,
      yoyTrend: q.csv.headers.yoyTrend,
      notes: q.csv.headers.notes,
    },
    sections: q.csv.sections,
    metadata: q.csv.metadata,
    status: q.csv.status,
    units: q.csv.units,
    quarterLabel: data.quarter,
    booksDescription: `Company under ${data.regime}`,
    partialBasisNote: 'Partial comparison basis',
    unmappedAccountsNote: 'Includes unmapped accounts',
    lockStatusText: data.lock.state === 'locked' ? q.lock.locked : q.lock.open,
    overdueStatusText: data.overdue.count > 0 ? `${data.overdue.count} overdue` : q.overdue.none,
    vatStatusText: data.vat ? (data.vat.filed ? q.vat.filed : q.vat.notFiled) : null,
    vatNotesText: data.vat ? `Output ${data.vat.output}` : null,
    householdTaxStatusText: data.householdTax ? `State: ${data.householdTax.state}` : null,
    householdTaxNotesText: data.householdTax?.commentary ? q.tax.commentary : null,
    rowName: (key) => q.rows[key],
    trendLabel: (trend) => q.trend[trend],
    cashStartNote: (amount) => `Cash at the start: ${amount}`,
    stockProvisionalNote: q.stockProvisional,
    stockNoLastYearNote: q.stockNoLastYear,
    stockBasisNote: q.stockBasis,
    ratioNames: {
      netProfitMargin: q.ratios.netProfitMargin.label,
      costToRevenue: q.ratios.costToRevenue.label,
      cashToAp: q.ratios.cashToAp.label,
      netWorkingBalance: q.ratios.netWorkingBalance.label,
    },
    ratioFormulas: {
      netProfitMargin: q.ratios.netProfitMargin.formulaInfo,
      costToRevenue: q.ratios.costToRevenue.formulaInfo,
      cashToAp: q.ratios.cashToAp.formulaInfo,
      netWorkingBalance: q.ratios.netWorkingBalance.formulaInfo,
    },
    unavailableLabel: q.csv.unavailable,
    unavailableReasonLabels: q.ratios.unavailableReasons,
  };
}

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setSelectValue(node: FakeDomNode, value: string): void {
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function selectedOptionValue(node: FakeDomNode | null): string {
  if (!node) return '';
  const selected = node.options.find((opt) => opt.selected);
  return selected ? selected.value : node.value;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe('quarter-summary Global date helper & exact decimal.js CFO ratios (#12787)', () => {
  it('resolves Global quarter date as min(local, vietnamToday) to stay safe west and east of UTC+7, and keeps VN on vietnamToday', () => {
    const sample = new Date(2026, 6, 15, 12, 0, 0);
    expect(localCalendarToday(sample)).toBe('2026-07-15');
    expect(quarterTodayForOrg(true, sample)).toBe('2026-07-15');
    // 2026-03-31T18:30:00Z is 2026-04-01 in Vietnam (UTC+7).
    const boundary = new Date('2026-03-31T18:30:00Z');
    expect(quarterTodayForOrg(false, boundary)).toBe('2026-04-01');
    // Even if a Global browser's local clock is ahead of Vietnam (e.g. Tokyo/Sydney on 2026-04-01 while VN is 2026-03-31),
    // quarterTodayForOrg caps at vietnamToday so the server never rejects the default quarter with QUARTER_NOT_ENDED.
    const vnStillPrevDay = new Date('2026-03-31T16:30:00Z'); // 23:30 UTC+7 (VN: 2026-03-31), 01:30 UTC+9 (Tokyo: 2026-04-01)
    expect(quarterTodayForOrg(true, vnStillPrevDay) <= '2026-03-31').toBe(true);
    // Invalid date falls back gracefully instead of NaN-NaN-NaN.
    expect(localCalendarToday(new Date('invalid'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('computes exact decimal.js Net Profit Margin (+ QoQ/YoY pp), Cost-to-Revenue, Cash-to-AP, and Net Working Balance', () => {
    const ratios = computeQuarterCfoRatios(GLOBAL_USD_SUMMARY, 'USD');
    expect(ratios.currency).toBe('USD');
    expect(ratios.minorUnits).toBe(2);

    // Net Profit Margin: 100k/250k = 40.0%, prior 70k/200k = 35.0% (+5.0 pp), lastYear 54k/180k = 30.0% (+10.0 pp)
    expect(ratios.netProfitMargin.currentPct).toBe('40.0');
    expect(ratios.netProfitMargin.previousPct).toBe('35.0');
    expect(ratios.netProfitMargin.lastYearPct).toBe('30.0');
    expect(ratios.netProfitMargin.qoqDeltaPp).toBe('5.0');
    expect(ratios.netProfitMargin.qoqDirection).toBe('up');
    expect(ratios.netProfitMargin.yoyDeltaPp).toBe('10.0');
    expect(ratios.netProfitMargin.yoyDirection).toBe('up');
    expect(ratios.netProfitMargin.unavailableReason).toBeNull();

    // Cost-to-Revenue: 150k/250k = 60.0%, prior 130k/200k = 65.0% (-5.0 pp), lastYear 126k/180k = 70.0% (-10.0 pp)
    expect(ratios.costToRevenue.currentPct).toBe('60.0');
    expect(ratios.costToRevenue.previousPct).toBe('65.0');
    expect(ratios.costToRevenue.lastYearPct).toBe('70.0');
    expect(ratios.costToRevenue.qoqDeltaPp).toBe('-5.0');
    expect(ratios.costToRevenue.qoqDirection).toBe('down');
    expect(ratios.costToRevenue.yoyDeltaPp).toBe('-10.0');
    expect(ratios.costToRevenue.exceedsRevenue).toBe(false);

    // Cash-to-AP: 90000.10 / 50000.00 = 1.800002 -> 1.80x (healthy >= 1.50x)
    expect(ratios.cashToAp.currentRatio).toBe('1.80');
    expect(ratios.cashToAp.previousRatio).toBe('1.50');
    expect(ratios.cashToAp.lastYearRatio).toBe('1.50');
    expect(ratios.cashToAp.qoqDelta).toBe('0.30');
    expect(ratios.cashToAp.status).toBe('healthy');
    expect(ratios.cashToAp.tone).toBe('good');

    // Net Working Balance: 90000.10 + 40000.20 - 50000.00 = 80000.30 (zero JS 0.1+0.2 float drift!)
    expect(ratios.netWorkingBalance.currentAmount).toBe('80000.30');
    expect(ratios.netWorkingBalance.previousAmount).toBe('60000.00');
    expect(ratios.netWorkingBalance.lastYearAmount).toBe('50000.00');
    expect(ratios.netWorkingBalance.qoqDeltaAmount).toBe('20000.30');
    expect(ratios.netWorkingBalance.yoyDeltaAmount).toBe('30000.30');
    expect(ratios.netWorkingBalance.sign).toBe('positive');
  });

  it('handles zero, negative, and missing denominators gracefully without NaN or Infinity', () => {
    const zeroRatios = computeQuarterCfoRatios(ZERO_DENOM_SUMMARY, 'USD');
    expect(zeroRatios.netProfitMargin.currentPct).toBeNull();
    expect(zeroRatios.netProfitMargin.unavailableReason).toBe('zero_denominator');
    expect(zeroRatios.netProfitMargin.qoqDeltaPp).toBeNull();
    expect(zeroRatios.netProfitMargin.yoyDeltaPp).toBeNull();

    expect(zeroRatios.costToRevenue.currentPct).toBeNull();
    expect(zeroRatios.costToRevenue.unavailableReason).toBe('zero_denominator');

    expect(zeroRatios.cashToAp.currentRatio).toBeNull();
    expect(zeroRatios.cashToAp.status).toBe('no_payables');
    expect(zeroRatios.cashToAp.unavailableReason).toBe('zero_denominator');
    expect(zeroRatios.cashToAp.previousRatio).toBeNull();

    // Negative revenue and negative payables denominators also return null + negative_denominator.
    const negRatios = computeQuarterCfoRatios(
      {
        figures: [
          fig('revenue', '-500.00', null, null, 'none', 'none'),
          fig('costs', '200.00', null, null, 'none', 'none'),
          fig('profit', '-700.00', null, null, 'none', 'none'),
          fig('cash', '100.00', null, null, 'none', 'none'),
          fig('receivables', '50.00', null, null, 'none', 'none'),
          fig('payables', '-250.00', null, null, 'none', 'none'),
        ],
      },
      'VND',
    );
    expect(negRatios.netProfitMargin.currentPct).toBeNull();
    expect(negRatios.netProfitMargin.unavailableReason).toBe('negative_denominator');
    expect(negRatios.costToRevenue.currentPct).toBeNull();
    expect(negRatios.costToRevenue.unavailableReason).toBe('negative_denominator');
    expect(negRatios.cashToAp.currentRatio).toBeNull();
    expect(negRatios.cashToAp.status).toBe('negative_payables');
    expect(negRatios.cashToAp.unavailableReason).toBe('negative_denominator');
    // VND minor units = 0: 100 + 50 - (-250) = 400 (no artificial .00 on 0-minor-unit currency).
    expect(negRatios.minorUnits).toBe(0);
    expect(negRatios.netWorkingBalance.currentAmount).toBe('400');

    // Unrounded threshold accuracy: 99.6/100 rounds to 1.00x display but is still strictly below 1.0x ('tight'),
    // and costs 100.04/100 rounds to 100.0% display but strictly exceeds revenue.
    const borderline = computeQuarterCfoRatios(
      {
        figures: [
          fig('revenue', '100', null, null, 'none', 'none'),
          fig('costs', '100.04', null, null, 'none', 'none'),
          fig('profit', '-0.04', null, null, 'none', 'none'),
          fig('cash', '99.6', null, null, 'none', 'none'),
          fig('receivables', '0.65', null, null, 'none', 'none'),
          fig('payables', '100', null, null, 'none', 'none'),
        ],
      },
      'VND',
    );
    expect(borderline.costToRevenue.currentPct).toBe('100.0');
    expect(borderline.costToRevenue.exceedsRevenue).toBe(true);
    expect(borderline.cashToAp.currentRatio).toBe('1.00');
    expect(borderline.cashToAp.status).toBe('tight');
    expect(borderline.cashToAp.tone).toBe('warning');
    // Non-zero fractional VND balance preserved without truncation: 99.6 + 0.65 - 100 = 0.25.
    expect(borderline.netWorkingBalance.currentAmount).toBe('0.25');

    // Unrounded delta accuracy: 10.06% vs 10.04% differs by 0.02 pp -> rounds to 0.0 pp (not 10.1 - 10.0 = 0.1).
    const unroundedDelta = computeQuarterCfoRatios(
      {
        figures: [
          fig('revenue', '10000', '10000', '10000', 'steady', 'steady'),
          fig('costs', '8994', '8996', '8996', 'steady', 'steady'),
          fig('profit', '1006', '1004', '1004', 'steady', 'steady'),
          fig('cash', '1006', '1004', '1004', 'steady', 'steady'),
          fig('receivables', '0', '0', '0', 'none', 'none'),
          fig('payables', '1000', '1000', '1000', 'steady', 'steady'),
        ],
      },
      'VND',
    );
    expect(unroundedDelta.netProfitMargin.currentPct).toBe('10.1');
    expect(unroundedDelta.netProfitMargin.previousPct).toBe('10.0');
    expect(unroundedDelta.netProfitMargin.qoqDeltaPp).toBe('0.0');
    expect(unroundedDelta.netProfitMargin.qoqDirection).toBe('flat');
    expect(unroundedDelta.costToRevenue.qoqDeltaPp).toBe('0.0');
    expect(unroundedDelta.cashToAp.qoqDelta).toBe('0.00');
  });

  it('neutralizes formula injection including leading whitespace, controls, and invisible Unicode chars', () => {
    expect(neutralizeQuarterSummaryCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeQuarterSummaryCsvCell('+1+2')).toBe("'+1+2");
    expect(neutralizeQuarterSummaryCsvCell('-100')).toBe("'-100");
    expect(neutralizeQuarterSummaryCsvCell('@CMD()')).toBe("'@CMD()");
    expect(neutralizeQuarterSummaryCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeQuarterSummaryCsvCell('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeQuarterSummaryCsvCell('\n=1+1')).toBe("'\n=1+1");
    expect(neutralizeQuarterSummaryCsvCell('   =HYPERLINK("x")')).toBe('\'   =HYPERLINK("x")');
    expect(neutralizeQuarterSummaryCsvCell('\u200B=CMD()')).toBe("'\u200B=CMD()");
    expect(neutralizeQuarterSummaryCsvCell('\uFEFF+1')).toBe("'\uFEFF+1");
    expect(neutralizeQuarterSummaryCsvCell('\u034F-1')).toBe("'\u034F-1");
    expect(neutralizeQuarterSummaryCsvCell('\u2800@SUM(A1)')).toBe("'\u2800@SUM(A1)");
    expect(neutralizeQuarterSummaryCsvCell('\u3164=1+1')).toBe("'\u3164=1+1");
    expect(neutralizeQuarterSummaryCsvCell('\u{E0001}=1+1')).toBe("'\u{E0001}=1+1");
    expect(neutralizeQuarterSummaryCsvCell('\x00=1+1')).toBe("'\x00=1+1");
    expect(neutralizeQuarterSummaryCsvCell('Safe label')).toBe('Safe label');

    expect(escapeQuarterSummaryCsvCell('=1+1,"quote"')).toBe('"\'=1+1,""quote"""');
    expect(formatQuarterSummaryCsvDecimalCell('-150.5', { currency: 'USD' })).toBe('-150.50');
    expect(formatQuarterSummaryCsvDecimalCell('-0.00', { currency: 'USD' })).toBe('0.00');
    expect(formatQuarterSummaryCsvDecimalCell('=1+1', { currency: 'USD' })).toBe('"\'=1+1"');
    expect(formatQuarterSummaryCsvDecimalCell('\t100', { currency: 'USD' })).toBe('"\'\t100"');
    expect(formatQuarterSummaryCsvDecimalCell('\u200B=1', { currency: 'USD' })).toBe('"\'\u200B=1"');
  });

  it('builds UTF-8 BOM RFC 4180 CRLF Comparative CSV with figures, ratios, lock/tax status, and safe download cleanup', async () => {
    const labels = makeEnCsvLabels(VN_VND_SUMMARY);
    const maliciousLabels: QuarterSummaryCsvLabels = {
      ...labels,
      booksDescription: '\u200B=HYPERLINK("https://evil.example","Books")',
    };
    const csv = buildQuarterSummaryComparativeCsv(VN_VND_SUMMARY, 'VND', maliciousLabels);

    expect(csv.startsWith(QUARTER_SUMMARY_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    // Zero bare LF outside CRLF.
    expect(csv.replaceAll('\r\n', '')).not.toContain('\n');

    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    // Header + metadata (6 incl partial & unmapped) + 8 figures + 4 CFO ratios + 3 status (lock, overdue, VAT) = 22 rows
    expect(lines).toHaveLength(22);
    expect(csv).toContain('"\'\u200B=HYPERLINK(""https://evil.example"",""Books"")"');
    expect(csv).toContain('"Quarterly figures","Sales revenue","VND",100000000,50000000,50000000,100.0,"Rose",100000000,0,0.0,"Steady",""');
    expect(csv).toContain('"CFO ratios","Pre-tax profit margin","%",60.0,60.0,0.0,,,100.0,-40.0,,');
    expect(csv).toContain('"CFO ratios","Cost-to-revenue","%",40.0,40.0,0.0,,,0.0,40.0,,');
    expect(csv).toContain('"CFO ratios","Cash-to-AP liquidity","x",0.67,0.62,0.05,,,"N/A","N/A",,');
    expect(csv).toContain('"CFO ratios","Net working balance","VND",190000000,142345678,47654322,,,"N/A","N/A",,');
    expect(csv).toContain('"Period and tax status","Period lock"');
    expect(csv).toContain('"Period and tax status","Quarterly VAT return"');

    // Household tax row included when householdTax is present.
    const householdData: FinanceQuarterSummary = {
      ...VN_VND_SUMMARY,
      kind: 'household',
      vat: null,
      householdTax: { state: 'ready', tax: '5000000', due: '2000000', overpaid: '0', commentary: true },
    };
    const hhCsv = buildQuarterSummaryComparativeCsv(householdData, 'VND', makeEnCsvLabels(householdData));
    expect(hhCsv).toContain('"Period and tax status","Quarterly household tax (01/CNKD)"');

    // Filename sanitization strips traversal, diacritics, and invisible Unicode.
    expect(
      quarterSummaryCsvFilename({ orgSlug: '../Công Ty Đông\u200B', quarter: '2026-Q3' }),
    ).toBe('cong-ty-dong-quarter-summary-2026-q3.csv');

    // Deferred revokeObjectURL cleanup.
    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const revoked: string[] = [];
    const clickedNames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        el.click = () => {
          clickedNames.push(el.download ?? '');
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:qs-1');
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });
    try {
      expect(downloadQuarterSummaryCsv('../quarter-2026-q3.csv', csv)).toBe(true);
      expect(clickedNames).toEqual(['quarter-2026-q3.csv']);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(QUARTER_SUMMARY_CSV_REVOKE_DELAY_MS);
      expect(revoked).toEqual(['blob:qs-1']);
    } finally {
      spy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      vi.useRealTimers();
      await dom.teardownScopedDom();
    }
  });
});

describe('QuarterSummaryCard tenant hardening, CFO Ratio Strip, WCAG 2.5.3, AI-off & DOM reset (#12787)', () => {
  const domHarness = createScopedDomHarness();
  let previousLocale: ReturnType<typeof activeLocale>;

  beforeEach(() => {
    previousLocale = activeLocale();
    setActiveLocale('en');
    testState.qc.clear();
    testState.getCalls = [];
    testState.summaries.clear();
    testState.slug = 'global-co';
    testState.org = {
      id: 'org-global',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    const defaultGlobalQuarter = defaultQuarter(quarterTodayForOrg(true));
    const qList = pickerQuarters(quarterTodayForOrg(true));
    testState.summaries.set(defaultGlobalQuarter, { ...GLOBAL_USD_SUMMARY, quarter: defaultGlobalQuarter });
    if (qList[1]) {
      testState.summaries.set(qList[1], { ...GLOBAL_USD_SUMMARY, quarter: qList[1] });
    }
  });

  afterEach(async () => {
    setActiveLocale(previousLocale);
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('renders Global USD CFO Ratio Strip with 4 InfoPopovers, tabular-nums, and VN VND zero-regression with AI off', () => {
    const defaultGlobalQ = defaultQuarter(quarterTodayForOrg(true));
    const globalPayload = { ...GLOBAL_USD_SUMMARY, quarter: defaultGlobalQ };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(
      ['financeQuarterSummary', 'get', { quarter: defaultGlobalQ, legalEntityId: globalPayload.legalEntityId }],
      globalPayload,
    );

    const globalHtml = renderStatic(
      <QuarterSummaryCard legalEntityId={globalPayload.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(globalHtml).toContain('data-testid="quarter-cfo-ratios"');
    expect(globalHtml).toContain('data-currency="USD"');
    expect(globalHtml).toContain('$250,000.00');
    expect(globalHtml).toContain('$80,000.30');
    expect(globalHtml).toContain('40%');
    expect(globalHtml).toContain('60%');
    expect(globalHtml).toContain('1.8x');
    expect(globalHtml).toContain('QoQ +5 pp');
    expect(globalHtml).toContain('YoY +10 pp');
    expect((globalHtml.match(/data-slot="info-popover-trigger"/g) ?? []).length).toBe(4);
    expect(globalHtml).toContain('tabular-nums');
    // Zero coworker chat controls (DESIGN.md 1.1) and zero DOS/An Nhan branding.
    expect(globalHtml).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    expect(globalHtml).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    expect(globalHtml).not.toMatch(/\b(An Nhân|An Nhan)\b/i);

    // VN VND org zero-regression with AI off.
    const defaultVnQ = defaultQuarter(quarterTodayForOrg(false));
    const vnPayload = { ...VN_VND_SUMMARY, quarter: defaultVnQ };
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.org = {
      id: 'org-vn',
      slug: 'vn-co',
      name: 'VN Co',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(
      ['financeQuarterSummary', 'get', { quarter: defaultVnQ, legalEntityId: vnPayload.legalEntityId }],
      vnPayload,
    );
    const vnHtml = renderStatic(
      <QuarterSummaryCard legalEntityId={vnPayload.legalEntityId} ready />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('Thông tư 99');
    expect(vnHtml).toContain('Chỉ số biên lợi nhuận và thanh khoản quý');
    expect(vnHtml).toContain('Biên lợi nhuận trước thuế');
    expect(vnHtml).toContain('190.000.000');
    expect(vnHtml).toContain('0,67x');
    expect(vnHtml).not.toContain('quarter-note');
  });

  it('shows missing-input explanation (not "no positive sales revenue") for a household with revenue but omitted costs/profit rows', () => {
    const householdNoCosts: FinanceQuarterSummary = {
      ...VN_VND_SUMMARY,
      kind: 'household',
      vat: null,
      householdTax: { state: 'ready', tax: '3000000', due: '3000000', overpaid: '0', commentary: false },
      figures: [
        fig('revenue', '100000000', '80000000', '70000000', 'rose', 'rose'),
        fig('cash', '50000000', '40000000', '30000000', 'rose', 'rose'),
        fig('receivables', '10000000', '5000000', '0', 'rose', 'first_time'),
        fig('payables', '20000000', '10000000', '5000000', 'rose', 'rose'),
      ],
    };
    const html = renderStatic(<QuarterSummaryTable data={householdNoCosts} notes={[]} bookCurrency="VND" />, 'en', 'VND');
    expect(html).toContain(`data-testid="quarter-ratio-value-net-profit-margin">${QUARTER_RATIO_UNAVAILABLE}</p>`);
    expect(html).toContain(`data-testid="quarter-ratio-status-net-profit-margin">${en.financeOverview.quarter.ratios.unavailableReasons.missing_input}</p>`);
    expect(html).not.toContain(en.financeOverview.quarter.ratios.netProfitMargin.noRevenue);
    expect(html).toContain(`data-testid="quarter-ratio-status-cost-to-revenue">${en.financeOverview.quarter.ratios.unavailableReasons.missing_input}</p>`);
  });

  it('displays "--" gracefully on zero/negative denominators in QuarterSummaryTable without NaN or Infinity', () => {
    const html = renderStatic(<QuarterSummaryTable data={ZERO_DENOM_SUMMARY} notes={[]} bookCurrency="USD" />, 'en', 'USD');
    expect(html).toContain(`data-testid="quarter-ratio-value-net-profit-margin">${QUARTER_RATIO_UNAVAILABLE}</p>`);
    expect(html).toContain(`data-testid="quarter-ratio-value-cost-to-revenue">${QUARTER_RATIO_UNAVAILABLE}</p>`);
    expect(html).toContain(`data-testid="quarter-ratio-value-cash-to-ap">${QUARTER_RATIO_UNAVAILABLE}</p>`);
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
  });

  it('enforces WCAG 2.5.3 Label in Name verbatim prefix and >= 44px touch targets on Export CSV in BOTH EN and VI', () => {
    const defaultGlobalQ = defaultQuarter(quarterTodayForOrg(true));
    const payload = { ...GLOBAL_USD_SUMMARY, quarter: defaultGlobalQ };
    for (const locale of ['en', 'vi'] as const) {
      testState.qc.clear();
      testState.qc.setQueryData(['org', 'get'], testState.org);
      testState.qc.setQueryData(
        ['financeQuarterSummary', 'get', { quarter: defaultGlobalQ, legalEntityId: payload.legalEntityId }],
        payload,
      );
      const html = renderStatic(
        <QuarterSummaryCard legalEntityId={payload.legalEntityId} ready />,
        locale,
        'USD',
      );
      const btnMatch = html.match(
        /<button[^>]*data-testid="quarter-summary-export-csv"[^>]*>[\s\S]*?<span>([^<]+)<\/span><\/button>/,
      );
      expect(btnMatch, `Export CSV button missing for ${locale}`).not.toBeNull();
      const tag = btnMatch![0];
      const visibleText = btnMatch![1]!.trim();
      const ariaMatch = tag.match(/aria-label="([^"]+)"/);
      expect(ariaMatch).not.toBeNull();
      expect(ariaMatch![1]!.startsWith(visibleText)).toBe(true);
      expect(tag).toContain('min-h-11');
      expect(tag).toContain('pointer-coarse:min-h-11');
      expect(tag).toContain('focus-visible:ring-2');
    }
  });

  it('fails closed when cached org slug mismatches active route slug or route slug is undefined', () => {
    const defaultGlobalQ = defaultQuarter(quarterTodayForOrg(true));
    const payload = { ...GLOBAL_USD_SUMMARY, quarter: defaultGlobalQ };
    // Cached global-co org while route switched to vn-other.
    testState.slug = 'vn-other';
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(
      ['financeQuarterSummary', 'get', { quarter: defaultGlobalQ, legalEntityId: payload.legalEntityId }],
      payload,
    );

    const mismatchedHtml = renderStatic(
      <QuarterSummaryCard legalEntityId={payload.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(mismatchedHtml).toContain('data-testid="quarter-summary-skeleton"');
    expect(mismatchedHtml).not.toContain('data-testid="quarter-cfo-ratios"');
    expect(mismatchedHtml).not.toContain('$250,000.00');
    expect(mismatchedHtml).toMatch(/<button[^>]*disabled=""[^>]*data-testid="quarter-summary-export-csv"/);

    // Undefined useParams (missing slug) also fails closed without throwing.
    testState.slug = undefined;
    const noSlugHtml = renderStatic(
      <QuarterSummaryCard legalEntityId={payload.legalEntityId} ready />,
      'en',
      'USD',
    );
    expect(noSlugHtml).toContain('data-testid="quarter-summary-skeleton"');
    expect(noSlugHtml).not.toContain('$250,000.00');
  });

  it('mounted DOM: downloads UTF-8 BOM Comparative CSV and resets quarter selection on [slug, legalEntityId] change', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:qs-dom-1';
    });
    URL.revokeObjectURL = vi.fn();

    const globalQuarters = pickerQuarters(quarterTodayForOrg(true));
    const defaultQ = globalQuarters[0]!;
    const secondQ = globalQuarters[1]!;

    const renderCard = (slug: string, legalEntityId: string) => (
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <QuarterSummaryCard slug={slug} legalEntityId={legalEntityId} ready />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );

    try {
      await act(async () => {
        root.render(renderCard('global-co', GLOBAL_USD_SUMMARY.legalEntityId));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      const picker = rootNode.querySelector('[data-testid="quarter-summary-picker"]');
      expect(picker).not.toBeNull();
      expect(selectedOptionValue(picker)).toBe(defaultQ);

      // Select an older quarter.
      await act(async () => {
        setSelectValue(picker!, secondQ);
        await flushDom();
      });
      expect(selectedOptionValue(rootNode.querySelector('[data-testid="quarter-summary-picker"]'))).toBe(secondQ);

      // Click Export CSV -> verify UTF-8 BOM bytes, CRLF, CFO ratios, and live status announcement.
      const exportBtn = rootNode.querySelector('[data-testid="quarter-summary-export-csv"]');
      expect(exportBtn).not.toBeNull();
      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });

      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(QUARTER_SUMMARY_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('"CFO ratios","Pre-tax profit margin"');
      expect(csvText).toContain('"CFO ratios","Net working balance","USD",80000.30');
      expect(downloadedNames[0]).toBe(`global-co-quarter-summary-${secondQ.toLowerCase()}.csv`);
      expect(rootNode.querySelector('[data-testid="quarter-summary-live-status"]')?.textContent).toContain(
        downloadedNames[0]!,
      );

      // Switch legalEntityId -> selected quarter must reset back to defaultQ (without firing stale secondQ RPC) and clear export status.
      const callsBeforeEntitySwitch = testState.getCalls.length;
      await act(async () => {
        root.render(renderCard('global-co', '0190a000-0000-7000-8000-000000000099'));
        await flushDom();
      });
      expect(selectedOptionValue(rootNode.querySelector('[data-testid="quarter-summary-picker"]'))).toBe(defaultQ);
      expect(testState.getCalls.slice(callsBeforeEntitySwitch)).toEqual([
        { quarter: defaultQ, legalEntityId: '0190a000-0000-7000-8000-000000000099' },
      ]);
      expect(rootNode.querySelector('[data-testid="quarter-summary-live-status"]')?.textContent).not.toContain(
        downloadedNames[0]!,
      );

      // Select secondQ again, then switch route slug -> fails closed and resets selected quarter.
      await act(async () => {
        const nextPicker = rootNode.querySelector('[data-testid="quarter-summary-picker"]')!;
        setSelectValue(nextPicker, secondQ);
        await flushDom();
      });
      expect(selectedOptionValue(rootNode.querySelector('[data-testid="quarter-summary-picker"]'))).toBe(secondQ);

      testState.slug = 'other-org';
      await act(async () => {
        root.render(renderCard('other-org', '0190a000-0000-7000-8000-000000000099'));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="quarter-summary-skeleton"]')).not.toBeNull();
      expect(selectedOptionValue(rootNode.querySelector('[data-testid="quarter-summary-picker"]'))).toBe(
        defaultQuarter(quarterTodayForOrg(false)),
      );
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('keeps EN and VI i18n keys in parity under financeOverview.quarter.{ratios,csv} with zero em dashes', () => {
    const enRatioKeys = collectKeys(en.financeOverview.quarter.ratios as unknown as Record<string, unknown>);
    const viRatioKeys = collectKeys(viMessages.financeOverview.quarter.ratios as unknown as Record<string, unknown>);
    expect(viRatioKeys).toEqual(enRatioKeys);

    const enCsvKeys = collectKeys(en.financeOverview.quarter.csv as unknown as Record<string, unknown>);
    const viCsvKeys = collectKeys(viMessages.financeOverview.quarter.csv as unknown as Record<string, unknown>);
    expect(viCsvKeys).toEqual(enCsvKeys);

    const serialized = JSON.stringify({
      enRatios: en.financeOverview.quarter.ratios,
      viRatios: viMessages.financeOverview.quarter.ratios,
      enCsv: en.financeOverview.quarter.csv,
      viCsv: viMessages.financeOverview.quarter.csv,
    });
    expect(serialized).not.toContain('\u2014');
    expect(serialized).not.toMatch(/\b(Ly|Vy|Dy|Uy|Hy)\b/);
  });
});
