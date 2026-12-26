// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for 90-day cash flow forecast source projections (Wave 28-3; Refs #13049):
// - Recurring customer invoice (recurring_ar) 90-day projection with calendar day clamping and strict
//   deduplication against recurring_invoice_generation so already-billed months are never double-counted.
// - Scheduled Tingee disbursement batch (scheduled_disbursement) 90-day outflow projection.
// - Low-cash trough warning date, severity, shortfall, and primary outflow driver.
// - Formula-safe CSV export with canonical source tags (manual, recurring_ar, scheduled_disbursement, open_ar_ap).
// - Backward-compatible buildCashForecast integration with optional source toggles.
import { describe, expect, it } from 'vitest';
import { buildCashForecast, type CashForecastInput } from '../src/domain/cash-forecast.ts';
import {
  buildCashForecastSourcesCsv,
  computeTroughWarning,
  neutralizeForecastCsvFormula,
  projectRecurringInvoiceInflows,
  projectScheduledDisbursements,
  recurringInvoiceDedupPeriods,
  sourceTagForItemKind,
  type RecurringInvoiceScheduleInput,
  type ScheduledDisbursementRowInput,
} from '../src/domain/cash-forecast-sources.ts';

const ENTITY = '0195f000-0000-7000-8000-000000000001';
const TPL_MONTHLY = '0195f000-0000-7000-8000-000000000101';
const TPL_QUARTERLY = '0195f000-0000-7000-8000-000000000102';
const TPL_USD = '0195f000-0000-7000-8000-000000000103';
const BATCH_1 = '0195f000-0000-7000-8000-000000000201';
const ITEM_1 = '0195f000-0000-7000-8000-000000000301';
const ITEM_2 = '0195f000-0000-7000-8000-000000000302';
const PAY_1 = '0195f000-0000-7000-8000-000000000401';
const PAY_2 = '0195f000-0000-7000-8000-000000000402';
const DOC_1 = '0195f000-0000-7000-8000-000000000501';
const DOC_2 = '0195f000-0000-7000-8000-000000000502';
const PARTY_1 = '0195f000-0000-7000-8000-000000000601';

function baseForecastInput(over: Partial<CashForecastInput> = {}): CashForecastInput {
  return {
    legalEntityId: ENTITY,
    today: '2026-01-15',
    openingCash: '50000000',
    empty: false,
    receivables: [],
    unlinkedReceivables: '0',
    payables: [],
    unlinkedPayables: '0',
    approvedPayments: [],
    taxMarkers: [],
    taxEstimates: [],
    includeTaxEstimates: true,
    entered: [],
    truncated: false,
    ...over,
  };
}

describe('projectRecurringInvoiceInflows (#13049)', () => {
  it('projects monthly and quarterly templates across 90 days, clamping day 31 across Feb and Mar', () => {
    const templates: RecurringInvoiceScheduleInput[] = [
      { id: TPL_MONTHLY, frequency: 'monthly', dayOfMonth: 31, currency: 'VND', total: '11000000' },
      { id: TPL_QUARTERLY, frequency: 'quarterly', dayOfMonth: 10, currency: 'VND', total: '33000000' },
      { id: TPL_USD, frequency: 'monthly', dayOfMonth: 15, currency: 'USD', total: '500.50' },
    ];
    // Window: 2026-01-15 .. 2026-04-15
    // Monthly day 31: 2026-01-31 (d16), 2026-02-28 (d44), 2026-03-31 (d75); 2026-04-30 is outside window.
    // Quarterly day 10: 2026-01-10 (< today, skipped), 2026-04-10 (d85).
    const res = projectRecurringInvoiceInflows(templates, '2026-01-15', 'VND');

    expect(res.otherCurrenciesCount).toBe(1);
    expect(res.excludedGeneratedCount).toBe(0);
    expect(res.itemCount).toBe(4);
    expect(res.items.map((i) => [i.templateId, i.period, i.dueDate, i.amount])).toEqual([
      [TPL_MONTHLY, '2026-01', '2026-01-31', '11000000'],
      [TPL_MONTHLY, '2026-02', '2026-02-28', '11000000'],
      [TPL_MONTHLY, '2026-03', '2026-03-31', '11000000'],
      [TPL_QUARTERLY, '2026-04', '2026-04-10', '33000000'],
    ]);
    expect(res.total30).toBe('11000000');
    expect(res.total60).toBe('22000000');
    expect(res.total90).toBe('66000000');
  });

  it('handles leap-year February clamping (day 31 -> 2028-02-29)', () => {
    const templates: RecurringInvoiceScheduleInput[] = [
      { id: TPL_MONTHLY, frequency: 'monthly', dayOfMonth: 31, currency: 'VND', total: '5500000' },
    ];
    const res = projectRecurringInvoiceInflows(templates, '2028-02-01', 'VND');
    expect(res.items.map((i) => i.dueDate)).toEqual(['2028-02-29', '2028-03-31', '2028-04-30']);
    expect(res.total90).toBe('16500000');
  });

  it('strictly deduplicates against recurring_invoice_generation so already-billed months are never double-counted', () => {
    const templates: RecurringInvoiceScheduleInput[] = [
      { id: TPL_MONTHLY, frequency: 'monthly', dayOfMonth: 20, currency: 'VND', total: '12500000' },
    ];
    const res = projectRecurringInvoiceInflows(templates, '2026-01-15', 'VND', {
      generatedTemplatePeriods: new Set([`${TPL_MONTHLY}:2026-01`, `${TPL_MONTHLY}:2026-02`]),
    });

    expect(res.excludedGeneratedCount).toBe(2);
    expect(res.itemCount).toBe(1);
    expect(res.items.map((i) => [i.period, i.dueDate, i.amount])).toEqual([['2026-03', '2026-03-20', '12500000']]);
    expect(res.total30).toBe('0');
    expect(res.total60).toBe('0');
    expect(res.total90).toBe('12500000');
  });

  it('preserves exact decimal.js precision for 2-decimal global currencies without JS float drift', () => {
    const templates: RecurringInvoiceScheduleInput[] = [
      { id: TPL_USD, frequency: 'monthly', dayOfMonth: 20, currency: 'USD', total: '0.10' },
      { id: TPL_MONTHLY, frequency: 'monthly', dayOfMonth: 20, currency: 'USD', total: '0.20' },
    ];
    const res = projectRecurringInvoiceInflows(templates, '2026-01-15', 'USD');
    // 3 months * (0.10 + 0.20) = 0.90 (exact decimal, never 0.8999999999999999)
    expect(res.total30).toBe('0.3');
    expect(res.total60).toBe('0.6');
    expect(res.total90).toBe('0.9');
  });

  it('recurringInvoiceDedupPeriods excludes prior-year monthly periods and non-overlapping quarters (#13038)', () => {
    const months = ['2026-01', '2026-02', '2026-03', '2026-04'];
    const monthlyOnly = recurringInvoiceDedupPeriods(months, [{ frequency: 'monthly' }]);
    expect(monthlyOnly).toEqual(
      expect.arrayContaining(['2026-01', '2026-02', '2026-03', '2026-04', '2025-Q4', '2026-Q1', '2026-Q2', '2025', '2026']),
    );
    expect(monthlyOnly).toHaveLength(9);
    // Prior-year monthly periods and Q1..Q3 can never overlap 2026-01..2026-04.
    for (let m = 1; m <= 12; m += 1) {
      expect(monthlyOnly).not.toContain(`2025-${String(m).padStart(2, '0')}`);
    }
    expect(monthlyOnly).not.toContain('2025-Q1');
    expect(monthlyOnly).not.toContain('2025-Q2');
    expect(monthlyOnly).not.toContain('2025-Q3');

    // Including a yearly schedule extends forward coverage through 2027-03 but still excludes all prior-year months.
    const withYearly = recurringInvoiceDedupPeriods(months, [{ frequency: 'monthly' }, { frequency: 'yearly' }]);
    expect(withYearly).toContain('2027-03');
    expect(withYearly).toContain('2027-Q1');
    expect(withYearly).toContain('2027');
    expect(withYearly).not.toContain('2025-12');
    expect(withYearly).not.toContain('2025-01');
  });
});

describe('projectScheduledDisbursements (#13049)', () => {
  it('projects queued/in-flight disbursement batch items and excludes cancelled/failed/succeeded rows', () => {
    const rows: ScheduledDisbursementRowInput[] = [
      {
        batchId: BATCH_1,
        itemId: ITEM_1,
        supplierPaymentId: PAY_1,
        purchaseDocumentId: DOC_1,
        partyId: PARTY_1,
        amount: '15000000.0000',
        currency: 'VND',
        status: 'queued',
        provider: 'disbursement_tingee',
        capDate: '2026-01-15',
        holdUntilDate: '2026-01-17',
        payableAfterDate: null,
      },
      {
        batchId: BATCH_1,
        itemId: ITEM_2,
        supplierPaymentId: PAY_2,
        purchaseDocumentId: DOC_2,
        partyId: PARTY_1,
        amount: '25000000.0000',
        currency: 'VND',
        status: 'submitted',
        provider: 'disbursement_sandbox',
        capDate: '2026-01-15',
        holdUntilDate: null,
        payableAfterDate: '2026-02-20',
      },
      {
        batchId: BATCH_1,
        itemId: '0195f000-0000-7000-8000-000000000303',
        supplierPaymentId: '0195f000-0000-7000-8000-000000000403',
        purchaseDocumentId: '0195f000-0000-7000-8000-000000000503',
        partyId: PARTY_1,
        amount: '99000000',
        currency: 'VND',
        status: 'cancelled',
        provider: 'disbursement_tingee',
        capDate: '2026-01-15',
        holdUntilDate: null,
        payableAfterDate: null,
      },
      {
        batchId: BATCH_1,
        itemId: '0195f000-0000-7000-8000-000000000304',
        supplierPaymentId: '0195f000-0000-7000-8000-000000000404',
        purchaseDocumentId: '0195f000-0000-7000-8000-000000000504',
        partyId: PARTY_1,
        amount: '88000000',
        currency: 'VND',
        status: 'succeeded',
        provider: 'disbursement_tingee',
        capDate: '2026-01-15',
        holdUntilDate: null,
        payableAfterDate: null,
      },
    ];

    const res = projectScheduledDisbursements(rows, '2026-01-15', 'VND');
    expect(res.itemCount).toBe(2);
    expect(res.items.map((i) => [i.itemId, i.scheduledDate, i.amount, i.status])).toEqual([
      [ITEM_1, '2026-01-17', '15000000', 'queued'],
      [ITEM_2, '2026-02-20', '25000000', 'submitted'],
    ]);
    expect(res.total30).toBe('15000000');
    expect(res.total60).toBe('40000000');
    expect(res.total90).toBe('40000000');
  });
});

describe('computeTroughWarning & buildCashForecast source toggles (#13049)', () => {
  it('computes critical trough warning date, shortfall, and primary outflow driver', () => {
    const recurringAr = projectRecurringInvoiceInflows(
      [{ id: TPL_MONTHLY, frequency: 'monthly', dayOfMonth: 25, currency: 'VND', total: '20000000' }],
      '2026-01-15',
      'VND',
    );
    const scheduledDisbursements = projectScheduledDisbursements(
      [
        {
          batchId: BATCH_1,
          itemId: ITEM_1,
          supplierPaymentId: PAY_1,
          purchaseDocumentId: DOC_1,
          partyId: PARTY_1,
          amount: '65000000',
          currency: 'VND',
          status: 'queued',
          provider: 'disbursement_tingee',
          capDate: '2026-01-20',
          holdUntilDate: null,
          payableAfterDate: null,
        },
      ],
      '2026-01-15',
      'VND',
    );

    const forecast = buildCashForecast(
      baseForecastInput({
        openingCash: '50000000',
        recurringAr,
        scheduledDisbursements,
      }),
    );

    expect(forecast.low).toEqual({ date: '2026-01-20', balance: '-15000000' });
    expect(forecast.troughWarning).toEqual({
      date: '2026-01-20',
      projectedBalance: '-15000000',
      dayIndex: 5,
      belowZero: true,
      shortfall: '15000000',
      severity: 'critical',
      primaryOutflowSource: 'scheduled_disbursement',
    });
    // After recurring AR arrives on Jan 25 (+20M), Feb 25 (+20M), Mar 25 (+20M): 50M - 65M + 60M = 45M
    expect(forecast.checkpoints[2]?.balance).toBe('45000000');

    // Toggling off scheduled disbursements removes the -65M dip cleanly
    const withoutDisb = buildCashForecast(
      baseForecastInput({
        openingCash: '50000000',
        recurringAr,
        scheduledDisbursements,
        includeScheduledDisbursements: false,
      }),
    );
    expect(withoutDisb.low).toEqual({ date: '2026-01-15', balance: '50000000' });
    expect(withoutDisb.troughWarning?.severity).toBe('healthy');
    expect(withoutDisb.sourceToggles?.scheduledDisbursements).toBe(false);
    expect(withoutDisb.checkpoints[2]?.balance).toBe('110000000');

    // Toggling off recurring AR removes the +60M inflows cleanly
    const withoutRecurringAr = buildCashForecast(
      baseForecastInput({
        openingCash: '50000000',
        recurringAr,
        scheduledDisbursements,
        includeRecurringAr: false,
      }),
    );
    expect(withoutRecurringAr.checkpoints[2]?.balance).toBe('-15000000');
    expect(withoutRecurringAr.sourceToggles?.recurringAr).toBe(false);
  });

  it('flags warning severity when trough stays non-negative but drops below 20% of opening cash', () => {
    const warning = computeTroughWarning({
      today: '2026-01-15',
      openingCash: '100000000',
      series: [
        { date: '2026-01-15', balance: '100000000' },
        { date: '2026-01-16', balance: '15000000' },
        { date: '2026-01-17', balance: '15000000' },
      ],
      items: [{ kind: 'payable', date: '2026-01-16', amount: '85000000', estimated: false }],
    });
    expect(warning).toEqual({
      date: '2026-01-16',
      projectedBalance: '15000000',
      dayIndex: 1,
      belowZero: false,
      shortfall: '0',
      severity: 'warning',
      primaryOutflowSource: 'open_ar_ap',
    });
  });
});

describe('formula-safe CSV export with source tags (#13049)', () => {
  it('neutralizes formula prefixes and emits all four canonical source tags', () => {
    expect(neutralizeForecastCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeForecastCsvFormula('+cmd')).toBe("'+cmd");
    expect(neutralizeForecastCsvFormula('-1+1')).toBe("'-1+1");
    expect(neutralizeForecastCsvFormula('@HYPERLINK("x")')).toBe('\'@HYPERLINK("x")');
    expect(neutralizeForecastCsvFormula('  =1+1')).toBe("'  =1+1");
    expect(neutralizeForecastCsvFormula('\t=1+1')).toBe("'\t=1+1");

    expect(sourceTagForItemKind('entered_in')).toBe('manual');
    expect(sourceTagForItemKind('entered_out')).toBe('manual');
    expect(sourceTagForItemKind('recurring_ar')).toBe('recurring_ar');
    expect(sourceTagForItemKind('scheduled_disbursement')).toBe('scheduled_disbursement');
    expect(sourceTagForItemKind('receipt')).toBe('open_ar_ap');
    expect(sourceTagForItemKind('payable')).toBe('open_ar_ap');

    const csv = buildCashForecastSourcesCsv([
      {
        date: '2026-01-20',
        direction: 'out',
        sourceTag: 'scheduled_disbursement',
        kind: 'scheduled_disbursement',
        amount: '15000000',
        currency: 'VND',
        note: '=1+1 Tingee batch',
      },
      {
        date: '2026-01-25',
        direction: 'in',
        sourceTag: 'recurring_ar',
        kind: 'recurring_ar',
        amount: '20000000',
        currency: 'VND',
        note: 'Retainer cycle 2026-01',
      },
      {
        date: '2026-01-26',
        direction: 'out',
        sourceTag: 'manual',
        kind: 'entered_out',
        amount: '5000000',
        currency: 'VND',
        note: '+Office rent',
      },
      {
        date: '2026-01-28',
        direction: 'in',
        sourceTag: 'open_ar_ap',
        kind: 'receipt',
        amount: '12000000',
        currency: 'VND',
        note: 'Open sales invoice',
      },
    ]);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('date,direction,source_tag,kind,amount,currency,note\r\n');
    expect(csv).toContain("2026-01-20,out,scheduled_disbursement,scheduled_disbursement,15000000,VND,'=1+1 Tingee batch\r\n");
    expect(csv).toContain('2026-01-25,in,recurring_ar,recurring_ar,20000000,VND,Retainer cycle 2026-01\r\n');
    expect(csv).toContain("2026-01-26,out,manual,entered_out,5000000,VND,'+Office rent\r\n");
    expect(csv).toContain('2026-01-28,in,open_ar_ap,receipt,12000000,VND,Open sales invoice\r\n');
  });
});
