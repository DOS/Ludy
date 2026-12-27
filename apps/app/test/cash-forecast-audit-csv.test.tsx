// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted UI tests for Wave 23-5 (#12833):
// - Pure formula-safe UTF-8 BOM RFC 4180 CRLF Baseline 90-Day Runway Audit CSV builder
//   (7/14/30/60/90-day checkpoints, opening cash, recurring expenses, payroll/insurance,
//   VN tax estimates & tax markers, entered forecast items, and basis/caveats)
// - Exact decimal.js entered-items inflow/outflow/net summary across 0dp/2dp/3dp currencies
//   and All/Inflow/Outflow direction filtering
// - Fail-closed orgMatchesSlug query & role guards on CashForecastCard and CashForecastItems
// - Synchronous [slug, legalEntityId] reset of toggles, CSV status, direction filter, and open dialogs
// - WCAG 2.5.3 Label-in-Name in EN & VI, >=44px (min-h-11) touch targets, 1:1 EN/VI i18n parity,
//   AI-off parity, zero coworker chat controls, zero DOS/An Nhan branding, and VN zero-regression.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CashForecast, CashForecastItemView } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  BASELINE_RUNWAY_CHECKPOINT_DAYS,
  CASH_FORECAST_CSV_REVOKE_DELAY_MS,
  CASH_FORECAST_CSV_UTF8_BOM,
  baselineRunwayCsvFilename,
  buildCashForecastBaselineCsv,
  cashForecastCurrencyMinorUnits,
  cashForecastNetTone,
  extractBaselineRunwayCheckpoints,
  filterCashForecastItemsByDirection,
  formatCashForecastCsvDecimalCell,
  neutralizeCashForecastCsvFormula,
  normalizeCashForecastCurrency,
  sanitizeCashForecastCsvCell,
  sanitizeCashForecastCsvFilename,
  summarizeCashForecastItems,
  type BaselineRunwayCsvLabels,
} from '../src/lib/cash-forecast-csv.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const ENTITY_A = '0195f000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195f000-0000-7000-8000-0000000000b2';
const TEMPLATE_UUID = '0195f000-1111-7000-8000-000000000101';
const ITEM_UUID_IN = '0195f000-2222-7000-8000-000000000201';
const ITEM_UUID_OUT_1 = '0195f000-2222-7000-8000-000000000202';
const ITEM_UUID_OUT_2 = '0195f000-2222-7000-8000-000000000203';

const day = (n: number): string => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().slice(0, 10);

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: null as {
    slug?: string;
    role?: 'owner' | 'admin' | 'member' | 'viewer';
    localizationPack?: 'vn' | 'global';
    baseCurrency?: string;
  } | null,
  projectsAppEnabled: true,
  forecast: null as CashForecast | null,
  items: [] as CashForecastItemView[],
  itemsError: null as Error | null,
  calledEndpoints: [] as string[],
  forecastInputs: [] as unknown[],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    hash,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    hash?: string;
    className?: string;
    'data-testid'?: string;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, encodeURIComponent(v));
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} data-testid={testId}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useProjectsAppEnabled: (enabled: boolean) => enabled && state.projectsAppEnabled,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext } = await import('react');
  const DialogOpenContext = createContext(false);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      h(DialogOpenContext.Provider, { value: Boolean(open) }, children),
    DialogTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('span', null, children),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const open = useContext(DialogOpenContext);
      return open ? h('div', { role: 'dialog', 'data-testid': rest['data-testid'] ?? 'item-dialog' }, children) : null;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('button', { type: 'button' }, children),
  };
});

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    open,
    title,
    confirm,
    onConfirm,
  }: {
    open?: boolean;
    title: string;
    confirm: string;
    onConfirm: () => void;
  }) =>
    open ? (
      <div role="alertdialog" data-testid="cash-forecast-remove-confirm">
        <p>{title}</p>
        <button type="button" onClick={onConfirm} data-testid="cash-forecast-remove-confirm-btn">
          {confirm}
        </button>
      </div>
    ) : null,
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
              if (joined === 'org.get') return state.org;
              if (joined === 'financeCashForecast.get') {
                state.forecastInputs.push(opts?.input);
                if (!state.forecast) return null;
                const inp = (opts?.input ?? {}) as {
                  legalEntityId?: string;
                  includeTaxEstimates?: boolean;
                  includeProjectInflows?: boolean;
                };
                return {
                  ...state.forecast,
                  legalEntityId: inp.legalEntityId ?? state.forecast.legalEntityId,
                  includeTaxEstimates: inp.includeTaxEstimates ?? state.forecast.includeTaxEstimates,
                  includeProjectInflows: inp.includeProjectInflows ?? false,
                };
              }
              if (joined === 'financeCashForecast.items') {
                if (state.itemsError) throw state.itemsError;
                const inp = (opts?.input ?? {}) as { legalEntityId?: string };
                return {
                  legalEntityId: inp.legalEntityId ?? ENTITY_A,
                  asOf: '2026-12-01',
                  items: state.items,
                  limit: 100,
                };
              }
              if (joined === 'financeCashForecast.explain') {
                return { ai: 'off', text: null };
              }
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') return async () => null;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Bootstrap React DOM client under scoped fake DOM before importing mounted components.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CashForecastCard, CashForecastView } = await import('../src/components/cash-forecast-card.tsx');
const { CashForecastItems } = await import('../src/components/cash-forecast-items.tsx');

function makeForecast(overrides: Partial<CashForecast> = {}): CashForecast {
  const series = Array.from({ length: 91 }, (_, i) => {
    if (i === 7) return { date: day(7), balance: '8500000' };
    if (i === 14) return { date: day(14), balance: '6200000' };
    if (i === 18) return { date: day(18), balance: '-1500000' };
    if (i === 30) return { date: day(30), balance: '4000000' };
    if (i === 60) return { date: day(60), balance: '6500000' };
    if (i === 90) return { date: day(90), balance: '9200000' };
    return { date: day(i), balance: '10000000' };
  });
  return {
    legalEntityId: ENTITY_A,
    asOf: '2026-12-01',
    openingCash: '10000000',
    empty: false,
    series,
    checkpoints: [
      { days: 30, date: day(30), balance: '4000000', receipts: '9000000', payments: '15000000' },
      { days: 60, date: day(60), balance: '6500000', receipts: '16000000', payments: '19500000' },
      { days: 90, date: day(90), balance: '9200000', receipts: '24000000', payments: '24800000' },
    ],
    low: { date: day(18), balance: '-1500000' },
    topItems: [],
    overdueReceiptsNotCounted: '4500000',
    unlinkedReceivablesNotCounted: '1200000',
    payableTermsDays: 30,
    estimatedPayables: true,
    notIncluded: ['rent', 'loans'],
    taxMarkers: [{ obligation: 'vat_return', period: '2026-11', dueDate: '2026-12-20' }],
    taxEstimates: [
      {
        kind: 'vat_payable',
        obligation: 'vat_return',
        period: '2026-11',
        dueDate: '2026-12-21',
        amount: '3200000',
        source: 'derived_tax',
      },
      {
        kind: 'fct_payable',
        obligation: 'fct_withholding',
        period: '2026-12',
        dueDate: '2026-12-24',
        amount: '1100000',
        source: 'derived_tax',
      },
    ],
    includeTaxEstimates: true,
    recurringExpenses: [
      {
        templateId: TEMPLATE_UUID,
        category: 'rent',
        period: '2026-12',
        dueDate: '2026-12-05',
        amount: '15000000',
        source: 'recurring_template',
      },
    ],
    payrollEstimate: {
      baselinePeriod: '2026-11',
      payDayOfMonth: 28,
      monthlyNetPay: '40000000',
      monthlyStatutoryInsurance: '10500000',
      monthlyTotal: '50500000',
      occurrences: [
        {
          period: '2026-12',
          dueDate: '2026-12-28',
          netPayAmount: '40000000',
          statutoryInsuranceAmount: '10500000',
          totalAmount: '50500000',
          source: 'payroll_estimate',
        },
      ],
    },
    cashDipAlert: {
      date: day(18),
      projectedBalance: '-1500000',
      shortfall: '1500000',
      obligations: { payroll: '50500000', tax: '4300000', total: '54800000' },
      actionLinks: ['overdue_ar', 'ap_batch'],
    },
    truncated: false,
    ...overrides,
  };
}

const SAMPLE_ITEMS: CashForecastItemView[] = [
  {
    id: ITEM_UUID_IN,
    legalEntityId: ENTITY_A,
    label: '=SUM(A1:A2) Retainer receipt',
    category: 'other',
    direction: 'in',
    amount: '25000000',
    firstDate: '2026-12-10',
    recurrence: 'monthly',
    endDate: '2027-03-10',
    nextDate: '2026-12-10',
  },
  {
    id: ITEM_UUID_OUT_1,
    legalEntityId: ENTITY_A,
    label: 'Office rent',
    category: 'rent',
    direction: 'out',
    amount: '15000000',
    firstDate: '2026-12-05',
    recurrence: 'monthly',
    endDate: null,
    nextDate: '2026-12-05',
  },
  {
    id: ITEM_UUID_OUT_2,
    legalEntityId: ENTITY_A,
    label: 'Loan installment',
    category: 'loan',
    direction: 'out',
    amount: '5500000',
    firstDate: '2026-12-15',
    recurrence: 'once',
    endDate: null,
    nextDate: '2026-12-15',
  },
];

const TEST_LABELS: BaselineRunwayCsvLabels = {
  headers: {
    section: 'Section',
    item: 'Line item',
    category: 'Category',
    direction: 'Direction',
    date: 'Date',
    period: 'Period / Horizon',
    amount: 'Balance / Amount',
    inflows: 'Inflows / Net pay',
    outflows: 'Outflows / Statutory',
    currency: 'Currency',
    notes: 'Notes',
  },
  sections: {
    overview: 'Overview',
    checkpoints: 'Runway checkpoints',
    recurringExpenses: 'Recurring fixed expenses',
    payroll: 'Payroll & statutory insurance',
    taxEstimates: 'Derived tax estimates',
    taxMarkers: 'Tax due-date markers',
    enteredItems: 'Entered forecast items',
    caveats: 'Basis & caveats',
  },
  directions: {
    balance: 'Balance',
    inflow: 'Inflow',
    outflow: 'Outflow',
    net: 'Net',
    notice: 'Notice',
  },
  rows: {
    openingCash: 'Opening booked cash',
    lowestBalance: 'Lowest expected 90-day balance',
    cashDip30: '30-day cash-dip shortfall',
    overdueNotCounted: 'Overdue customer receipts (not counted)',
    unlinkedNotCounted: 'Unlinked receivables (not counted)',
    checkpointHorizon: (d) => `After ${d} days`,
    payrollBaseline: 'Monthly payroll baseline',
    payrollOccurrence: (p) => `Projected payroll (${p})`,
    payrollAllDeduped: 'All 90-day payroll occurrences already covered',
    enteredInflowTotal: 'Entered items total inflows',
    enteredOutflowTotal: 'Entered items total outflows',
    enteredNetTotal: 'Entered items net impact',
    payableTermsBasis: 'Payable due-date basis',
    notIncluded: 'Not included in figures',
    truncatedWarning: 'Partial forecast (scan cap reached)',
    enteredItemsUnavailable: 'Entered forecast items could not be loaded',
  },
  notes: {
    asOfOpening: (d) => `Booked cash as of ${d}.`,
    negativeLow: 'Projected balance drops below zero.',
    cashDipDetail: (b, p, t, tot) => `Balance ${b}; payroll ${p}; tax ${t}; total ${tot}.`,
    netChangeFromOpening: (delta) => `Net change vs opening cash: ${delta}.`,
    checkpointShortHorizon: 'Derived from daily balance series.',
    recurringAutoProjected: 'Auto-projected from active template.',
    payrollBaselineDetail: (p, d) => `Baseline ${p}, day ${d}.`,
    payrollAllDedupedDetail: (p, m) => `Baseline ${p} (${m}/month) already covered.`,
    taxEstimateNote: 'Read-only estimate from ledger.',
    taxMarkerNote: 'Calendar reminder only.',
    enteredSummaryCount: (c) => `${c} item(s).`,
    enteredItemSchedule: (f, e, n) =>
      e ? `Starts ${f}; ends ${e}; next ${n ?? 'none'}.` : `Starts ${f}; next ${n ?? 'none'}.`,
    payableTermsDetail: 'Unset dates are estimates.',
    notIncludedDetail: 'rent, loans',
    truncatedDetail: 'Truncated forecast.',
    enteredItemsUnavailableDetail: 'Retry when loaded.',
  },
  expenseCategoryLabel: (c) => (c === 'rent' ? 'Rent & Premises' : String(c)),
  taxEstimateLabel: (k, p) => `${k}:${p}`,
  taxObligationLabel: (o) => (o === 'vat_return' ? 'VAT return' : o),
  enteredCategoryLabel: (c) => c,
  enteredDirectionLabel: (d) => (d === 'in' ? 'In' : 'Out'),
  enteredRecurrenceLabel: (r) => r,
};

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushQueries(rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
    });
  }
}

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

function assertWcagLabelInName(html: string, locale: string): void {
  const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  for (const match of html.matchAll(buttonRe)) {
    const attrs = match[1] ?? '';
    const ariaMatch = /\baria-label="([^"]+)"/.exec(attrs);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1]!
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .trim();
    const visibleText = (match[2] ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (!visibleText) continue;
    expect(
      ariaLabel.startsWith(visibleText),
      `${locale} WCAG 2.5.3 violation: aria-label="${ariaLabel}" must start verbatim with "${visibleText}"`,
    ).toBe(true);
  }
}

describe('cash-forecast-csv pure decimal.js engine & RFC 4180 CSV (#12833)', () => {
  it('resolves ISO 4217 minor units for 0dp, 2dp, and 3dp currencies with safe VND fallback', () => {
    expect(normalizeCashForecastCurrency(' usd ')).toBe('USD');
    expect(normalizeCashForecastCurrency('')).toBe('VND');
    expect(normalizeCashForecastCurrency('INVALID')).toBe('VND');
    expect(cashForecastCurrencyMinorUnits('VND')).toBe(0);
    expect(cashForecastCurrencyMinorUnits('JPY')).toBe(0);
    expect(cashForecastCurrencyMinorUnits('KRW')).toBe(0);
    expect(cashForecastCurrencyMinorUnits('USD')).toBe(2);
    expect(cashForecastCurrencyMinorUnits('EUR')).toBe(2);
    expect(cashForecastCurrencyMinorUnits('GBP')).toBe(2);
    expect(cashForecastCurrencyMinorUnits('SGD')).toBe(2);
    expect(cashForecastCurrencyMinorUnits('KWD')).toBe(3);
    expect(cashForecastCurrencyMinorUnits('BHD')).toBe(3);
  });

  it('computes exact decimal.js inflow/outflow/net summaries without JS float drift and filters by direction', () => {
    // 0dp VND summary
    const vndSummary = summarizeCashForecastItems(SAMPLE_ITEMS, 'VND');
    expect(vndSummary).toEqual({
      currency: 'VND',
      minorUnits: 0,
      totalCount: 3,
      inflowCount: 1,
      outflowCount: 2,
      inflowTotal: '25000000',
      outflowTotal: '20500000',
      netTotal: '4500000',
    });
    expect(cashForecastNetTone(vndSummary.netTotal)).toBe('positive');

    // 2dp USD classic JS float trap: 0.10 + 0.20 = 0.30 exact, 0.30 - 0.30 = 0.00 (never -0.00)
    const usdItems: CashForecastItemView[] = [
      { ...SAMPLE_ITEMS[0]!, id: 'u1', direction: 'in', amount: '0.10' },
      { ...SAMPLE_ITEMS[0]!, id: 'u2', direction: 'in', amount: '0.20' },
      { ...SAMPLE_ITEMS[1]!, id: 'u3', direction: 'out', amount: '0.30' },
    ];
    const usdSummary = summarizeCashForecastItems(usdItems, 'USD');
    expect(usdSummary.inflowTotal).toBe('0.30');
    expect(usdSummary.outflowTotal).toBe('0.30');
    expect(usdSummary.netTotal).toBe('0.00');
    expect(cashForecastNetTone(usdSummary.netTotal)).toBe('zero');

    // 3dp KWD negative net summary
    const kwdItems: CashForecastItemView[] = [
      { ...SAMPLE_ITEMS[0]!, id: 'k1', direction: 'in', amount: '1.255' },
      { ...SAMPLE_ITEMS[1]!, id: 'k2', direction: 'out', amount: '3.505' },
    ];
    const kwdSummary = summarizeCashForecastItems(kwdItems, 'KWD');
    expect(kwdSummary.inflowTotal).toBe('1.255');
    expect(kwdSummary.outflowTotal).toBe('3.505');
    expect(kwdSummary.netTotal).toBe('-2.250');
    expect(cashForecastNetTone(kwdSummary.netTotal)).toBe('negative');

    // Direction filter does not mutate source array
    expect(filterCashForecastItemsByDirection(SAMPLE_ITEMS, 'all')).toHaveLength(3);
    expect(filterCashForecastItemsByDirection(SAMPLE_ITEMS, 'in').map((i) => i.id)).toEqual([ITEM_UUID_IN]);
    expect(filterCashForecastItemsByDirection(SAMPLE_ITEMS, 'out').map((i) => i.id)).toEqual([
      ITEM_UUID_OUT_1,
      ITEM_UUID_OUT_2,
    ]);
  });

  it('extracts 7/14/30/60/90-day baseline runway checkpoints with exact decimal.js net deltas', () => {
    const forecast = makeForecast();
    const cps = extractBaselineRunwayCheckpoints(forecast, 'VND');
    expect(cps.map((c) => c.days)).toEqual([...BASELINE_RUNWAY_CHECKPOINT_DAYS]);
    expect(cps[0]).toEqual({
      days: 7,
      date: day(7),
      balance: '8500000',
      receipts: '',
      payments: '',
      netChangeFromOpening: '-1500000',
    });
    expect(cps[1]).toEqual({
      days: 14,
      date: day(14),
      balance: '6200000',
      receipts: '',
      payments: '',
      netChangeFromOpening: '-3800000',
    });
    expect(cps[2]).toEqual({
      days: 30,
      date: day(30),
      balance: '4000000',
      receipts: '9000000',
      payments: '15000000',
      netChangeFromOpening: '-6000000',
    });
    expect(cps[4]).toEqual({
      days: 90,
      date: day(90),
      balance: '9200000',
      receipts: '24000000',
      payments: '24800000',
      netChangeFromOpening: '-800000',
    });

    // Empty series still preserves 30/60/90 checkpoints gracefully
    const emptySeriesCps = extractBaselineRunwayCheckpoints({ ...forecast, series: [] }, 'VND');
    expect(emptySeriesCps.map((c) => c.days)).toEqual([30, 60, 90]);
  });

  it('neutralizes =, +, -, @, tab, CR, LF, leading whitespace, and invisible Unicode controls in CSV cells', () => {
    expect(neutralizeCashForecastCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeCashForecastCsvFormula('+1+1')).toBe("'+1+1");
    expect(neutralizeCashForecastCsvFormula('-cmd')).toBe("'-cmd");
    expect(neutralizeCashForecastCsvFormula('@SUM(1,2)')).toBe("'@SUM(1,2)");
    expect(neutralizeCashForecastCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCashForecastCsvFormula('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCashForecastCsvFormula('\n=1+1')).toBe("'\n=1+1");
    expect(neutralizeCashForecastCsvFormula('   =1+1')).toBe("'   =1+1");
    expect(neutralizeCashForecastCsvFormula('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(neutralizeCashForecastCsvFormula('\uFEFF+1+1')).toBe("'\uFEFF+1+1");
    expect(neutralizeCashForecastCsvFormula('\u3164-1+1')).toBe("'\u3164-1+1");
    expect(neutralizeCashForecastCsvFormula('\u2800@HYPERLINK("x")')).toBe("'\u2800@HYPERLINK(\"x\")");
    expect(neutralizeCashForecastCsvFormula('\u0007bell')).toBe("'\u0007bell");

    expect(sanitizeCashForecastCsvCell('Plain label')).toBe('Plain label');
    expect(sanitizeCashForecastCsvCell('Label, with "quotes"')).toBe('"Label, with ""quotes"""');
    expect(sanitizeCashForecastCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(sanitizeCashForecastCsvCell('\n+2+2')).toBe('"\'\n+2+2"');

    // Canonical signed decimals stay numeric; injected strings are neutralized
    expect(formatCashForecastCsvDecimalCell('-1500000', 0)).toBe('-1500000');
    expect(formatCashForecastCsvDecimalCell('-0.00', 2)).toBe('0.00');
    expect(formatCashForecastCsvDecimalCell('1250.5', 2)).toBe('1250.50');
    expect(formatCashForecastCsvDecimalCell('=1+1', 0)).toBe("'=1+1");
    expect(formatCashForecastCsvDecimalCell('+1500', 0)).toBe("'+1500");
    expect(formatCashForecastCsvDecimalCell('\u200B-100', 0)).toBe("'\u200B-100");
  });

  it('builds UTF-8 BOM RFC 4180 CRLF Baseline Runway CSV with all sections, zero UUID leakage, and Global tax suppression', () => {
    const forecast = makeForecast({ truncated: true });
    const csv = buildCashForecastBaselineCsv({
      data: forecast,
      enteredItems: SAMPLE_ITEMS,
      currency: 'VND',
      isGlobalOrg: false,
      labels: TEST_LABELS,
    });

    expect(csv.startsWith(CASH_FORECAST_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    // Zero bare LF outside CRLF
    expect(csv.replaceAll('\r\n', '')).not.toContain('\n');

    // All 5 checkpoints present
    expect(csv).toContain(`After 7 days,,Balance,${day(7)},7d,8500000,,,VND`);
    expect(csv).toContain(`After 14 days,,Balance,${day(14)},14d,6200000,,,VND`);
    expect(csv).toContain(`After 30 days,,Balance,${day(30)},30d,4000000,9000000,15000000,VND`);
    expect(csv).toContain(`After 60 days,,Balance,${day(60)},60d,6500000,16000000,19500000,VND`);
    expect(csv).toContain(`After 90 days,,Balance,${day(90)},90d,9200000,24000000,24800000,VND`);

    // Opening cash, recurring expenses, payroll, tax estimates & markers, entered items, caveats
    expect(csv).toContain('Opening booked cash');
    expect(csv).toContain('30-day cash-dip shortfall');
    expect(csv).toContain('Rent & Premises');
    expect(csv).toContain('Monthly payroll baseline');
    expect(csv).toContain('Projected payroll (2026-12)');
    expect(csv).toContain('vat_payable:2026-11');
    expect(csv).toContain('VAT return');
    expect(csv).toContain('Entered items total inflows');
    expect(csv).toContain('Entered items net impact');
    expect(csv).toContain("'=SUM(A1:A2) Retainer receipt");
    expect(csv).toContain('Partial forecast (scan cap reached)');

    // Zero UUID leakage
    expect(csv).not.toContain(TEMPLATE_UUID);
    expect(csv).not.toContain(ITEM_UUID_IN);
    expect(csv).not.toContain(ITEM_UUID_OUT_1);
    expect(csv).not.toContain(ENTITY_A);

    // Global org omits VN tax estimates and markers
    const globalCsv = buildCashForecastBaselineCsv({
      data: forecast,
      enteredItems: [],
      enteredItemsUnavailable: true,
      currency: 'USD',
      isGlobalOrg: true,
      labels: TEST_LABELS,
    });
    expect(globalCsv).not.toContain('vat_payable:2026-11');
    expect(globalCsv).not.toContain('VAT return');
    expect(globalCsv).toContain('USD');
    expect(globalCsv).toContain('Entered forecast items could not be loaded');

    // Filename sanitization
    expect(baselineRunwayCsvFilename('2026-12-01', 'Công ty ../../Acme!\u200B')).toBe(
      'cong-ty-acme-cash-forecast-runway-2026-12-01.csv',
    );
    expect(baselineRunwayCsvFilename('2026-12-01')).toBe('cash-forecast-runway-2026-12-01.csv');
    expect(sanitizeCashForecastCsvFilename('CON.csv')).toBe('_con.csv');
  });
});

describe('Mounted CashForecastCard & CashForecastItems tenant hardening, CSV download, and filtering (#12833)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    state.qc.clear();
    state.org = null;
    state.projectsAppEnabled = true;
    state.forecast = makeForecast();
    state.items = SAMPLE_ITEMS;
    state.itemsError = null;
    state.calledEndpoints.length = 0;
    state.forecastInputs.length = 0;
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('fails closed on CashForecastCard when org slug mismatches so financeCashForecast.get never fires', async () => {
    state.org = { slug: 'org-a', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <CashForecastCard slug="org-b" legalEntityId={ENTITY_A} ready={true} />
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueries();

    expect(state.calledEndpoints).toContain('org.get');
    expect(state.calledEndpoints).not.toContain('financeCashForecast.get');
    expect(state.calledEndpoints).not.toContain('financeCashForecast.items');
    expect(container.querySelector('[data-testid="cash-forecast"]')).toBeNull();
  });

  it('downloads Baseline 90-Day Runway CSV with BOM/CRLF and resets toggles and CSV status on [slug, legalEntityId] switch', async () => {
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };

    vi.useFakeTimers();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const revokedUrls: string[] = [];
    let urlCounter = 0;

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
      const nextUrl = `blob:cash-forecast-${urlCounter}`;
      urlCounter += 1;
      return nextUrl;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      const renderCard = async (slug: string, legalEntityId: string) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.qc}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                    <CashForecastCard slug={slug} legalEntityId={legalEntityId} ready={true} />
                  </IntlProvider>
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        await flushQueries();
      };

      await renderCard('acme-vn', ENTITY_A);
      expect(state.calledEndpoints).toContain('financeCashForecast.get');

      // Toggle tax estimates OFF and project inflows ON
      const taxToggle = container.querySelector('[data-testid="cash-forecast-tax-toggle"]');
      const projectToggle = container.querySelector('[data-testid="cash-forecast-project-inflows-toggle"]');
      expect(taxToggle?.getAttribute('aria-pressed')).toBe('true');
      expect(projectToggle?.getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        clickNode(taxToggle);
        clickNode(projectToggle);
        await Promise.resolve();
      });
      await flushQueries();

      expect(container.querySelector('[data-testid="cash-forecast-tax-toggle"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(
        container.querySelector('[data-testid="cash-forecast-project-inflows-toggle"]')?.getAttribute('aria-pressed'),
      ).toBe('true');

      // Click Baseline CSV export button
      const csvBtn = container.querySelector('[data-testid="cash-forecast-baseline-csv-btn"]');
      expect(csvBtn).not.toBeNull();
      expect(csvBtn?.getAttribute('class') ?? '').toContain('min-h-11');
      expect(csvBtn?.getAttribute('disabled')).toBeNull();

      await act(async () => {
        clickNode(csvBtn);
        await Promise.resolve();
      });

      expect(downloadedNames).toEqual(['acme-vn-cash-forecast-runway-2026-12-01.csv']);
      expect(capturedBlobs).toHaveLength(1);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(CASH_FORECAST_CSV_REVOKE_DELAY_MS);
      expect(revokedUrls).toEqual(['blob:cash-forecast-0']);

      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
        new Uint8Array(await capturedBlobs[0]!.arrayBuffer()),
      );
      expect(csvText.startsWith(CASH_FORECAST_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('After 7 days');
      expect(csvText).toContain('After 14 days');
      expect(csvText).toContain('After 90 days');
      expect(csvText).toContain("'=SUM(A1:A2) Retainer receipt");

      const statusNode = container.querySelector('[data-testid="cash-forecast-baseline-csv-status"]');
      expect(statusNode?.textContent).toContain('acme-vn-cash-forecast-runway-2026-12-01.csv');

      // Switch legalEntityId -> toggles reset to default (tax=true, project=false) and CSV status clears
      await renderCard('acme-vn', ENTITY_B);
      expect(container.querySelector('[data-testid="cash-forecast-tax-toggle"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(
        container.querySelector('[data-testid="cash-forecast-project-inflows-toggle"]')?.getAttribute('aria-pressed'),
      ).toBe('false');
      expect(container.querySelector('[data-testid="cash-forecast-baseline-csv-status"]')).toBeNull();
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('fails closed on CashForecastItems on org mismatch, filters by direction, and resets open dialogs & filter on [slug, legalEntityId] switch', async () => {
    // 1. Org mismatch: cached org is owner of org-a, route slug is org-b -> canManage=false and query does not fire
    state.org = { slug: 'org-a', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderItems = async (slug: string, legalEntityId: string, currency = 'VND') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency={currency}>
                <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                  <CashForecastItems slug={slug} legalEntityId={legalEntityId} currency={currency} />
                </IntlProvider>
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueries();
    };

    await renderItems('org-b', ENTITY_A);
    expect(state.calledEndpoints).not.toContain('financeCashForecast.items');
    expect(container.querySelector('[data-testid="cash-forecast-item-add"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="cash-forecast-items-summary"]')).toBeNull();

    // 2. Matching org slug -> items load, summary strip displays exact totals, filter pills work
    await renderItems('org-a', ENTITY_A);
    expect(state.calledEndpoints).toContain('financeCashForecast.items');
    expect(container.querySelector('[data-testid="cash-forecast-item-add"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="cash-forecast-items-summary-inflow"]')?.textContent).toContain('25,000,000');
    expect(container.querySelector('[data-testid="cash-forecast-items-summary-outflow"]')?.textContent).toContain('20,500,000');
    expect(container.querySelector('[data-testid="cash-forecast-items-summary-net"]')?.textContent).toContain('+');
    expect(container.querySelector('[data-testid="cash-forecast-items-summary-net"]')?.textContent).toContain('4,500,000');
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(3);

    // Filter to Inflow -> 1 item
    await act(async () => {
      clickNode(container.querySelector('[data-testid="cash-forecast-items-filter-in"]'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-items-filter-in"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(1);

    // Filter to Outflow -> 2 items
    await act(async () => {
      clickNode(container.querySelector('[data-testid="cash-forecast-items-filter-out"]'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-items-filter-out"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(2);

    // Open Add/Edit dialog while Outflow filter is active
    await act(async () => {
      clickNode(container.querySelector('[data-testid="cash-forecast-item-add"]'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-item-form"]')).not.toBeNull();

    // Switch legalEntityId -> Add/Edit dialog closes AND direction filter resets to All
    await renderItems('org-a', ENTITY_B);
    expect(container.querySelector('[data-testid="cash-forecast-item-form"]')).toBeNull();
    expect(container.querySelector('[data-testid="cash-forecast-items-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(3);

    // Open Remove ConfirmDialog -> switch slug -> ConfirmDialog closes immediately
    const removeButtons = container
      .querySelectorAll('button')
      .filter((btn) => (btn.getAttribute('aria-label') ?? '').startsWith('Remove '));
    expect(removeButtons.length).toBeGreaterThan(0);
    await act(async () => {
      clickNode(removeButtons[0]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-remove-confirm"]')).not.toBeNull();

    await renderItems('org-c', ENTITY_B);
    expect(container.querySelector('[data-testid="cash-forecast-remove-confirm"]')).toBeNull();

    // Filtered empty state + Show all reset button when entity has only outflows
    state.items = [SAMPLE_ITEMS[1]!];
    state.qc.clear();
    await renderItems('org-a', ENTITY_A);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="cash-forecast-items-filter-in"]'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-items-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="cash-forecast-items-filter-reset"]'));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="cash-forecast-items-filter-empty"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="cash-forecast-item"]')).toHaveLength(1);
  });
});

describe('WCAG 2.5.3 Label-in-Name, EN/VI i18n parity, and repo guardrails (#12833)', () => {
  it('enforces WCAG 2.5.3 verbatim visible-text prefix and >=44px targets in EN and VI for CashForecastView and CashForecastItems', () => {
    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      const qc = new QueryClient();
      qc.setQueryData(['org', 'get'], {
        slug: 'acme',
        role: 'owner',
        localizationPack: 'vn',
        baseCurrency: 'VND',
      });
      qc.setQueryData(['financeCashForecast', 'items', { legalEntityId: ENTITY_A }], {
        legalEntityId: ENTITY_A,
        asOf: '2026-12-01',
        items: SAMPLE_ITEMS,
        limit: 100,
      });

      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                <CashForecastView data={makeForecast()} slug="acme" projectsAppEnabled={true} />
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );

      expect(html).toContain('data-testid="cash-forecast-baseline-csv-btn"');
      expect(html).toContain('data-testid="cash-forecast-items-summary"');
      expect(html).toContain('data-testid="cash-forecast-items-filter"');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('min-h-11');
      assertWcagLabelInName(html, locale);
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(html).not.toMatch(/An Nhân|An Nhan|\bDOS\b/i);
    }
  });

  it('maintains 1:1 EN/VI i18n key & ICU placeholder parity, SPDX headers, zero em dashes, and zero coworker chat controls', () => {
    const enKeys = flattenKeys(enMessages.financeOverview.cashForecast).sort();
    const viKeys = flattenKeys(viMessages.financeOverview.cashForecast).sort();
    expect(viKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(30);

    const getByPath = (obj: unknown, path: string): string =>
      path.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown>)[part], obj) as string;

    for (const key of enKeys) {
      const enVal = getByPath(enMessages.financeOverview.cashForecast, key);
      const viVal = getByPath(viMessages.financeOverview.cashForecast, key);
      expect(extractPlaceholders(viVal), `placeholder parity for ${key}`).toEqual(extractPlaceholders(enVal));
      expect(enVal, `no em dash in en.${key}`).not.toContain('\u2014');
      expect(viVal, `no em dash in vi.${key}`).not.toContain('\u2014');
      expect(enVal, `no coworker chat in en.${key}`).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(viVal, `no coworker chat in vi.${key}`).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(enVal, `no DOS/An Nhan branding in en.${key}`).not.toMatch(/An Nhân|An Nhan|\bDOS\b/i);
      expect(viVal, `no DOS/An Nhan branding in vi.${key}`).not.toMatch(/An Nhân|An Nhan|\bDOS\b/i);
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const filesToCheck = [
      ['cash-forecast-csv.ts', resolve(here, '../src/lib/cash-forecast-csv.ts')],
      ['cash-forecast-card.tsx', resolve(here, '../src/components/cash-forecast-card.tsx')],
      ['cash-forecast-items.tsx', resolve(here, '../src/components/cash-forecast-items.tsx')],
      ['cash-forecast-audit-csv.test.tsx', resolve(here, './cash-forecast-audit-csv.test.tsx')],
    ] as const;

    for (const [name, filePath] of filesToCheck) {
      const src = readFileSync(filePath, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), `${name} SPDX header`).toBe(true);
      expect(src, `${name} zero em dash`).not.toContain('\u2014');
    }
  });
});
