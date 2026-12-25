// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit, CSV security, DOM lifecycle, tenant-switch fail-closed, accessibility,
// and i18n parity tests for Wave 21-1 Executive KPI Cockpit Strip (#12739).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceOverview } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  EXECUTIVE_KPI_CSV_REVOKE_DELAY_MS,
  EXECUTIVE_KPI_CSV_UTF8_BOM,
  buildExecutiveKpiSnapshotCsv,
  computeExecutiveKpis,
  escapeExecutiveCsvCell,
  executiveKpiCsvFilename,
  formatExecutiveCsvDecimalCell,
  minorUnitsForExecutiveCurrency,
  neutralizeExecutiveCsvFormula,
  partialMonthOfDate,
  sanitizeExecutiveCsvFilename,
  type ExecutiveKpiCsvLabels,
  type ExecutiveKpiCsvRowDisplay,
} from '../src/lib/executive-kpi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195d000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195d000-0000-7000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  calledEndpoints: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.calledEndpoints.push(joined);
              if (joined === 'chart.get') return { agents: [] };
              if (joined === 'chart.templates') return [];
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Bootstrap React DOM client under scoped fake DOM, then import component under test.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ExecutiveKpiStrip } = await import('../src/components/finance/executive-kpi-strip.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function assertWcagLabelInName(html: string): void {
  const controlRe = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = controlRe.exec(html)) !== null) {
    const attrs = match[2] ?? '';
    const ariaMatch = /\baria-label="([^"]+)"/.exec(attrs);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
    const visibleText = (match[3] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!visibleText) continue;
    expect(
      ariaLabel.startsWith(visibleText),
      `WCAG 2.5.3 violation: aria-label="${ariaLabel}" must start verbatim with visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function collectKeyPaths(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(path);
    else if (v && typeof v === 'object') out.push(...collectKeyPaths(v, path));
  }
  return out.sort();
}

function collectPlaceholders(obj: unknown, prefix = ''): Record<string, string[]> {
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      const names = [...v.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)].map((m) => m[1]!).sort();
      out[path] = [...new Set(names)];
    } else if (v && typeof v === 'object') {
      Object.assign(out, collectPlaceholders(v, path));
    }
  }
  return out;
}

function collectValues(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object') out.push(...collectValues(v));
  }
  return out;
}

function makeFigure(amount: string, previous = '0') {
  return { amount, previous, change: amount, changePercent: null };
}

function makeVnBurningOverview(): FinanceOverview {
  return {
    range: 'this_month',
    from: '2026-06-01',
    to: '2026-06-30',
    previousFrom: '2026-05-01',
    previousTo: '2026-05-31',
    comparison: 'month',
    empty: false,
    cash: makeFigure('150000000'),
    profit: makeFigure('-60000000'),
    receivables: makeFigure('90000000'),
    payables: makeFigure('120000000'),
    months: [
      { month: '2026-01', revenue: '100000000', costs: '110000000', profit: '-10000000' },
      { month: '2026-02', revenue: '100000000', costs: '110000000', profit: '-10000000' },
      { month: '2026-03', revenue: '100000000', costs: '110000000', profit: '-10000000' },
      { month: '2026-04', revenue: '100000000', costs: '150000000', profit: '-50000000' },
      { month: '2026-05', revenue: '200000000', costs: '240000000', profit: '-40000000' },
      { month: '2026-06', revenue: '200000000', costs: '260000000', profit: '-60000000' },
    ],
    expenses: [],
    unmapped: 0,
  };
}

function makeGlobalPositiveOverview(): FinanceOverview {
  return {
    range: 'this_month',
    from: '2026-06-01',
    to: '2026-06-30',
    previousFrom: '2026-05-01',
    previousTo: '2026-05-31',
    comparison: 'month',
    empty: false,
    cash: makeFigure('85400.55'),
    profit: makeFigure('18250.30'),
    receivables: makeFigure('34600.45'),
    payables: makeFigure('48000.00'),
    months: [
      { month: '2026-01', revenue: '50000.00', costs: '42000.00', profit: '8000.00' },
      { month: '2026-02', revenue: '55000.00', costs: '45000.00', profit: '10000.00' },
      { month: '2026-03', revenue: '60000.00', costs: '48000.00', profit: '12000.00' },
      { month: '2026-04', revenue: '65000.00', costs: '51000.00', profit: '14000.00' },
      { month: '2026-05', revenue: '70000.00', costs: '56000.00', profit: '14000.00' },
      { month: '2026-06', revenue: '80000.00', costs: '61749.70', profit: '18250.30' },
    ],
    expenses: [],
    unmapped: 0,
  };
}

const SAMPLE_CSV_DISPLAY: ExecutiveKpiCsvRowDisplay = {
  runwayValue: '5.0 mo',
  runwayStatus: '3 to 6 months buffer',
  netBurnValue: '-30,000,000 VND/mo',
  netBurnStatus: 'Average monthly burn (6m trailing)',
  profitMarginValue: '-30.0%',
  profitMarginStatus: '-10.0 pp vs prior month',
  profitMarginDeltaValue: '-10.0 pp',
  profitMarginDeltaStatus: '2026-05 -> 2026-06',
  quickLiquidityValue: '2.00x',
  quickLiquidityStatus: 'Strong coverage',
  cashBalanceDisplay: '150,000,000 VND',
  receivablesDisplay: '90,000,000 VND',
  payablesDisplay: '120,000,000 VND',
  latestRevenueDisplay: '200,000,000 VND',
  latestProfitDisplay: '-60,000,000 VND',
};

const SAMPLE_CSV_LABELS: ExecutiveKpiCsvLabels = {
  headers: {
    periodFrom: 'Period From',
    periodTo: 'Period To',
    trailingWindow: 'Trailing Window',
    currency: 'Currency',
    metric: 'Metric',
    numericValue: 'Value',
    unit: 'Unit',
    displayValue: 'Formatted Value',
    status: 'Status',
    formula: 'Formula',
  },
  trailingWindowLabel: '6M (6 active months)',
  units: {
    months: 'months',
    currencyPerMonth: 'VND/month',
    percent: '%',
    percentagePoints: 'pp',
    ratio: 'x',
    currency: 'VND',
  },
  metrics: {
    runway: 'Cash runway',
    netBurn: 'Monthly net burn',
    profitMargin: 'Pre-tax profit margin',
    profitMarginDelta: 'Pre-tax profit margin MoM delta',
    quickLiquidity: 'Quick liquidity coverage',
    cashBalance: 'Cash balance',
    receivables: 'Receivables',
    payables: 'Payables',
    latestRevenue: 'Latest month revenue',
    latestProfit: 'Latest month profit',
    caveatUnmapped: 'Unmapped accounts',
    caveatMixedCharts: 'Mixed chart of accounts',
  },
  formulas: {
    runway: 'Cash / Avg monthly burn',
    netBurn: 'Avg trailing monthly net profit',
    profitMargin: 'Profit / Revenue * 100',
    profitMarginDelta: 'Current margin - Prior margin',
    quickLiquidity: '(Cash + AR) / AP',
    cashBalance: 'Closing cash',
    receivables: 'Closing AR',
    payables: 'Closing AP',
    latestRevenue: 'Latest month revenue',
    latestProfit: 'Latest month profit',
  },
  supportingStatus: 'Supporting ledger balance',
  caveatUnmappedNote: '2 unmapped balances',
  caveatMixedChartsNote: 'Spans TT133/TT99 transition',
};

describe('computeExecutiveKpis pure decimal.js engine (#12739)', () => {
  it('computes exact VN VND runway, burn, margin + MoM delta, and quick liquidity for 6M and 3M windows', () => {
    const overview = makeVnBurningOverview();

    // 6M trailing: total net flow = (-10 - 10 - 10 - 50 - 40 - 60)M = -180M -> avg = -30,000,000 VND/mo.
    // Cash = 150M -> runway = 150 / 30 = 5.0 months (warning).
    // Margin: 2026-06 = -60/200 = -30.0%, 2026-05 = -40/200 = -20.0%, delta = -10.0 pp (down).
    // Quick liquidity: (150M + 90M) / 120M = 2.00x (healthy).
    const snap6 = computeExecutiveKpis(overview, { currency: 'VND', windowMonths: 6 });
    expect(snap6.currency).toBe('VND');
    expect(snap6.minorUnits).toBe(0);
    expect(snap6.runway.status).toBe('burning');
    expect(snap6.runway.months).toBe('5.0');
    expect(snap6.runway.tone).toBe('warning');
    expect(snap6.netBurn.status).toBe('burning');
    expect(snap6.netBurn.averageMonthlyNetFlow).toBe('-30000000');
    expect(snap6.netBurn.averageMonthlyBurn).toBe('30000000');
    expect(snap6.profitMargin.marginPct).toBe('-30.0');
    expect(snap6.profitMargin.previousMarginPct).toBe('-20.0');
    expect(snap6.profitMargin.momDeltaPp).toBe('-10.0');
    expect(snap6.profitMargin.momDirection).toBe('down');
    expect(snap6.quickLiquidity.ratio).toBe('2.00');
    expect(snap6.quickLiquidity.status).toBe('healthy');
    expect(snap6.quickLiquidity.tone).toBe('good');

    // 3M trailing: total net flow = (-50 - 40 - 60)M = -150M -> avg = -50,000,000 VND/mo.
    // Runway = 150M / 50M = 3.0 months (warning). With cash = 100M -> 2.0 months (critical).
    const snap3 = computeExecutiveKpis(overview, { currency: 'VND', windowMonths: 3 });
    expect(snap3.netBurn.averageMonthlyNetFlow).toBe('-50000000');
    expect(snap3.runway.months).toBe('3.0');
    expect(snap3.runway.tone).toBe('warning');

    const criticalSnap = computeExecutiveKpis(
      { ...overview, cash: makeFigure('100000000') },
      { currency: 'VND', windowMonths: 3 },
    );
    expect(criticalSnap.runway.months).toBe('2.0');
    expect(criticalSnap.runway.tone).toBe('critical');
  });

  it('handles Global currencies (USD, GBP, EUR, JPY, KWD) using exact CURRENCY_MINOR_UNITS without float drift', () => {
    expect(minorUnitsForExecutiveCurrency('VND')).toBe(0);
    expect(minorUnitsForExecutiveCurrency('JPY')).toBe(0);
    expect(minorUnitsForExecutiveCurrency('USD')).toBe(2);
    expect(minorUnitsForExecutiveCurrency('GBP')).toBe(2);
    expect(minorUnitsForExecutiveCurrency('EUR')).toBe(2);
    expect(minorUnitsForExecutiveCurrency('KWD')).toBe(3);

    // Classic IEEE 754 float trap: 0.1 + 0.2 = 0.30000000000000004
    const usdOverview = makeGlobalPositiveOverview();
    const usdSnap = computeExecutiveKpis(usdOverview, { currency: 'USD', windowMonths: 6 });
    expect(usdSnap.currency).toBe('USD');
    expect(usdSnap.minorUnits).toBe(2);
    expect(usdSnap.runway.status).toBe('cash_positive');
    expect(usdSnap.runway.months).toBeNull();
    expect(usdSnap.netBurn.status).toBe('generating');
    // Total profit = 8000 + 10000 + 12000 + 14000 + 14000 + 18250.30 = 76250.30 / 6 = 12708.3833... -> 12708.38
    expect(usdSnap.netBurn.averageMonthlyNetFlow).toBe('12708.38');
    // Margin: 18250.30 / 80000 * 100 = 22.812875 -> 22.8%, prior = 14000 / 70000 * 100 = 20.0%, delta = +2.8 pp
    expect(usdSnap.profitMargin.marginPct).toBe('22.8');
    expect(usdSnap.profitMargin.previousMarginPct).toBe('20.0');
    expect(usdSnap.profitMargin.momDeltaPp).toBe('2.8');
    expect(usdSnap.profitMargin.momDirection).toBe('up');
    // Quick liquidity: (85400.55 + 34600.45) / 48000.00 = 120001.00 / 48000 = 2.5000208... -> 2.50
    expect(usdSnap.quickLiquidity.quickAssets).toBe('120001.00');
    expect(usdSnap.quickLiquidity.ratio).toBe('2.50');

    // JPY has 0 minor units; KWD has 3 minor units
    const jpySnap = computeExecutiveKpis(usdOverview, { currency: 'JPY', windowMonths: 6 });
    expect(jpySnap.netBurn.averageMonthlyNetFlow).toBe('12708');
    const kwdSnap = computeExecutiveKpis(usdOverview, { currency: 'KWD', windowMonths: 6 });
    expect(kwdSnap.netBurn.averageMonthlyNetFlow).toBe('12708.383');

    // Exact decimal addition check: 0.1 + 0.2 = 0.30
    const floatTrapSnap = computeExecutiveKpis(
      {
        ...usdOverview,
        cash: makeFigure('0.10'),
        receivables: makeFigure('0.20'),
        payables: makeFigure('0.30'),
      },
      { currency: 'EUR', windowMonths: 6 },
    );
    expect(floatTrapSnap.quickLiquidity.quickAssets).toBe('0.30');
    expect(floatTrapSnap.quickLiquidity.ratio).toBe('1.00');
    expect(floatTrapSnap.quickLiquidity.status).toBe('adequate');
  });

  it('handles zero revenue, negative revenue, zero AP, negative AP, break-even, negative cash, and sparse history without NaN/Infinity', () => {
    const base = makeVnBurningOverview();

    // Fewer than 2 active months -> insufficient_history fallback
    const sparse = computeExecutiveKpis(
      {
        ...base,
        months: [
          { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-04', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-05', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-06', revenue: '0', costs: '5000000', profit: '-5000000' },
        ],
        payables: makeFigure('0'),
      },
      { currency: 'VND', windowMonths: 6 },
    );
    expect(sparse.runway.status).toBe('insufficient_history');
    expect(sparse.runway.months).toBeNull();
    expect(sparse.netBurn.status).toBe('insufficient_history');
    expect(sparse.netBurn.averageMonthlyNetFlow).toBeNull();
    expect(sparse.profitMargin.marginPct).toBeNull();
    expect(sparse.profitMargin.momDeltaPp).toBeNull();
    expect(sparse.profitMargin.nonPositiveRevenue).toBe(true);
    expect(sparse.quickLiquidity.ratio).toBeNull();
    expect(sparse.quickLiquidity.status).toBe('no_payables');

    // Negative revenue reversal & negative AP credit balance & negative cash while burning
    const negativeEdge = computeExecutiveKpis(
      {
        ...base,
        cash: makeFigure('-20000000'),
        payables: makeFigure('-5000000'),
        months: [
          { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-04', revenue: '10000000', costs: '20000000', profit: '-10000000' },
          { month: '2026-05', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-06', revenue: '-5000000', costs: '15000000', profit: '-20000000' },
        ],
      },
      { currency: 'VND', windowMonths: 6 },
    );
    // Leading 3 pre-launch zeros trimmed; interior quiet month (2026-05) kept in 3-month span!
    expect(negativeEdge.runway.activePeriods).toBe(2);
    expect(negativeEdge.runway.spanPeriods).toBe(3);
    expect(negativeEdge.netBurn.averageMonthlyNetFlow).toBe('-10000000');
    expect(negativeEdge.runway.months).toBe('0.0');
    expect(negativeEdge.runway.tone).toBe('critical');
    expect(negativeEdge.profitMargin.marginPct).toBeNull();
    expect(negativeEdge.quickLiquidity.ratio).toBeNull();
    expect(negativeEdge.quickLiquidity.status).toBe('negative_payables');

    // Break-even average flow (revenue === costs)
    const breakEven = computeExecutiveKpis(
      {
        ...base,
        months: [
          { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-04', revenue: '0', costs: '0', profit: '0' },
          { month: '2026-05', revenue: '1000', costs: '1000', profit: '0' },
          { month: '2026-06', revenue: '2000', costs: '2000', profit: '0' },
        ],
      },
      { currency: 'GBP', windowMonths: 6 },
    );
    expect(breakEven.runway.status).toBe('cash_positive');
    expect(breakEven.netBurn.status).toBe('break_even');
    expect(breakEven.netBurn.averageMonthlyNetFlow).toBe('0.00');
    expect(breakEven.profitMargin.marginPct).toBe('0.0');
    expect(breakEven.profitMargin.momDeltaPp).toBe('0.0');
    expect(breakEven.profitMargin.momDirection).toBe('flat');
  });

  it('excludes an unfinished in-progress month when `to` is on the 1st or mid-month, and includes month-end & leap-day dates', () => {
    expect(partialMonthOfDate('2026-06-01')).toBe('2026-06');
    expect(partialMonthOfDate('2026-06-15')).toBe('2026-06');
    expect(partialMonthOfDate('2026-06-30')).toBeNull();
    expect(partialMonthOfDate('2026-02-28')).toBeNull();
    expect(partialMonthOfDate('2028-02-28')).toBe('2028-02');
    expect(partialMonthOfDate('2028-02-29')).toBeNull();

    // Steady 50M/month burn in Mar-May, 150M cash, nothing posted yet on June 1st (2026-06 is 0/0/0).
    // Excluding partial 2026-06 keeps true 50M/mo burn -> 3.0 mo runway (not diluted 33.3M / 4.5 mo)
    // and computes latest completed margin from 2026-05 vs 2026-04 (not "--").
    const onFirstOfMonth: FinanceOverview = {
      ...makeVnBurningOverview(),
      range: 'last_30_days',
      from: '2026-05-03',
      to: '2026-06-01',
      cash: makeFigure('150000000'),
      months: [
        { month: '2026-01', revenue: '200000000', costs: '250000000', profit: '-50000000' },
        { month: '2026-02', revenue: '200000000', costs: '250000000', profit: '-50000000' },
        { month: '2026-03', revenue: '200000000', costs: '250000000', profit: '-50000000' },
        { month: '2026-04', revenue: '200000000', costs: '250000000', profit: '-50000000' },
        { month: '2026-05', revenue: '250000000', costs: '300000000', profit: '-50000000' },
        { month: '2026-06', revenue: '0', costs: '0', profit: '0' },
      ],
    };

    const snap3 = computeExecutiveKpis(onFirstOfMonth, { currency: 'VND', windowMonths: 3 });
    expect(snap3.excludedPartialMonth).toBe('2026-06');
    expect(snap3.runway.spanPeriods).toBe(3);
    expect(snap3.netBurn.averageMonthlyNetFlow).toBe('-50000000');
    expect(snap3.runway.status).toBe('burning');
    expect(snap3.runway.months).toBe('3.0');
    expect(snap3.profitMargin.latestMonth).toBe('2026-05');
    expect(snap3.profitMargin.previousMonth).toBe('2026-04');
    // 2026-05 margin = -50/250 = -20.0%; 2026-04 margin = -50/200 = -25.0%; MoM delta = +5.0 pp
    expect(snap3.profitMargin.marginPct).toBe('-20.0');
    expect(snap3.profitMargin.previousMarginPct).toBe('-25.0');
    expect(snap3.profitMargin.momDeltaPp).toBe('5.0');
    expect(snap3.profitMargin.momDirection).toBe('up');

    // Mid-month (2026-06-15) with partial activity still excludes 2026-06 from 6M window -> 5 completed months.
    const snap6Mid = computeExecutiveKpis(
      {
        ...onFirstOfMonth,
        to: '2026-06-15',
        months: [
          ...onFirstOfMonth.months.slice(0, 5),
          { month: '2026-06', revenue: '10000000', costs: '12000000', profit: '-2000000' },
        ],
      },
      { currency: 'VND', windowMonths: 6 },
    );
    expect(snap6Mid.excludedPartialMonth).toBe('2026-06');
    expect(snap6Mid.runway.spanPeriods).toBe(5);
    expect(snap6Mid.netBurn.averageMonthlyNetFlow).toBe('-50000000');
  });

  it('treats a sub-minor-unit negative average (decimal.js -0) as break-even / cash_positive, never burning', () => {
    const tinyLoss: FinanceOverview = {
      ...makeVnBurningOverview(),
      to: '2026-06-30',
      cash: makeFigure('150000000'),
      months: [
        { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-04', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-05', revenue: '1000', costs: '1000.4', profit: '-0.4' },
        { month: '2026-06', revenue: '1000', costs: '1000.4', profit: '-0.4' },
      ],
    };

    const snap = computeExecutiveKpis(tinyLoss, { currency: 'VND', windowMonths: 6 });
    expect(snap.runway.status).toBe('cash_positive');
    expect(snap.runway.tone).toBe('positive');
    expect(snap.runway.months).toBeNull();
    expect(snap.netBurn.status).toBe('break_even');
    expect(snap.netBurn.averageMonthlyNetFlow).toBe('0');
    expect(snap.netBurn.averageMonthlyBurn).toBe('0');
  });

  it('uses warning tone (never positive/healthy) when trailing P&L is non-negative but cash is zero or overdrawn', () => {
    const overdrawnProfitable = computeExecutiveKpis(
      {
        ...makeGlobalPositiveOverview(),
        cash: makeFigure('-5000.00'),
      },
      { currency: 'USD', windowMonths: 6 },
    );
    expect(overdrawnProfitable.runway.status).toBe('cash_positive');
    expect(overdrawnProfitable.runway.tone).toBe('warning');
    expect(overdrawnProfitable.runway.months).toBeNull();
    expect(overdrawnProfitable.runway.cashBalance).toBe('-5000.00');
  });
});

describe('Formula-safe Snapshot CSV & filename sanitization (#12739)', () => {
  it('neutralizes leading formula triggers including whitespace and invisible Unicode controls', () => {
    const payloads = [
      '=SUM(A1:A2)',
      '+cmd|\'/C calc\'!A0',
      '-2+3',
      '@SUM(1+1)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("https://evil.example")',
      '  +1+1',
      '\u200B=SUM(A1:A2)',
      '\uFEFF+cmd',
      '\u202E-2+3',
      '\u0000@SUM(1)',
      '\u00AD=1+1',
      '\u034F=1+1',
      '\u3164=1+1',
      '\u{E0001}=1+1',
      '\u200B\t=1',
      '\u200B\r=1',
    ];

    for (const payload of payloads) {
      const neutralized = neutralizeExecutiveCsvFormula(payload);
      expect(neutralized.startsWith("'"), `Payload ${JSON.stringify(payload)} must be neutralized`).toBe(true);
      const escaped = escapeExecutiveCsvCell(payload);
      expect(escaped.startsWith('"\''), `Escaped cell for ${JSON.stringify(payload)} must start with "'`).toBe(true);
    }

    // Plain benign text is not prefixed with apostrophe
    expect(neutralizeExecutiveCsvFormula('Cash runway')).toBe('Cash runway');
    expect(escapeExecutiveCsvCell('Quote "test"')).toBe('"Quote ""test"""');

    // Numeric cells preserve canonical signed decimals and neutralize tainted/formula inputs
    expect(formatExecutiveCsvDecimalCell('-30000000')).toBe('-30000000');
    expect(formatExecutiveCsvDecimalCell('-0.00')).toBe('0');
    expect(formatExecutiveCsvDecimalCell('12708.38')).toBe('12708.38');
    expect(formatExecutiveCsvDecimalCell('=1+1')).toBe('"\'=1+1"');
    expect(formatExecutiveCsvDecimalCell('\u200B-100')).toBe('"\'\u200B-100"');
    expect(formatExecutiveCsvDecimalCell(' -100')).toBe('"\' -100"');
    expect(formatExecutiveCsvDecimalCell('+100')).toBe('"\'+100"');
    expect(formatExecutiveCsvDecimalCell(null)).toBe('');
  });

  it('builds UTF-8 BOM RFC 4180 CRLF CSV with org currency, supporting balances, and data caveats', () => {
    const snap = computeExecutiveKpis(
      { ...makeVnBurningOverview(), unmapped: 2, mixedCharts: true },
      { currency: 'VND', windowMonths: 6 },
    );
    const csv = buildExecutiveKpiSnapshotCsv(snap, SAMPLE_CSV_DISPLAY, SAMPLE_CSV_LABELS);

    expect(csv.startsWith(EXECUTIVE_KPI_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const body = csv.slice(1).trimEnd();
    const rows = body.split('\r\n');
    // 1 header + 5 KPI rows + 5 supporting rows + 2 caveat rows = 13 rows
    expect(rows.length).toBe(13);
    expect(rows[0]).toContain('"Period From"');
    expect(rows[1]).toContain('"VND"');
    expect(rows[1]).toContain('5.0');
    // Formatted negative net burn cell is formula-neutralized with leading apostrophe
    expect(rows[2]).toContain('"\'-30,000,000 VND/mo"');
    expect(rows[2]).toContain(',-30000000,');
    expect(rows[11]).toContain('"Unmapped accounts"');
    expect(rows[12]).toContain('"Mixed chart of accounts"');
  });

  it('sanitizes filenames against diacritics, invisible chars, traversal, and Windows reserved names', () => {
    expect(
      executiveKpiCsvFilename({
        orgSlug: 'Công Ty Đẹp/../\u200B',
        from: '2026-06-01',
        to: '2026-06-30',
        windowMonths: 6,
      }),
    ).toBe('cong-ty-dep-executive-kpi-2026-06-01-to-2026-06-30-6m.csv');
    expect(sanitizeExecutiveCsvFilename('CON.csv')).toBe('_con.csv');
    expect(sanitizeExecutiveCsvFilename('\u200B\uFEFF')).toBe('executive-kpi-snapshot.csv');
  });
});

describe('ExecutiveKpiStrip UI, WCAG 2.5.3, AI-off compliance, fail-closed tenancy & DOM reset (#12739)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    state.qc.clear();
    state.calledEndpoints.length = 0;
    harness = createScopedDomHarness();
    harness.installScopedDom();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('renders accurately for VN VND and Global USD/GBP/EUR orgs in EN and VI with InfoPopovers, WCAG 2.5.3, and rule-only attribution', () => {
    const scenarios = [
      {
        name: 'VN VND burning',
        data: makeVnBurningOverview(),
        currency: 'VND',
        regime: null,
        expectedSnippet: '5',
      },
      {
        name: 'Global USD US GAAP positive',
        data: makeGlobalPositiveOverview(),
        currency: 'USD',
        regime: 'us_gaap' as const,
        expectedSnippet: 'US GAAP',
      },
      {
        name: 'Global GBP UK GAAP positive',
        data: makeGlobalPositiveOverview(),
        currency: 'GBP',
        regime: 'uk_gaap' as const,
        expectedSnippet: 'UK GAAP',
      },
      {
        name: 'Global EUR IFRS SME positive',
        data: makeGlobalPositiveOverview(),
        currency: 'EUR',
        regime: 'ifrs_sme' as const,
        expectedSnippet: 'IFRS',
      },
    ];

    for (const locale of ['en', 'vi'] as const) {
      const prevLocale = activeLocale();
      setActiveLocale(locale);
      try {
        for (const sc of scenarios) {
          const html = renderToStaticMarkup(
            <QueryClientProvider client={state.qc}>
              <I18nProvider>
                <OrgCurrencyProvider currency={sc.currency}>
                  <ExecutiveKpiStrip
                    data={sc.data}
                    slug="demo-org"
                    legalEntityId={ENTITY_A}
                    orgMatchesSlug
                    bookCurrency={sc.currency}
                    activeRegime={sc.regime}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );

          expect(html, `${sc.name} (${locale})`).toContain('data-testid="executive-kpi-strip"');
          expect(html).toContain(`data-currency="${sc.currency}"`);
          expect(html).toContain(sc.expectedSnippet);
          // All 4 InfoPopover triggers present
          const infoTriggers = html.match(/data-slot="info-popover-trigger"/g) ?? [];
          expect(infoTriggers).toHaveLength(4);
          // Deterministic ProposalSurface + CoworkerAttribution with tag="rule"
          expect(html).toContain('data-testid="executive-kpi-rule-brief"');
          expect(html).toContain('data-source-tag="rule"');
          // Mobile touch targets, tabular numbers, focus ring
          expect(html).toContain('min-h-11');
          expect(html).toContain('tabular-nums');
          expect(html).toContain('focus-visible:ring-2');
          // Strict DESIGN.md 1.1 & open-source guardrails
          expect(html).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
          expect(html).not.toMatch(/An\s+Nhân|\bDOS\b/);
          expect(html).not.toContain('NaN');
          expect(html).not.toContain('Infinity');
          // WCAG 2.5.3 verbatim visible-text prefix check
          assertWcagLabelInName(html);
        }
      } finally {
        setActiveLocale(prevLocale);
      }
    }
  });

  it('renders "--" gracefully on zero revenue, zero AP, and sparse history without NaN or Infinity', () => {
    const edgeData: FinanceOverview = {
      ...makeVnBurningOverview(),
      payables: makeFigure('0'),
      months: [
        { month: '2026-01', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-02', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-03', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-04', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-05', revenue: '0', costs: '0', profit: '0' },
        { month: '2026-06', revenue: '0', costs: '1000000', profit: '-1000000' },
      ],
    };

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="VND">
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <ExecutiveKpiStrip
              data={edgeData}
              slug="vn-startup"
              orgMatchesSlug
              bookCurrency="VND"
            />
          </IntlProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="executive-kpi-value-runway">--<');
    expect(html).toContain('data-testid="executive-kpi-value-net-burn">--<');
    expect(html).toContain('data-testid="executive-kpi-value-profit-margin">--<');
    expect(html).toContain('data-testid="executive-kpi-value-quick-liquidity">--<');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
  });

  it('fails closed when orgMatchesSlug is false, exports BOM CSV, and resets local state on [slug, legalEntityId] switch', async () => {
    vi.useFakeTimers();
    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);

    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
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

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return `blob:exec-kpi-${capturedBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      const vnData = makeVnBurningOverview();
      const usdData = makeGlobalPositiveOverview();

      // 1. Mismatched slug fails closed -> nothing rendered, zero leaked figures.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExecutiveKpiStrip
                  data={vnData}
                  slug="tenant-a"
                  legalEntityId={ENTITY_A}
                  orgMatchesSlug={false}
                  bookCurrency="VND"
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="executive-kpi-strip"]')).toBeNull();
      expect(container.textContent).toBe('');

      // 2. Matching Tenant A renders 6M window by default, allows switching to 3M, and downloads UTF-8 BOM CSV.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExecutiveKpiStrip
                  data={vnData}
                  slug="tenant-a"
                  legalEntityId={ENTITY_A}
                  orgMatchesSlug
                  bookCurrency="VND"
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });

      const stripBefore = container.querySelector('[data-testid="executive-kpi-strip"]');
      expect(stripBefore?.getAttribute('data-window-months')).toBe('6');
      expect(container.querySelector('[data-testid="executive-kpi-value-runway"]')?.textContent).toContain('5');

      const btn3m = container.querySelector('[data-testid="executive-kpi-window-3"]');
      expect(btn3m).not.toBeNull();
      await act(async () => {
        clickNode(btn3m!);
      });
      expect(container.querySelector('[data-testid="executive-kpi-strip"]')?.getAttribute('data-window-months')).toBe('3');
      expect(container.querySelector('[data-testid="executive-kpi-value-runway"]')?.textContent).toContain('3');

      const exportBtn = container.querySelector('[data-testid="executive-kpi-export-csv"]');
      expect(exportBtn).not.toBeNull();
      await act(async () => {
        clickNode(exportBtn!);
      });

      expect(downloadedNames).toEqual(['tenant-a-executive-kpi-2026-06-01-to-2026-06-30-3m.csv']);
      expect(capturedBlobs).toHaveLength(1);
      // Verify raw UTF-8 BOM bytes (0xEF 0xBB 0xBF) directly because WHATWG Blob.prototype.text() strips BOM.
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(EXECUTIVE_KPI_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('"VND"');
      expect(csvText).toContain(',-50000000,');
      expect(container.querySelector('[data-testid="executive-kpi-export-status"]')?.textContent).toContain(
        'tenant-a-executive-kpi-2026-06-01-to-2026-06-30-3m.csv',
      );

      // Blob URL revokes cleanly after defer window
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(EXECUTIVE_KPI_CSV_REVOKE_DELAY_MS + 50);
      expect(revokedUrls).toEqual(['blob:exec-kpi-1']);

      // 3. Switching legalEntityId / slug synchronously resets window to 6M and clears export confirmation.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExecutiveKpiStrip
                  data={usdData}
                  slug="tenant-b"
                  legalEntityId={ENTITY_B}
                  orgMatchesSlug
                  bookCurrency="USD"
                  activeRegime="us_gaap"
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });

      const stripAfter = container.querySelector('[data-testid="executive-kpi-strip"]');
      expect(stripAfter?.getAttribute('data-window-months')).toBe('6');
      expect(stripAfter?.getAttribute('data-currency')).toBe('USD');
      expect(container.querySelector('[data-testid="executive-kpi-export-status"]')?.textContent).toBe('');
      expect(container.querySelector('[data-testid="executive-kpi-value-runway"]')?.textContent).toBe('Net profit (P&L)');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe('Executive KPI i18n parity & copy guardrails (#12739)', () => {
  it('maintains 1:1 EN/VI key parity, identical ICU placeholders, zero em dashes, and zero literal coworker names', () => {
    const enBlock = en.financeOverview.executiveKpi;
    const viBlock = viMessages.financeOverview.executiveKpi;

    expect(collectKeyPaths(enBlock)).toEqual(collectKeyPaths(viBlock));
    expect(collectPlaceholders(enBlock)).toEqual(collectPlaceholders(viBlock));

    const allStrings = [...collectValues(enBlock), ...collectValues(viBlock)];
    for (const text of allStrings) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly|Dy|Uy|Hy)(?![\p{L}\p{N}_])/u);
      expect(text).not.toMatch(/An\s+Nhân|\bDOS\b/i);
    }
  });
});
