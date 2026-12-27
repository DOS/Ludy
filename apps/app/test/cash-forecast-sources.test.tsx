// SPDX-License-Identifier: AGPL-3.0-only
// UI and CSV tests for Wave 28-3 (#13049):
// - Toggleable source pills (open_ar_ap, recurring_ar, scheduled_disbursement, manual) with >=44px touch targets
// - 90-day low-cash trough warning banner (critical & warning severities, AI off)
// - Projected recurring AR and scheduled Tingee disbursement sections
// - Formula-safe CSV export with canonical source tags (manual, recurring_ar, scheduled_disbursement, open_ar_ap)
// - 1:1 EN/VI i18n parity, zero em dashes, zero coworker chat controls, zero DOS/An Nhan branding.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { CashForecast, CashForecastItemView } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  CASH_FORECAST_CSV_UTF8_BOM,
  buildCashForecastBaselineCsv,
  type BaselineRunwayCsvLabels,
} from '../src/lib/cash-forecast-csv.ts';

const ENTITY_A = '0195f000-0000-7000-8000-0000000000a1';
const TPL_UUID = '0195f000-1111-7000-8000-000000000101';
const BATCH_UUID = '0195f000-2222-7000-8000-000000000201';
const DISB_ITEM_UUID = '0195f000-3333-7000-8000-000000000301';

const day = (n: number): string => new Date(Date.UTC(2026, 0, 15 + n)).toISOString().slice(0, 10);

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: unknown; className?: string }) => (
    <a href="#" className={className}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useProjectsAppEnabled: () => false,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => null,
            enabled: false,
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') return async () => null;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QueryClient(),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { CashForecastView } = await import('../src/components/cash-forecast-card.tsx');

function makeForecast(): CashForecast {
  const series = Array.from({ length: 91 }, (_, i) => ({
    date: day(i),
    balance: i === 5 ? '-10000000' : '50000000',
  }));
  return {
    legalEntityId: ENTITY_A,
    asOf: '2026-01-15',
    openingCash: '50000000',
    empty: false,
    series,
    checkpoints: [
      { days: 30, date: day(30), balance: '10000000', receipts: '20000000', payments: '60000000' },
      { days: 60, date: day(60), balance: '21000000', receipts: '31000000', payments: '60000000' },
      { days: 90, date: day(90), balance: '32000000', receipts: '42000000', payments: '60000000' },
    ],
    low: { date: day(5), balance: '-10000000' },
    topItems: [],
    overdueReceiptsNotCounted: '0',
    unlinkedReceivablesNotCounted: '0',
    payableTermsDays: 30,
    estimatedPayables: false,
    notIncluded: [],
    taxMarkers: [],
    taxEstimates: [],
    includeTaxEstimates: true,
    recurringAr: {
      total30: '0',
      total60: '11000000',
      total90: '22000000',
      itemCount: 2,
      excludedGeneratedCount: 1,
      otherCurrenciesCount: 0,
      truncated: false,
      items: [
        {
          templateId: TPL_UUID,
          period: '2026-02',
          dueDate: '2026-02-28',
          amount: '11000000',
          frequency: 'monthly',
          source: 'recurring_ar',
        },
        {
          templateId: TPL_UUID,
          period: '2026-03',
          dueDate: '2026-03-31',
          amount: '11000000',
          frequency: 'monthly',
          source: 'recurring_ar',
        },
      ],
    },
    scheduledDisbursements: {
      total30: '60000000',
      total60: '60000000',
      total90: '60000000',
      itemCount: 1,
      truncated: false,
      items: [
        {
          batchId: BATCH_UUID,
          itemId: DISB_ITEM_UUID,
          scheduledDate: day(5),
          amount: '60000000',
          status: 'queued',
          provider: 'disbursement_tingee',
          source: 'scheduled_disbursement',
        },
      ],
    },
    troughWarning: {
      date: day(5),
      projectedBalance: '-10000000',
      dayIndex: 5,
      belowZero: true,
      shortfall: '10000000',
      severity: 'critical',
      primaryOutflowSource: 'scheduled_disbursement',
    },
    sourceToggles: {
      openArAp: true,
      recurringAr: true,
      scheduledDisbursements: true,
      manual: true,
    },
    truncated: false,
  };
}

function flattenKeys(value: unknown, prefix = ''): string[] {
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? flattenKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

describe('CashForecastView sources, trough warning, CSV tags & i18n parity (#13049)', () => {
  it('renders toggleable source pills, trough warning banner, recurring AR, and scheduled disbursement sections in VI and EN', () => {
    const qc = new QueryClient();
    for (const locale of ['vi', 'en'] as const) {
      setActiveLocale(locale);
      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <OrgCurrencyProvider currency="VND">
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
              <I18nProvider>
                <CashForecastView data={makeForecast()} slug="demo" />
              </I18nProvider>
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );

      expect(html).toContain('data-testid="cash-forecast-source-pills"');
      expect(html).toContain('data-testid="cash-forecast-source-pill-open_ar_ap"');
      expect(html).toContain('data-testid="cash-forecast-source-pill-recurring_ar"');
      expect(html).toContain('data-testid="cash-forecast-source-pill-scheduled_disbursement"');
      expect(html).toContain('data-testid="cash-forecast-source-pill-manual"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('data-testid="cash-forecast-trough-warning"');
      expect(html).toContain('data-testid="cash-forecast-recurring-ar"');
      expect(html).toContain('data-testid="cash-forecast-recurring-ar-dedup"');
      expect(html).toContain('data-testid="cash-forecast-scheduled-disbursements"');
      expect(html).not.toContain('Hỏi Ly');
      expect(html).not.toContain('An Nhân');
    }
  });

  it('exports formula-safe CSV with canonical source tags (manual, recurring_ar, scheduled_disbursement, open_ar_ap) and zero UUID leakage', () => {
    const labels: BaselineRunwayCsvLabels = {
      headers: {
        section: 'Section',
        item: 'Line item',
        category: 'Category',
        direction: 'Direction',
        date: 'Date',
        period: 'Period',
        amount: 'Amount',
        inflows: 'Inflows',
        outflows: 'Outflows',
        currency: 'Currency',
        notes: 'Notes',
        sourceTag: 'Source tag',
      },
      sections: {
        overview: 'Overview',
        checkpoints: 'Runway checkpoints',
        recurringAr: 'Recurring customer invoices',
        scheduledDisbursements: 'Scheduled supplier disbursements',
        recurringExpenses: 'Recurring fixed expenses',
        payroll: 'Payroll',
        taxEstimates: 'Tax estimates',
        taxMarkers: 'Tax markers',
        enteredItems: 'Entered forecast items',
        caveats: 'Basis & caveats',
      },
      directions: { balance: 'Balance', inflow: 'Inflow', outflow: 'Outflow', net: 'Net', notice: 'Notice' },
      rows: {
        openingCash: 'Opening booked cash',
        lowestBalance: 'Lowest balance',
        troughWarning: '90-day low-cash trough warning',
        cashDip30: '30-day dip',
        overdueNotCounted: 'Overdue',
        unlinkedNotCounted: 'Unlinked',
        checkpointHorizon: (d) => `After ${d} days`,
        recurringArItem: (p, f) => `Recurring invoice (${p}, ${f})`,
        scheduledDisbursementItem: (s) => `Scheduled disbursement (${s})`,
        payrollBaseline: 'Payroll baseline',
        payrollOccurrence: (p) => `Payroll (${p})`,
        payrollAllDeduped: 'Payroll deduped',
        enteredInflowTotal: 'Entered inflows',
        enteredOutflowTotal: 'Entered outflows',
        enteredNetTotal: 'Entered net',
        payableTermsBasis: 'Payable terms',
        notIncluded: 'Not included',
        truncatedWarning: 'Truncated',
        enteredItemsUnavailable: 'Unavailable',
      },
      notes: {
        asOfOpening: (d) => `As of ${d}`,
        negativeLow: 'Below zero',
        troughWarningDetail: (b, s, d) => `Balance ${b}; shortfall ${s}; driver ${d}`,
        cashDipDetail: (b) => b,
        netChangeFromOpening: (d) => d,
        checkpointShortHorizon: 'Short',
        recurringArAutoProjected: 'Auto recurring AR',
        scheduledDisbursementAutoProjected: 'Queued Tingee batch',
        recurringAutoProjected: 'Auto recurring',
        payrollBaselineDetail: (p) => p,
        payrollAllDedupedDetail: (p) => p,
        taxEstimateNote: 'Tax est',
        taxMarkerNote: 'Tax marker',
        enteredSummaryCount: (c) => `${c}`,
        enteredItemSchedule: (f) => f,
        payableTermsDetail: 'Terms',
        notIncludedDetail: '',
        truncatedDetail: '',
        enteredItemsUnavailableDetail: '',
      },
      expenseCategoryLabel: (c) => String(c),
      taxEstimateLabel: (k) => k,
      taxObligationLabel: (o) => o,
      enteredCategoryLabel: (c) => c,
      enteredDirectionLabel: (d) => d,
      enteredRecurrenceLabel: (r) => r,
    };

    const enteredItems: CashForecastItemView[] = [
      {
        id: '0195f000-4444-7000-8000-000000000401',
        legalEntityId: ENTITY_A,
        label: '=CMD() Manual rent',
        category: 'rent',
        direction: 'out',
        amount: '8000000',
        firstDate: '2026-01-25',
        recurrence: 'monthly',
        endDate: null,
        nextDate: '2026-01-25',
      },
    ];

    const csv = buildCashForecastBaselineCsv({
      data: makeForecast(),
      enteredItems,
      currency: 'VND',
      labels,
    });

    expect(csv.startsWith(CASH_FORECAST_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain(',Source tag\r\n');
    expect(csv).toContain(',open_ar_ap\r\n');
    expect(csv).toContain(',recurring_ar\r\n');
    expect(csv).toContain(',scheduled_disbursement\r\n');
    expect(csv).toContain(',manual\r\n');
    expect(csv).toContain("'=CMD() Manual rent");
    expect(csv).not.toContain(TPL_UUID);
    expect(csv).not.toContain(BATCH_UUID);
    expect(csv).not.toContain(DISB_ITEM_UUID);
  });

  it('maintains 1:1 EN/VI i18n key parity and zero em dashes in new cash forecast sections', () => {
    for (const key of ['sources', 'troughWarning', 'recurringAr', 'scheduledDisbursements'] as const) {
      const enKeys = flattenKeys(enMessages.financeCashForecast[key]).sort();
      const viKeys = flattenKeys(viMessages.financeCashForecast[key]).sort();
      expect(enKeys).toEqual(viKeys);
    }

    const dir = dirname(fileURLToPath(import.meta.url));
    const files = [
      resolve(dir, '../src/components/cash-forecast-card.tsx'),
      resolve(dir, '../src/lib/cash-forecast-csv.ts'),
      resolve(dir, '../../../modules/finance/src/domain/cash-forecast-sources.ts'),
    ];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(text, file).not.toContain('\u2014');
    }
  });
});
