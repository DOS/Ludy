// SPDX-License-Identifier: AGPL-3.0-only
// Unit and UI tests for the 90-day Interactive Scenario Cash Flow What-If Simulator (#12642):
// pure decimal.js engine across 0dp (VND/JPY/KRW), 2dp (USD/EUR/GBP/SGD), and 3dp (KWD/BHD) currencies,
// all 5 levers and OPC/SME presets, cash-dip trigger/avoidance deltas, dual-curve CashForecastLine with
// explicit currency formatting, formula-safe RFC 4180 UTF-8 BOM CSV export, WCAG 2.5.3 Label-in-Name
// compliance, 1:1 EN/VI key & ICU placeholder parity, [slug, legalEntityId] reset, and zero-mutation/AI-off safety.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CashForecast } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  DEFAULT_SCENARIO_INPUTS,
  SCENARIO_CSV_UTF8_BOM,
  buildCashForecastScenarioCsv,
  formatScenarioCsvDecimalCell,
  getScenarioPresets,
  isScenarioActive,
  matchActivePresetId,
  parseScenarioAmountInput,
  projectCashForecastScenario,
  sanitizeScenarioCsvCell,
  scenarioCsvFilename,
  scenarioCurrencyMinorUnits,
  type ScenarioCsvLabels,
  type ScenarioInputs,
} from '../src/lib/cash-forecast-scenario.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to ?? '#'}>{children}</a>,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), errorMessage: (e: unknown) => String(e), queryClient: {} };
});

const { CashForecastLine, dualCashLines } = await import('../src/components/cash-forecast-line.tsx');
const { CashForecastScenarioPanel } = await import('../src/components/cash-forecast-scenario-panel.tsx');
const { CashForecastView } = await import('../src/components/cash-forecast-card.tsx');

const day = (n: number): string => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().slice(0, 10);

function makeForecast(overrides: Partial<CashForecast> = {}): CashForecast {
  const series = Array.from({ length: 91 }, (_, i) => ({
    date: day(i),
    balance: '10000000',
  }));
  return {
    legalEntityId: '0192f0aa-1111-7222-8333-944445555777',
    asOf: '2026-12-01',
    openingCash: '10000000',
    empty: false,
    series,
    checkpoints: [
      { days: 30, date: day(30), balance: '10000000', receipts: '9000000', payments: '9000000' },
      { days: 60, date: day(60), balance: '10000000', receipts: '15000000', payments: '15000000' },
      { days: 90, date: day(90), balance: '10000000', receipts: '21000000', payments: '21000000' },
    ],
    low: { date: day(0), balance: '10000000' },
    topItems: [],
    overdueReceiptsNotCounted: '4000000',
    unlinkedReceivablesNotCounted: '0',
    payableTermsDays: 30,
    notIncluded: ['payroll', 'insurance', 'tax', 'rent', 'loans', 'recurring'],
    taxMarkers: [],
    taxEstimates: [],
    includeTaxEstimates: true,
    cashDipAlert: null,
    truncated: false,
    ...overrides,
  };
}

const CSV_LABELS: ScenarioCsvLabels = {
  headers: {
    section: 'Section',
    day: 'Day',
    date: 'Date',
    metric: 'Metric',
    baseline: 'Baseline',
    scenario: 'Scenario',
    delta: 'Delta',
    currency: 'Currency',
    notes: 'Notes',
  },
  sections: {
    summary: 'Summary',
    assumptions: 'Assumptions',
    daily: 'Daily 90-day curve',
  },
  metrics: {
    checkpoint30: '30-day ending balance',
    checkpoint60: '60-day ending balance',
    checkpoint90: '90-day ending balance',
    lowestBalance: 'Lowest 90-day balance',
    cashDip30: '30-day cash-dip shortfall',
    dailyBalance: 'Daily ending balance',
    arShiftDays: 'AR collection shift',
    overdueRecoveryPct: 'Overdue AR recovery',
    newMonthlyExpense: 'New recurring monthly cost',
    oneOffExpense: 'One-off purchase / CapEx',
    inflowsStressPct: 'Expected inflows stress',
  },
  dipStatuses: {
    clear: 'No dip',
    avoided: 'Dip avoided',
    triggered: 'Dip triggered',
    persists: 'Dip remains',
  },
  daysUnit: (d) => `${d} days`,
  dayOffsetLabel: (d) => `Day ${d}`,
  percentUnit: (p) => `${p}%`,
  lowestDateNote: (b, s) => `Baseline low: ${b}; Scenario low: ${s}`,
  overdueRecoveryNote: (d, a) => `Day ${d}: ${a}`,
  recurringStartNote: (d) => `Starts day ${d}`,
  oneOffDayNote: (d) => `Day ${d}`,
  inflowTimingNote: 'Timing approximation across daily series.',
  truncatedWarning: 'Truncated',
};

afterEach(() => {
  setActiveLocale('vi');
});

function flattenKeys(value: unknown, prefix = ''): string[] {
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? flattenKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)) {
    names.add(match[1]!);
  }
  return [...names].sort();
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

describe('cash-forecast-scenario pure decimal.js engine (#12642)', () => {
  it('resolves ISO 4217 minor units for 0dp (VND/JPY/KRW), 2dp (USD/EUR/GBP/SGD), and 3dp (KWD/BHD)', () => {
    expect(scenarioCurrencyMinorUnits('VND')).toBe(0);
    expect(scenarioCurrencyMinorUnits('JPY')).toBe(0);
    expect(scenarioCurrencyMinorUnits('KRW')).toBe(0);
    expect(scenarioCurrencyMinorUnits('USD')).toBe(2);
    expect(scenarioCurrencyMinorUnits('EUR')).toBe(2);
    expect(scenarioCurrencyMinorUnits('GBP')).toBe(2);
    expect(scenarioCurrencyMinorUnits('SGD')).toBe(2);
    expect(scenarioCurrencyMinorUnits('KWD')).toBe(3);
    expect(scenarioCurrencyMinorUnits('BHD')).toBe(3);
  });

  it('returns exact baseline identity when all levers are neutral', () => {
    const forecast = makeForecast();
    const res = projectCashForecastScenario(forecast, { ...DEFAULT_SCENARIO_INPUTS }, 'VND');
    expect(res.active).toBe(false);
    expect(res.low).toEqual({ date: day(0), balance: '10000000' });
    expect(res.lowDelta).toBe('0');
    expect(res.totalDelta90).toBe('0');
    expect(res.cashDip.status).toBe('clear');
    for (const cp of res.checkpoints) {
      expect(cp.delta).toBe('0');
      expect(cp.scenarioBalance).toBe(cp.baselineBalance);
    }
  });

  it('models AR collection delay (+15d) and speedup (-10d) deterministically without float drift', () => {
    const forecast = makeForecast();
    // Window 1 (days 1..30) = 9,000,000 => 300,000/day; Window 2 (31..60) = 6,000,000 => 200,000/day; Window 3 (61..90) = 6,000,000 => 200,000/day.
    const delayed = projectCashForecastScenario(forecast, { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 }, 'VND');
    expect(delayed.active).toBe(true);
    // 15 days of window 1 (4.5M) slip past day 30
    expect(delayed.checkpoints[0]!.delta).toBe('-4500000');
    // 15 days of window 2 (3M) slip past day 60
    expect(delayed.checkpoints[1]!.delta).toBe('-3000000');
    // 15 days of window 3 (3M) slip past day 90
    expect(delayed.checkpoints[2]!.delta).toBe('-3000000');

    const faster = projectCashForecastScenario(forecast, { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: -10 }, 'VND');
    expect(faster.active).toBe(true);
    // 10 days of window 2 (2M) pull forward into day 30
    expect(faster.checkpoints[0]!.delta).toBe('2000000');
    // 10 days of window 3 (2M) pull forward into day 60
    expect(faster.checkpoints[1]!.delta).toBe('2000000');
    // All 90 days still arrive within 90 days
    expect(faster.checkpoints[2]!.delta).toBe('0');

    // Small bucket totals (15 VND and 0.15 USD over 30 days) must never create negative daily inflows under ROUND_DOWN allocation.
    const tinyVnd = makeForecast({
      checkpoints: [
        { days: 30, date: day(30), balance: '10000000', receipts: '15', payments: '15' },
        { days: 60, date: day(60), balance: '10000000', receipts: '15', payments: '15' },
        { days: 90, date: day(90), balance: '10000000', receipts: '15', payments: '15' },
      ],
    });
    const tinyDelayed = projectCashForecastScenario(tinyVnd, { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 }, 'VND');
    expect(money(tinyDelayed.checkpoints[0]!.delta).lessThanOrEqualTo(0)).toBe(true);

    // Non-flat series with a net-negative day (day 5) and positive jump day (day 20) allocates proportionally to positive jumps.
    const nonFlatSeries = Array.from({ length: 91 }, (_, i) => ({
      date: day(i),
      balance: i < 5 ? '10000000' : i < 20 ? '5000000' : '55000000',
    }));
    const nonFlat = makeForecast({
      series: nonFlatSeries,
      checkpoints: [
        { days: 30, date: day(30), balance: '55000000', receipts: '50000000', payments: '5000000' },
        { days: 60, date: day(60), balance: '55000000', receipts: '50000000', payments: '5000000' },
        { days: 90, date: day(90), balance: '55000000', receipts: '50000000', payments: '5000000' },
      ],
      low: { date: day(5), balance: '5000000' },
    });
    const nonFlatDelayed = projectCashForecastScenario(nonFlat, { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 }, 'VND');
    // Day 20 inflow (50M) shifts to day 35, so day 30 drops by 50M and recovers by day 60.
    expect(nonFlatDelayed.checkpoints[0]!.delta).toBe('-50000000');
    expect(nonFlatDelayed.checkpoints[1]!.delta).toBe('0');

    // Masked same-day receipt/payment offset: 1M net jump on day 1 plus 100M in / 100M out on day 20 (total receipts 101M).
    // Day 1 must be capped at its 1M observed jump + uniform residual share (never absorbing all 101M into a -90M day-1 cliff).
    const maskedSeries = Array.from({ length: 91 }, (_, i) => ({
      date: day(i),
      balance: i === 0 ? '10000000' : '11000000',
    }));
    const masked = makeForecast({
      openingCash: '10000000',
      series: maskedSeries,
      checkpoints: [
        { days: 30, date: day(30), balance: '11000000', receipts: '101000000', payments: '100000000' },
        { days: 60, date: day(60), balance: '11000000', receipts: '101000000', payments: '100000000' },
        { days: 90, date: day(90), balance: '11000000', receipts: '101000000', payments: '100000000' },
      ],
      low: { date: day(0), balance: '10000000' },
    });
    const maskedDelayed = projectCashForecastScenario(masked, { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 }, 'VND');
    // Day 1 remains positive (11M - 1M observed - 3,333,333 residual = 6,666,667), and day 30 reflects ~50M masked inflows slipping past day 30.
    expect(money(maskedDelayed.series[1]!.balance).greaterThan(0)).toBe(true);
    expect(money(maskedDelayed.checkpoints[0]!.delta).lessThan('-49000000')).toBe(true);
  });

  it('models overdue AR recovery %, new recurring monthly cost, one-off CapEx, and inflows stress % in VND, USD (2dp), and KWD (3dp)', () => {
    // 1. VND (0dp): overdue 50% (+2M on day 14), monthly cost 1M starting day 15 (days 15, 45, 75 = -3M), one-off 500k on day 10
    const vndForecast = makeForecast();
    const vnd = projectCashForecastScenario(
      vndForecast,
      {
        arShiftDays: 0,
        overdueRecoveryPct: 50,
        newMonthlyExpenseAmount: '1000000',
        newMonthlyExpenseStartDay: 15,
        oneOffExpenseAmount: '500000',
        oneOffExpenseDay: 10,
        inflowsStressPct: 0,
      },
      'VND',
    );
    expect(vnd.overdueRecoveredAmount).toBe('2000000');
    // By day 30: +2M (day 14) - 0.5M (day 10) - 1M (day 15) = +500,000
    expect(vnd.checkpoints[0]!.delta).toBe('500000');
    // By day 60: +500k - 1M (day 45) = -500,000
    expect(vnd.checkpoints[1]!.delta).toBe('-500000');
    // By day 90: -500k - 1M (day 75) = -1,500,000
    expect(vnd.checkpoints[2]!.delta).toBe('-1500000');

    // 2. USD (2dp): classic float trap (0.10 + 0.20 = 0.30, never 0.30000000000000004)
    const usdForecast = makeForecast({
      openingCash: '1000.00',
      series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: '1000.00' })),
      checkpoints: [
        { days: 30, date: day(30), balance: '1000.00', receipts: '300.00', payments: '300.00' },
        { days: 60, date: day(60), balance: '1000.00', receipts: '600.00', payments: '600.00' },
        { days: 90, date: day(90), balance: '1000.00', receipts: '900.00', payments: '900.00' },
      ],
      low: { date: day(0), balance: '1000.00' },
      overdueReceiptsNotCounted: '100.50',
    });
    const usd = projectCashForecastScenario(
      usdForecast,
      {
        arShiftDays: 0,
        overdueRecoveryPct: 50,
        newMonthlyExpenseAmount: '0.10',
        newMonthlyExpenseStartDay: 15,
        oneOffExpenseAmount: '0.20',
        oneOffExpenseDay: 10,
        inflowsStressPct: -10,
      },
      'USD',
    );
    expect(usd.minorUnits).toBe(2);
    expect(usd.overdueRecoveredAmount).toBe('50.25');
    // By day 30: +50.25 (overdue) - 0.20 (one-off) - 0.10 (monthly day 15) - 30.00 (-10% of 300) = +19.95
    expect(usd.checkpoints[0]!.delta).toBe('19.95');
    expect(usd.checkpoints[0]!.scenarioBalance).toBe('1019.95');
    // By day 90: +50.25 - 0.20 - 0.30 (days 15, 45, 75) - 90.00 (-10% of 900) = -40.25
    expect(usd.checkpoints[2]!.delta).toBe('-40.25');
    expect(usd.checkpoints[2]!.scenarioBalance).toBe('959.75');

    // Non-divisible USD total (100.00 over 30 days) with -5% stress must stay exact (-5.00, not -5.10 from per-day rounding drift).
    const nonDivisibleUsd = makeForecast({
      openingCash: '100.00',
      series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: '100.00' })),
      checkpoints: [
        { days: 30, date: day(30), balance: '100.00', receipts: '100.00', payments: '100.00' },
        { days: 60, date: day(60), balance: '100.00', receipts: '200.00', payments: '200.00' },
        { days: 90, date: day(90), balance: '100.00', receipts: '300.00', payments: '300.00' },
      ],
      low: { date: day(0), balance: '100.00' },
      overdueReceiptsNotCounted: '0.00',
    });
    const stressedUsd = projectCashForecastScenario(
      nonDivisibleUsd,
      { ...DEFAULT_SCENARIO_INPUTS, inflowsStressPct: -5 },
      'USD',
    );
    expect(stressedUsd.checkpoints[0]!.delta).toBe('-5.00');
    expect(stressedUsd.checkpoints[0]!.scenarioBalance).toBe('95.00');
    expect(stressedUsd.checkpoints[1]!.delta).toBe('-10.00');
    expect(stressedUsd.checkpoints[2]!.delta).toBe('-15.00');

    // 3. KWD (3dp): exact 3-decimal arithmetic
    const kwdForecast = makeForecast({
      openingCash: '500.000',
      series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: '500.000' })),
      checkpoints: [
        { days: 30, date: day(30), balance: '500.000', receipts: '30.000', payments: '30.000' },
        { days: 60, date: day(60), balance: '500.000', receipts: '60.000', payments: '60.000' },
        { days: 90, date: day(90), balance: '500.000', receipts: '90.000', payments: '90.000' },
      ],
      low: { date: day(0), balance: '500.000' },
      overdueReceiptsNotCounted: '10.005',
    });
    const kwd = projectCashForecastScenario(
      kwdForecast,
      {
        arShiftDays: 0,
        overdueRecoveryPct: 50,
        newMonthlyExpenseAmount: '0.001',
        newMonthlyExpenseStartDay: 15,
        oneOffExpenseAmount: '0.002',
        oneOffExpenseDay: 5,
        inflowsStressPct: 0,
      },
      'KWD',
    );
    expect(kwd.minorUnits).toBe(3);
    // 10.005 * 50% = 5.0025 -> ROUND_HALF_UP to 3dp = 5.003
    expect(kwd.overdueRecoveredAmount).toBe('5.003');
    // Day 30: +5.003 - 0.002 - 0.001 = +5.000
    expect(kwd.checkpoints[0]!.delta).toBe('5.000');
    expect(kwd.checkpoints[0]!.scenarioBalance).toBe('505.000');
    // Day 90: +5.003 - 0.002 - 0.003 = +4.998
    expect(kwd.checkpoints[2]!.delta).toBe('4.998');
  });

  it('detects all 4 cash-dip transitions: clear, avoided, triggered, and persists', () => {
    // 1. Triggered: baseline clear (+10M), scenario adds 15M CapEx on day 10 -> -5M shortfall on day 10
    const clearBase = makeForecast();
    const triggered = projectCashForecastScenario(
      clearBase,
      { ...DEFAULT_SCENARIO_INPUTS, oneOffExpenseAmount: '15000000', oneOffExpenseDay: 10 },
      'VND',
    );
    expect(triggered.cashDip.status).toBe('triggered');
    expect(triggered.cashDip.scenarioDipDate).toBe(day(10));
    expect(triggered.cashDip.scenarioShortfall).toBe('5000000');
    expect(triggered.cashDip.shortfallDelta).toBe('5000000');

    // 2. Avoided: baseline dips to -2M on day 20, recovering 100% of 4M overdue AR on day 14 lifts day 20 to +2M
    const dipSeries = Array.from({ length: 91 }, (_, i) => ({
      date: day(i),
      balance: i >= 20 && i <= 25 ? '-2000000' : '5000000',
    }));
    const dipBase = makeForecast({
      series: dipSeries,
      low: { date: day(20), balance: '-2000000' },
      cashDipAlert: {
        date: day(20),
        projectedBalance: '-2000000',
        shortfall: '2000000',
        obligations: { payroll: '0', tax: '0', total: '0' },
        actionLinks: ['overdue_ar'],
      },
    });
    const avoided = projectCashForecastScenario(
      dipBase,
      { ...DEFAULT_SCENARIO_INPUTS, overdueRecoveryPct: 100 },
      'VND',
    );
    expect(avoided.cashDip.status).toBe('avoided');
    expect(avoided.cashDip.scenarioShortfall).toBe('0');
    expect(avoided.cashDip.shortfallDelta).toBe('-2000000');

    // 3. Persists: baseline dips -2M, recovering only 25% of 4M (+1M) reduces shortfall to 1M (delta -1M)
    const persists = projectCashForecastScenario(
      dipBase,
      { ...DEFAULT_SCENARIO_INPUTS, overdueRecoveryPct: 25 },
      'VND',
    );
    expect(persists.cashDip.status).toBe('persists');
    expect(persists.cashDip.scenarioShortfall).toBe('1000000');
    expect(persists.cashDip.shortfallDelta).toBe('-1000000');

    // 4. Empty series with existing cashDipAlert must not falsely report 'avoided'.
    const emptySeriesDip = projectCashForecastScenario(
      { ...dipBase, series: [] },
      { ...DEFAULT_SCENARIO_INPUTS },
      'VND',
    );
    expect(emptySeriesDip.cashDip.status).toBe('persists');
    expect(emptySeriesDip.cashDip.scenarioShortfall).toBe('2000000');
  });

  it('validates money inputs strictly by currency minor units and rejects invalid formats cleanly', () => {
    expect(parseScenarioAmountInput('', 0)).toMatchObject({ valid: true, canonical: '0' });
    expect(parseScenarioAmountInput('15000000', 0)).toMatchObject({ valid: true, canonical: '15000000' });
    expect(parseScenarioAmountInput('15.5', 0)).toEqual({ valid: false, reason: 'too_many_decimals' });
    expect(parseScenarioAmountInput('-100', 2)).toEqual({ valid: false, reason: 'negative' });
    expect(parseScenarioAmountInput('12.345', 2)).toEqual({ valid: false, reason: 'too_many_decimals' });
    expect(parseScenarioAmountInput('12,34', 2)).toMatchObject({ valid: true, canonical: '12.34' });
    expect(parseScenarioAmountInput('12.345', 3)).toMatchObject({ valid: true, canonical: '12.345' });
    // Reject ambiguous 3-digit comma grouping in 3dp currencies (e.g. KWD "1,500" must not silently become 1.500).
    expect(parseScenarioAmountInput('1,500', 3)).toEqual({ valid: false, reason: 'invalid_format' });
    expect(parseScenarioAmountInput('1,50', 3)).toMatchObject({ valid: true, canonical: '1.500' });
    expect(parseScenarioAmountInput('12.3456', 3)).toEqual({ valid: false, reason: 'too_many_decimals' });
    expect(parseScenarioAmountInput('1e5', 2)).toEqual({ valid: false, reason: 'invalid_format' });
    expect(parseScenarioAmountInput('9'.repeat(16), 0)).toEqual({ valid: false, reason: 'too_large' });
  });

  it('builds currency-aware OPC/SME presets and matches active preset cleanly', () => {
    const vndPresets = getScenarioPresets('VND');
    const usdPresets = getScenarioPresets('USD');
    const kwdPresets = getScenarioPresets('KWD');
    expect(vndPresets).toHaveLength(4);
    expect(vndPresets.find((p) => p.id === 'new_hire')?.inputs.newMonthlyExpenseAmount).toBe('15000000');
    expect(usdPresets.find((p) => p.id === 'new_hire')?.inputs.newMonthlyExpenseAmount).toBe('3000.00');
    expect(kwdPresets.find((p) => p.id === 'new_hire')?.inputs.newMonthlyExpenseAmount).toBe('800.000');
    expect(matchActivePresetId(vndPresets[0]!.inputs, vndPresets)).toBe('ar_delay_15');
    expect(matchActivePresetId(DEFAULT_SCENARIO_INPUTS, vndPresets)).toBeNull();
    expect(isScenarioActive(DEFAULT_SCENARIO_INPUTS, 'VND')).toBe(false);
    expect(isScenarioActive(vndPresets[0]!.inputs, 'VND')).toBe(true);
  });
});

describe('formula-safe RFC 4180 UTF-8 BOM CSV export (#12642)', () => {
  it('neutralizes =, +, -, @, control chars, leading whitespace, and invisible Unicode prefixes', () => {
    expect(sanitizeScenarioCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeScenarioCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeScenarioCsvCell('-cmd|"/C calc"!A0')).toBe('"\'-cmd|""/C calc""!A0"');
    expect(sanitizeScenarioCsvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
    expect(sanitizeScenarioCsvCell('   =1+1')).toBe("'   =1+1");
    expect(sanitizeScenarioCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeScenarioCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(sanitizeScenarioCsvCell('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(sanitizeScenarioCsvCell('\uFEFF+1+1')).toBe("'\uFEFF+1+1");
    expect(sanitizeScenarioCsvCell('Plain label')).toBe('Plain label');
    expect(sanitizeScenarioCsvCell('Label, with "quotes"')).toBe('"Label, with ""quotes"""');

    // Canonical signed decimals remain numeric while injected strings get neutralized
    expect(formatScenarioCsvDecimalCell('-1500000')).toBe('-1500000');
    expect(formatScenarioCsvDecimalCell('-0.00')).toBe('0.00');
    expect(formatScenarioCsvDecimalCell('1019.95')).toBe('1019.95');
    expect(formatScenarioCsvDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatScenarioCsvDecimalCell('+1500')).toBe("'+1500");
    expect(formatScenarioCsvDecimalCell('\u200B-100')).toBe("'\u200B-100");
  });

  it('produces UTF-8 BOM CRLF RFC 4180 CSV with summary, assumptions, and all 91 daily rows + sanitized filenames', () => {
    const forecast = makeForecast();
    const inputs: ScenarioInputs = { ...DEFAULT_SCENARIO_INPUTS, oneOffExpenseAmount: '2500000', oneOffExpenseDay: 10 };
    const projection = projectCashForecastScenario(forecast, inputs, 'VND');
    const csv = buildCashForecastScenarioCsv(forecast, inputs, projection, CSV_LABELS);
    expect(csv.startsWith(SCENARIO_CSV_UTF8_BOM)).toBe(true);
    const body = csv.slice(1);
    const lines = body.split('\r\n');
    // 1 header + 5 summary rows + 5 assumption rows + 91 daily rows = 102 lines
    expect(lines).toHaveLength(102);
    expect(lines[0]).toBe('Section,Day,Date,Metric,Baseline,Scenario,Delta,Currency,Notes');
    expect(lines[1]).toContain('30-day ending balance,10000000,7500000,-2500000,VND');
    // Assumption rows pair future day offsets with their actual calendar dates, not asOf.
    expect(csv).toContain(`Assumptions,14,${day(14)},Overdue AR recovery`);
    expect(csv).toContain(`Assumptions,10,${day(10)},One-off purchase / CapEx`);

    expect(scenarioCsvFilename('2026-12-01', 'Công ty ../../Acme!')).toBe(
      'cong-ty-acme-cash-forecast-scenario-2026-12-01.csv',
    );
    expect(scenarioCsvFilename('2026-12-01')).toBe('cash-forecast-scenario-2026-12-01.csv');
  });
});

describe('dual-curve CashForecastLine & CashForecastScenarioPanel UI/a11y (#12642)', () => {
  it('computes unified decimal.js y-scale across baseline and scenario curves and formats explicit currency', () => {
    const usdForecast = makeForecast({
      openingCash: '1000.00',
      series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: i === 10 ? '500.00' : '1000.00' })),
      checkpoints: [
        { days: 30, date: day(30), balance: '1000.00', receipts: '300.00', payments: '300.00' },
        { days: 60, date: day(60), balance: '1000.00', receipts: '600.00', payments: '600.00' },
        { days: 90, date: day(90), balance: '1000.00', receipts: '900.00', payments: '900.00' },
      ],
      low: { date: day(10), balance: '500.00' },
    });
    const projection = projectCashForecastScenario(
      usdForecast,
      { ...DEFAULT_SCENARIO_INPUTS, oneOffExpenseAmount: '700.00', oneOffExpenseDay: 10 },
      'USD',
    );
    const dual = dualCashLines(usdForecast.series, usdForecast.low.date, projection.series, projection.low.date);
    expect(dual).not.toBeNull();
    expect(dual!.scenario).not.toBeNull();
    // Unified scale spans -200.00 .. 1000.00, so zero line crosses inside the box
    expect(dual!.zeroY).not.toBeNull();
    expect(dual!.scenario!.low.y).toBe(94);
    expect(dual!.baseline.low.y).toBeLessThan(94);

    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <OrgCurrencyProvider currency="VND">
          <CashForecastLine
            data={usdForecast}
            currency="USD"
            scenarioSeries={projection.series}
            scenarioLow={projection.low}
          />
        </OrgCurrencyProvider>
      </I18nProvider>,
    );
    expect(html.match(/<polyline/g)).toHaveLength(2);
    expect(html).toContain('data-testid="cash-forecast-scenario-line"');
    expect(html).toContain('stroke-dasharray="5 3"');
    expect(html).toContain('data-testid="cash-forecast-chart-legend"');
    expect(html).toContain('data-testid="cash-forecast-scenario-low-marker"');
    // Explicit USD currency overrides OrgCurrencyProvider default VND (en-GB formats USD as US$500.00 / -US$200.00)
    expect(html).toContain(formatMoney('500.00', 'en', 'USD'));
    expect(html).toContain(formatMoney('-200.00', 'en', 'USD'));
    expect(html).not.toContain('₫');
  });

  it('renders open CashForecastScenarioPanel in EN and VI with >=44px touch targets, WCAG 2.5.3 Label-in-Name, disabled CSV on invalid amount, and zero coworker chat controls', () => {
    const forecast = makeForecast();
    const activeInputs: ScenarioInputs = { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 };
    const projection = projectCashForecastScenario(forecast, activeInputs, 'VND');

    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      const html = renderToStaticMarkup(
        <I18nProvider>
          <CashForecastScenarioPanel
            data={forecast}
            currency="VND"
            orgSlug="acme"
            inputs={activeInputs}
            projection={projection}
            active={true}
            defaultOpen={true}
            onChangeInputs={() => undefined}
            onReset={() => undefined}
          />
        </I18nProvider>,
      );
      expect(html).toContain('data-testid="cash-forecast-scenario-panel"');
      expect(html).toContain('data-testid="cash-forecast-scenario-presets"');
      expect(html).toContain('data-testid="cash-forecast-scenario-kpis"');
      expect(html).toContain('data-testid="cash-forecast-scenario-table"');
      expect(html).toContain('data-testid="cash-forecast-scenario-zero-mutation-note"');
      expect(html).toContain('data-testid="cash-forecast-scenario-timing-note"');
      expect(html).toContain('data-testid="cash-forecast-scenario-ai-baseline-note"');
      expect(html).toContain('min-h-11');
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);

      // WCAG 2.5.3 Label-in-Name: every <button> with aria-label must start verbatim with its visible text.
      const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
      for (const match of html.matchAll(buttonRe)) {
        const attrs = match[1] ?? '';
        const visibleText = stripTags(match[2] ?? '');
        const ariaMatch = /\baria-label="([^"]+)"/.exec(attrs);
        if (ariaMatch && visibleText) {
          expect(ariaMatch[1]!.startsWith(visibleText), `${locale} button aria-label "${ariaMatch[1]}" vs "${visibleText}"`).toBe(true);
        }
      }
    }

    // Invalid amount disables CSV export so broken inputs are never silently exported as 0.
    setActiveLocale('en');
    const invalidInputs: ScenarioInputs = { ...DEFAULT_SCENARIO_INPUTS, oneOffExpenseAmount: '12.5' };
    const invalidHtml = renderToStaticMarkup(
      <I18nProvider>
        <CashForecastScenarioPanel
          data={forecast}
          currency="VND"
          orgSlug="acme"
          inputs={invalidInputs}
          projection={projectCashForecastScenario(forecast, invalidInputs, 'VND')}
          active={false}
          defaultOpen={true}
          onChangeInputs={() => undefined}
          onReset={() => undefined}
        />
      </I18nProvider>,
    );
    expect(invalidHtml).toMatch(/disabled=""[^>]*data-testid="cash-forecast-scenario-export-csv"|data-testid="cash-forecast-scenario-export-csv"[^>]*disabled/);
  });

  it('maintains 1:1 EN/VI i18n key & ICU placeholder parity, zero em dashes, zero DB mutations, and [slug, legalEntityId] reset guard', () => {
    const enKeys = flattenKeys(en.financeCashForecast.scenario).sort();
    const viKeys = flattenKeys(viMessages.financeCashForecast.scenario).sort();
    expect(viKeys).toEqual(enKeys);

    const getByPath = (obj: unknown, path: string): string =>
      path.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown>)[part], obj) as string;

    for (const key of enKeys) {
      const enVal = getByPath(en.financeCashForecast.scenario, key);
      const viVal = getByPath(viMessages.financeCashForecast.scenario, key);
      expect(extractPlaceholders(viVal), `placeholder parity for ${key}`).toEqual(extractPlaceholders(enVal));
      expect(enVal, `no em dash in en.${key}`).not.toContain('\u2014');
      expect(viVal, `no em dash in vi.${key}`).not.toContain('\u2014');
    }

    // Verify source files carry SPDX line 1, zero em dashes, zero DB mutations, and fail-closed orgMatchesSlug + [slug, legalEntityId] reset.
    const here = dirname(fileURLToPath(import.meta.url));
    const engineSrc = readFileSync(resolve(here, '../src/lib/cash-forecast-scenario.ts'), 'utf8');
    const panelSrc = readFileSync(resolve(here, '../src/components/cash-forecast-scenario-panel.tsx'), 'utf8');
    const lineSrc = readFileSync(resolve(here, '../src/components/cash-forecast-line.tsx'), 'utf8');
    const cardSrc = readFileSync(resolve(here, '../src/components/cash-forecast-card.tsx'), 'utf8');

    for (const [name, src] of [
      ['cash-forecast-scenario.ts', engineSrc],
      ['cash-forecast-scenario-panel.tsx', panelSrc],
      ['cash-forecast-line.tsx', lineSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, `${name} zero em dash`).not.toContain('\u2014');
      expect(src, `${name} zero coworker chat`).not.toMatch(/Hỏi Ly|Ask Ly/i);
    }

    expect(engineSrc).not.toContain('useMutation');
    expect(panelSrc).not.toContain('useMutation');
    expect(panelSrc).not.toContain('orpc.');
    expect(cardSrc).toContain('const cardScenarioScopeKey = `${slug ?? \'\'}:${legalEntityId ?? \'\'}`;');
    expect(cardSrc).toContain('const scenarioScopeKey = `${slug ?? \'\'}:${data.legalEntityId}`;');
    expect(cardSrc).toContain('orgSlug={orgMatchesSlug ? slug : undefined}');

    // Verify controlled scenario state survives CashForecastView remounting (e.g., when CashForecastCard toggles tax/project inflows).
    setActiveLocale('en');
    const qcControlled = new QueryClient();
    const preservedInputs: ScenarioInputs = { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 };
    const controlledHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcControlled}>
        <I18nProvider>
          <OrgCurrencyProvider currency="VND">
            <CashForecastView
              data={makeForecast()}
              slug="acme"
              scenarioInputs={preservedInputs}
              scenarioOpen={true}
            />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(controlledHtml).toContain('data-testid="cash-forecast-scenario-line"');
    expect(controlledHtml).toContain('data-testid="cash-forecast-scenario-kpis"');
    expect(controlledHtml).toContain('value="15"');

    // Render CashForecastView with AI off and mismatched slug to verify fail-closed behavior
    setActiveLocale('en');
    const qc = new QueryClient();
    qc.setQueryData(['org', 'get'], { slug: 'other-org', baseCurrency: 'USD', role: 'owner' });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="VND">
            <CashForecastView data={makeForecast()} slug="acme" />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="cash-forecast-scenario-panel"');
    // Stale other-org USD baseCurrency must not leak when orgMatchesSlug is false
    expect(html).not.toContain('US$');
    expect(html).toContain('₫');
  });
});
