// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified Tax Calendar Hub domain engine, FCT Circular 103 deadlines,
// readiness calculation, risk blocker overlay, PII-free Ly facts, and Cash Forecast FCT estimates (#9886).
import { describe, expect, it } from 'vitest';
import {
  FCT_CIRCULAR_103_LEGAL_BASIS,
  applyRiskBlockersToHub,
  buildTaxCalendarBriefFacts,
  buildTaxCalendarHub,
  deriveFctCashForecastEstimates,
  fctDueDate,
  receiptKey,
  resolveFctEventDate,
  resolveTaxCalendarReadiness,
  returnKindForObligation,
  taxCalendarBounds,
  type FctAssessmentCalendarInput,
} from '../src/domain/tax-calendar-hub.ts';
import { buildCashForecast, type CashForecastInput } from '../src/domain/cash-forecast.ts';

const ENTITY = '0192f0aa-1111-7222-8333-944445555777';
const TODAY = '2026-10-10';

describe('FCT Circular 103/2014/TT-BTC deadline derivation (#9886)', () => {
  it('resolves eventDate priority: supplier_payment -> journal_entry -> purchase_document -> created_at', () => {
    expect(
      resolveFctEventDate({
        supplierPaymentDate: '2026-10-05',
        journalEntryDate: '2026-10-04',
        invoiceDate: '2026-10-03',
        createdAtVnDate: '2026-10-02',
      }),
    ).toEqual({ eventDate: '2026-10-05', source: 'supplier_payment' });

    expect(
      resolveFctEventDate({
        supplierPaymentDate: null,
        journalEntryDate: '2026-10-04',
        invoiceDate: '2026-10-03',
        createdAtVnDate: '2026-10-02',
      }),
    ).toEqual({ eventDate: '2026-10-04', source: 'journal_entry' });

    expect(
      resolveFctEventDate({
        supplierPaymentDate: null,
        journalEntryDate: null,
        invoiceDate: '2026-10-03',
        createdAtVnDate: '2026-10-02',
      }),
    ).toEqual({ eventDate: '2026-10-03', source: 'purchase_document' });

    expect(
      resolveFctEventDate({
        supplierPaymentDate: null,
        journalEntryDate: null,
        invoiceDate: null,
        createdAtVnDate: '2026-10-02',
      }),
    ).toEqual({ eventDate: '2026-10-02', source: 'created_at' });
  });

  it('computes per_occurrence (+10 days) and monthly (20th of next month) with working-day shift', () => {
    // 2026-10-05 + 10d = 2026-10-15 (Thursday)
    expect(fctDueDate('2026-10-05', 'per_occurrence')).toBe('2026-10-15');
    // 2026-10-07 + 10d = 2026-10-17 (Saturday) -> shifted to Monday 2026-10-19
    expect(fctDueDate('2026-10-07', 'per_occurrence')).toBe('2026-10-19');
    // Monthly for 2026-10-05 -> 2026-11-20 (Friday)
    expect(fctDueDate('2026-10-05', 'monthly')).toBe('2026-11-20');
    // Monthly across year boundary: 2026-12-12 -> 2027-01-20 (Wednesday)
    expect(fctDueDate('2026-12-12', 'monthly')).toBe('2027-01-20');
  });

  it('maps return kinds for company and household entities', () => {
    expect(returnKindForObligation('vat_return', 'company')).toBe('vat_01_gtgt');
    expect(returnKindForObligation('vat_return', 'household')).toBe('vat_01_cnkd');
    expect(returnKindForObligation('pit_withholding', 'company')).toBe('pit_05_kk');
    expect(returnKindForObligation('pit_finalization', 'company')).toBe('pit_05_qtt');
    expect(returnKindForObligation('cit_finalization', 'company')).toBe('cit_03_tndn');
    expect(returnKindForObligation('financial_statements', 'company')).toBe('fs_annual');
    expect(returnKindForObligation('fct_withholding', 'company')).toBe('fct_01_ntnn');
    expect(returnKindForObligation('cit_provisional', 'company')).toBeNull();
  });
});

describe('buildTaxCalendarHub unified timeline & readiness (#9886)', () => {
  const sampleFct: FctAssessmentCalendarInput[] = [
    {
      id: '0192f0aa-2222-7222-8333-944445555001',
      period: '2026-10',
      status: 'posted',
      citAmountVnd: '5000000',
      vatAmountVnd: '5000000',
      supplierPaymentDate: '2026-10-05',
      journalEntryDate: '2026-10-04',
      invoiceDate: '2026-10-01',
      createdAtVnDate: '2026-10-01',
    },
    {
      id: '0192f0aa-2222-7222-8333-944445555002',
      period: '2026-10',
      status: 'voided',
      citAmountVnd: '99999999',
      vatAmountVnd: '0',
      supplierPaymentDate: '2026-10-05',
      journalEntryDate: null,
      invoiceDate: null,
      createdAtVnDate: '2026-10-05',
    },
  ];

  it('merges statutory dues and FCT assessments in 90d horizon and computes decimal totals', () => {
    const hub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: {
        obligations: ['pit_withholding', 'cit_provisional'],
        vatFilingPeriod: 'month',
        pitFilingPeriod: 'month',
        fiscalYearEndMonth: 12,
        since: '2026-09-01',
      },
      doneKeys: new Set(['vat_return:2026-08']),
      receiptsByKey: new Map([
        [
          receiptKey('pit_05_kk', '2026-08'),
          {
            id: '0192f0aa-3333-7222-8333-944445555001',
            fileId: '0192f0aa-4444-7222-8333-944445555001',
            receiptNumber: 'TB-2026-08',
            submittedOn: '2026-09-19',
          },
        ],
      ]),
      canMarkObligation: (o) => o !== 'fct_withholding',
      fctAssessments: sampleFct,
      supplements: new Map([
        ['vat_return:2026-09', { estimatedAmountVnd: '12500000', blockerCount: 1, readinessNotes: ['vat_ledger_mismatch'] }],
        ['pit_withholding:2026-09', { estimatedAmountVnd: '3200000' }],
      ]),
    });

    const fctItem = hub.items.find((i) => i.obligation === 'fct_withholding');
    expect(fctItem).toBeDefined();
    expect(fctItem?.dueDate).toBe('2026-10-15');
    expect(fctItem?.daysLeft).toBe(5);
    expect(fctItem?.estimatedAmountVnd).toBe('10000000');
    expect(fctItem?.legalBasis).toBe(FCT_CIRCULAR_103_LEGAL_BASIS);
    expect(fctItem?.readiness).toBe('attention'); // due within 7 days
    expect(fctItem?.fctMeta?.assessmentCount).toBe(1); // voided row excluded
    expect(fctItem?.fctMeta?.eventDateSource).toBe('supplier_payment');

    const vatSep = hub.items.find((i) => i.obligation === 'vat_return' && i.period === '2026-09');
    expect(vatSep?.readiness).toBe('blocked');
    expect(vatSep?.blockerCount).toBe(1);
    expect(vatSep?.estimatedAmountVnd).toBe('12500000');

    // Past completed items (2026-08) are omitted from 90d horizon
    expect(hub.items.find((i) => i.period === '2026-08')).toBeUndefined();

    expect(hub.summary.fctOpenCount).toBe(1);
    expect(hub.summary.estimatedFctOutflowVnd).toBe('10000000');
    expect(hub.summary.estimatedOpenOutflowVnd).toBe('25700000'); // 10M + 12.5M + 3.2M
  });

  it('supports annual horizon bounds YYYY-01-01..YYYY-12-31 and overlays risk blockers', () => {
    const bounds = taxCalendarBounds(TODAY, 'year', 2026);
    expect(bounds.from).toBe('2026-01-01');
    expect(bounds.to).toBe('2026-12-31');

    const hub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: 'year',
      year: 2026,
      fctCadence: 'monthly',
      profile: {
        obligations: ['cit_finalization', 'financial_statements'],
        vatFilingPeriod: 'month',
        pitFilingPeriod: null,
        fiscalYearEndMonth: 12,
        since: '2026-06-01',
      },
      doneKeys: new Set(),
      receiptsByKey: new Map(),
      canMarkObligation: () => true,
      fctAssessments: sampleFct,
    });

    // Mid-year profile (since 2026-06-01): earlier months of 2026 (due before 2026-06-01) are not reported as false overdue.
    expect(hub.items.some((i) => i.dueDate < '2026-06-01')).toBe(false);
    // Monthly FCT for 2026-10-05 -> due 2026-11-20
    const fctItem = hub.items.find((i) => i.obligation === 'fct_withholding');
    expect(fctItem?.dueDate).toBe('2026-11-20');
    expect(fctItem?.fctMeta?.cadence).toBe('monthly');

    // Overlay month-end risk audit hard blocker on 2026-09
    const enriched = applyRiskBlockersToHub(
      hub,
      new Map([['2026-09', { hardBlockers: 2, nonHardFindings: 1 }]]),
    );
    const vatSep = enriched.items.find((i) => i.obligation === 'vat_return' && i.period === '2026-09');
    expect(vatSep?.blockerCount).toBe(2);
    expect(vatSep?.attentionCount).toBe(1);
    expect(vatSep?.readiness).toBe('blocked');
  });

  it('builds strictly PII-free Ly brief facts (no amounts, names, tax codes, or receipt numbers)', () => {
    const hub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: {
        obligations: ['pit_withholding'],
        vatFilingPeriod: 'month',
        pitFilingPeriod: 'month',
        fiscalYearEndMonth: 12,
        since: '2026-09-01',
      },
      doneKeys: new Set(),
      receiptsByKey: new Map(),
      canMarkObligation: () => true,
      fctAssessments: sampleFct,
      supplements: new Map([['vat_return:2026-09', { estimatedAmountVnd: '88888888' }]]),
    });

    const facts = buildTaxCalendarBriefFacts(hub, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('88888888');
    expect(serialized).not.toContain('10000000');
    expect(facts.urgentItems.length).toBeGreaterThan(0);
    expect(facts.urgentItems.length).toBeLessThanOrEqual(5);
  });

  it('does not generate a year of false overdue VAT returns when tax_profile has never been saved (since === null)', () => {
    const bounds = taxCalendarBounds(TODAY, '90d', undefined, null);
    expect(bounds.recurringFrom).toBe(TODAY);

    const hub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: {
        obligations: [],
        vatFilingPeriod: 'month',
        pitFilingPeriod: null,
        fiscalYearEndMonth: 12,
        since: null,
      },
      doneKeys: new Set(),
      receiptsByKey: new Map(),
      canMarkObligation: () => true,
      fctAssessments: [],
    });

    expect(hub.summary.overdueCount).toBe(0);
    expect(hub.items.every((i) => i.dueDate >= TODAY)).toBe(true);
  });

  it('skips prior periods for a newly created non-default legal entity', () => {
    const hub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      entityIsDefault: false,
      entityCreatedVnDate: '2026-10-01',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: {
        obligations: [],
        vatFilingPeriod: 'month',
        pitFilingPeriod: null,
        fiscalYearEndMonth: 12,
        since: '2026-01-01',
      },
      doneKeys: new Set(),
      receiptsByKey: new Map(),
      canMarkObligation: () => true,
      fctAssessments: [],
    });

    // 2026-09 ended 2026-09-30 < 2026-10-01 -> skipped for this non-default entity.
    expect(hub.items.find((i) => i.period === '2026-09')).toBeUndefined();
    expect(hub.items.find((i) => i.period === '2026-10')).toBeDefined();
  });

  it('resolves readiness priority correctly', () => {
    expect(
      resolveTaxCalendarReadiness({ hasReceipt: true, doneMarked: false, blockerCount: 3, attentionCount: 1, overdue: true, daysLeft: -5 }),
    ).toEqual({ readiness: 'receipt_stored', filingStatus: 'receipt_stored' });
    expect(
      resolveTaxCalendarReadiness({ hasReceipt: false, doneMarked: true, blockerCount: 2, attentionCount: 0, overdue: true, daysLeft: -2 }),
    ).toEqual({ readiness: 'filed', filingStatus: 'filed' });
    expect(
      resolveTaxCalendarReadiness({ hasReceipt: false, doneMarked: false, blockerCount: 1, attentionCount: 0, overdue: false, daysLeft: 20 }),
    ).toEqual({ readiness: 'blocked', filingStatus: 'not_filed' });
    expect(
      resolveTaxCalendarReadiness({ hasReceipt: false, doneMarked: false, blockerCount: 0, attentionCount: 0, overdue: false, daysLeft: 5 }),
    ).toEqual({ readiness: 'attention', filingStatus: 'not_filed' });
    expect(
      resolveTaxCalendarReadiness({ hasReceipt: false, doneMarked: false, blockerCount: 0, attentionCount: 0, overdue: false, daysLeft: 20 }),
    ).toEqual({ readiness: 'ready', filingStatus: 'not_filed' });
  });
});

describe('Cash Forecast FCT integration (#9886)', () => {
  it('derives FCT cash-forecast estimates and markers, skips receipted/voided rows, and feeds up to 6 estimates into buildCashForecast', () => {
    const assessments: FctAssessmentCalendarInput[] = [
      {
        id: '0192f0aa-5555-7222-8333-944445555001',
        period: '2026-10',
        status: 'posted',
        citAmountVnd: '3000000',
        vatAmountVnd: '2000000',
        supplierPaymentDate: '2026-10-15', // later event after 2026-10-12 receipt -> stays OPEN (due 2026-10-26)
        journalEntryDate: null,
        invoiceDate: null,
        createdAtVnDate: '2026-10-15',
      },
      {
        id: '0192f0aa-5555-7222-8333-944445555002',
        period: '2026-10',
        status: 'posted',
        contractMode: 'net',
        citAmountVnd: '4000000',
        vatAmountVnd: '1000000',
        supplierPaymentDate: '2026-10-06', // covered by 2026-10-12 receipt -> skipped
        journalEntryDate: null,
        invoiceDate: null,
        createdAtVnDate: '2026-10-06',
      },
      {
        id: '0192f0aa-5555-7222-8333-944445555003',
        period: '2026-10',
        status: 'draft',
        contractMode: 'gross',
        citAmountVnd: '2000000',
        vatAmountVnd: '2000000',
        supplierPaymentDate: '2026-10-16', // draft GROSS still in TK 331 -> skipped to avoid double-counting
        journalEntryDate: null,
        invoiceDate: null,
        createdAtVnDate: '2026-10-16',
      },
    ];

    const receiptsByKey = new Map([
      [
        receiptKey('fct_01_ntnn', '2026-10'),
        {
          id: '0192f0aa-6666-7222-8333-944445555001',
          fileId: '0192f0aa-7777-7222-8333-944445555001',
          receiptNumber: 'TB-FCT-10',
          submittedOn: '2026-10-12',
        },
      ],
    ]);

    const derived = deriveFctCashForecastEstimates(assessments, receiptsByKey, TODAY, 90);
    // 2026-10-15 + 10d = 2026-10-25 (Sunday) -> shifted to Monday 2026-10-26
    expect(derived.estimates).toEqual([
      {
        kind: 'fct_payable',
        obligation: 'fct_withholding',
        period: '2026-10',
        dueDate: '2026-10-26',
        amount: '5000000',
        source: 'derived_tax',
      },
    ]);
    expect(derived.markers).toEqual([
      { obligation: 'fct_withholding', period: '2026-10', dueDate: '2026-10-26' },
    ]);
    expect(derived.truncated).toBe(false);

    const input: CashForecastInput = {
      legalEntityId: ENTITY,
      today: TODAY,
      openingCash: '50000000',
      empty: false,
      receivables: [],
      unlinkedReceivables: '0',
      payables: [],
      unlinkedPayables: '0',
      approvedPayments: [],
      taxMarkers: derived.markers,
      taxEstimates: [
        ...derived.estimates,
        { kind: 'vat_payable', obligation: 'vat_return', period: '2026-09', dueDate: '2026-10-20', amount: '10000000', source: 'derived_tax' },
        { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: '2026-11-02', amount: '8000000', source: 'derived_tax' },
      ],
      includeTaxEstimates: true,
      entered: [],
      truncated: false,
    };

    const forecast = buildCashForecast(input);
    expect(forecast.taxEstimates).toHaveLength(3);
    expect(forecast.taxEstimates[0]?.kind).toBe('vat_payable');
    expect(forecast.taxEstimates[1]?.kind).toBe('fct_payable');
    expect(forecast.series.find((d) => d.date === '2026-10-20')?.balance).toBe('40000000');
    expect(forecast.series.find((d) => d.date === '2026-10-26')?.balance).toBe('35000000');
    expect(forecast.series.find((d) => d.date === '2026-11-02')?.balance).toBe('27000000');
  });

  it('matches FCT 01/NTNN receipts filed in payment month (eventDate.slice(0, 7) != a.period) across per_occurrence, monthly, and CashForecast (#9985)', () => {
    const crossMonthAssessment: FctAssessmentCalendarInput = {
      id: '0192f0aa-5555-7222-8333-944445555101',
      period: '2026-09',
      status: 'posted',
      contractMode: 'net',
      citAmountVnd: '2500000',
      vatAmountVnd: '2500000',
      supplierPaymentDate: '2026-10-05', // paid in month M+1 (2026-10), due 2026-10-15 (per_occurrence) / 2026-11-20 (monthly)
      journalEntryDate: '2026-09-28',
      invoiceDate: '2026-09-25',
      createdAtVnDate: '2026-09-25',
    };

    const paymentMonthReceipt = {
      id: '0192f0aa-6666-7222-8333-944445555102',
      fileId: '0192f0aa-7777-7222-8333-944445555102',
      receiptNumber: 'TB-FCT-2026-10',
      submittedOn: '2026-10-08',
    };

    const receiptsByKey = new Map([[receiptKey('fct_01_ntnn', '2026-10'), paymentMonthReceipt]]);

    // per_occurrence cadence: covered by payment-month receipt
    const perOccHub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: { obligations: [], vatFilingPeriod: null, pitFilingPeriod: null, fiscalYearEndMonth: 12, since: '2026-09-01' },
      doneKeys: new Set(),
      receiptsByKey,
      canMarkObligation: () => false,
      fctAssessments: [crossMonthAssessment],
    });
    const perOccItem = perOccHub.items.find((i) => i.obligation === 'fct_withholding');
    expect(perOccItem?.filingStatus).toBe('receipt_stored');
    expect(perOccItem?.receipt?.id).toBe(paymentMonthReceipt.id);
    expect(perOccHub.summary.fctOpenCount).toBe(0);
    expect(perOccHub.summary.estimatedFctOutflowVnd).toBe('0');

    // monthly cadence: covered by payment-month receipt
    const monthlyHub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'monthly',
      profile: { obligations: [], vatFilingPeriod: null, pitFilingPeriod: null, fiscalYearEndMonth: 12, since: '2026-09-01' },
      doneKeys: new Set(),
      receiptsByKey,
      canMarkObligation: () => false,
      fctAssessments: [crossMonthAssessment],
    });
    const monthlyItem = monthlyHub.items.find((i) => i.obligation === 'fct_withholding');
    expect(monthlyItem?.filingStatus).toBe('receipt_stored');
    expect(monthlyItem?.receipt?.id).toBe(paymentMonthReceipt.id);

    // CashForecast: excluded from unpaid outflows and markers
    const forecast = deriveFctCashForecastEstimates([crossMonthAssessment], receiptsByKey, TODAY, 90);
    expect(forecast.estimates).toHaveLength(0);
    expect(forecast.markers).toHaveLength(0);

    // When both assessment-period and payment-month receipts are valid (>= eventDate), picks the latest submittedOn
    const bothReceipts = new Map([
      [
        receiptKey('fct_01_ntnn', '2026-09'),
        {
          id: '0192f0aa-6666-7222-8333-944445555103',
          fileId: '0192f0aa-7777-7222-8333-944445555103',
          receiptNumber: 'TB-FCT-2026-09-OLDER',
          submittedOn: '2026-10-06',
        },
      ],
      [receiptKey('fct_01_ntnn', '2026-10'), paymentMonthReceipt],
    ]);
    const latestHub = buildTaxCalendarHub({
      legalEntityId: ENTITY,
      entityKind: 'company',
      today: TODAY,
      horizon: '90d',
      fctCadence: 'per_occurrence',
      profile: { obligations: [], vatFilingPeriod: null, pitFilingPeriod: null, fiscalYearEndMonth: 12, since: '2026-09-01' },
      doneKeys: new Set(),
      receiptsByKey: bothReceipts,
      canMarkObligation: () => false,
      fctAssessments: [crossMonthAssessment],
    });
    expect(latestHub.items.find((i) => i.obligation === 'fct_withholding')?.receipt?.id).toBe(paymentMonthReceipt.id);

    // A payment-month receipt submitted BEFORE eventDate does NOT cover the assessment
    const tooEarlyReceipts = new Map([
      [
        receiptKey('fct_01_ntnn', '2026-10'),
        { ...paymentMonthReceipt, submittedOn: '2026-10-04' },
      ],
    ]);
    const openForecast = deriveFctCashForecastEstimates([crossMonthAssessment], tooEarlyReceipts, TODAY, 90);
    expect(openForecast.estimates).toHaveLength(1);
    expect(openForecast.estimates[0]?.amount).toBe('5000000');
  });
});
