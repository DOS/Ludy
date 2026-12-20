// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Wave 6C-1A auto-populated cash forecast (#10610):
// recurring fixed-expense projection, latest payroll derivation from TK 334/338,
// deduplication against paid/manual items, 30-day cash-dip detection, and zero-state 1-person company.
import { describe, expect, it } from 'vitest';
import type { CashForecastTaxEstimate } from '@ludy/kernel-contract';
import {
  buildCashForecast,
  derivePayrollBaseline,
  horizonMonths,
  projectPayrollEstimate,
  projectRecurringExpenses,
  type CashForecastInput,
  type EnteredForecastItem,
  type PayrollLedgerRow,
  type RecurringExpenseSchedule,
} from '../src/domain/cash-forecast.ts';

const TODAY = '2026-10-10';
const ENTITY = '0192f0aa-1111-7222-8333-944445555777';
const TPL_RENT = '0192f0aa-aaaa-7222-8333-944445555001';
const TPL_SAAS = '0192f0aa-bbbb-7222-8333-944445555002';
const TPL_PAYROLL = '0192f0aa-cccc-7222-8333-944445555003';
const PARTY_LANDLORD = '0192f0aa-dddd-7222-8333-944445555004';

function baseInput(over: Partial<CashForecastInput> = {}): CashForecastInput {
  return {
    legalEntityId: ENTITY,
    today: TODAY,
    openingCash: '100000000',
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

describe('horizonMonths (#10610)', () => {
  it('lists calendar months overlapping the 90-day horizon across year boundaries', () => {
    expect(horizonMonths('2026-10-10', 90)).toEqual(['2026-10', '2026-11', '2026-12', '2027-01']);
    expect(horizonMonths('2026-01-31', 30)).toEqual(['2026-01', '2026-02', '2026-03']);
  });
});

describe('projectRecurringExpenses (#10610)', () => {
  const rentTpl: RecurringExpenseSchedule = {
    id: TPL_RENT,
    category: 'rent',
    amount: '15000000',
    partyId: PARTY_LANDLORD,
    expenseAccount: '6422',
    dayOfMonth: 15,
  };
  const saasTpl: RecurringExpenseSchedule = {
    id: TPL_SAAS,
    category: 'saas_software',
    amount: '2500000',
    partyId: null,
    expenseAccount: '6427',
    dayOfMonth: 31,
  };

  it('projects active templates across 90 days and clamps day 31 without drifting', () => {
    const out = projectRecurringExpenses([rentTpl, saasTpl], TODAY, []);
    // Window: 2026-10-10 .. 2027-01-08.
    // rent (day 15): 2026-10-15, 2026-11-15, 2026-12-15 (2027-01-15 is outside 90 days).
    // saas (day 31): 2026-10-31, 2026-11-30 (clamped), 2026-12-31 (restored).
    expect(out.map((r) => [r.templateId, r.period, r.dueDate, r.amount])).toEqual([
      [TPL_RENT, '2026-10', '2026-10-15', '15000000'],
      [TPL_SAAS, '2026-10', '2026-10-31', '2500000'],
      [TPL_RENT, '2026-11', '2026-11-15', '15000000'],
      [TPL_SAAS, '2026-11', '2026-11-30', '2500000'],
      [TPL_RENT, '2026-12', '2026-12-15', '15000000'],
      [TPL_SAAS, '2026-12', '2026-12-31', '2500000'],
    ]);
  });

  it('deduplicates against executed generations, posted party/account vouchers, and manual items', () => {
    const manualRent: EnteredForecastItem = {
      category: 'rent',
      direction: 'out',
      amount: '15000000',
      firstDate: '2026-11-15',
      recurrence: 'once',
      endDate: null,
    };
    const out = projectRecurringExpenses([rentTpl, saasTpl], TODAY, [manualRent], {
      // 2026-10 rent already posted via recurring generation.
      postedTemplatePeriods: new Set([`${TPL_RENT}:2026-10`]),
      // 2026-12 rent already has a posted purchase document for the landlord.
      postedPartyAmounts: [{ partyId: PARTY_LANDLORD, period: '2026-12', amount: '15000000.00' }],
      // 2026-10 SaaS already has a direct voucher debiting 6427 for 2,500,000.
      postedAccountAmounts: [{ expenseAccount: '6427', period: '2026-10', amount: '2500000' }],
    });
    // Rent: Oct deduped (generation), Nov deduped (manual), Dec deduped (party doc) -> 0 rent occurrences.
    // SaaS: Oct deduped (account voucher), Nov & Dec remain.
    expect(out.map((r) => [r.templateId, r.period, r.dueDate])).toEqual([
      [TPL_SAAS, '2026-11', '2026-11-30'],
      [TPL_SAAS, '2026-12', '2026-12-31'],
    ]);
  });

  it('does not deduplicate a recurring template against an unrelated manual item of a different amount on the same date', () => {
    const unrelatedManual: EnteredForecastItem = {
      category: 'other',
      direction: 'out',
      amount: '999000',
      firstDate: '2026-10-31',
      recurrence: 'once',
      endDate: null,
    };
    const out = projectRecurringExpenses([saasTpl], TODAY, [unrelatedManual], undefined, 30);
    expect(out).toHaveLength(1);
    expect(out[0]?.dueDate).toBe('2026-10-31');
    expect(out[0]?.amount).toBe('2500000');
  });

  it('consumes each posted voucher once when two templates share the same account and amount', () => {
    const dupA: RecurringExpenseSchedule = { ...saasTpl, id: '0192f0aa-0001-7222-8333-944445555001', dayOfMonth: 12 };
    const dupB: RecurringExpenseSchedule = { ...saasTpl, id: '0192f0aa-0002-7222-8333-944445555002', dayOfMonth: 12 };
    const out = projectRecurringExpenses([dupA, dupB], TODAY, [], {
      postedTemplatePeriods: new Set(),
      postedPartyAmounts: [],
      postedAccountAmounts: [{ expenseAccount: '6427', period: '2026-10', amount: '2500000' }],
    }, 10);
    // Only one of the two templates is deduped in 2026-10.
    expect(out).toHaveLength(1);
    expect(out[0]?.templateId).toBe(dupB.id);
  });

  it('does not let an unrelated-party voucher in postedAccountAmounts suppress a party-bound template, while still allowing a partyless voucher', () => {
    const otherParty = '0192f0aa-eeee-7222-8333-944445555099';
    const out = projectRecurringExpenses([rentTpl], TODAY, [], {
      postedTemplatePeriods: new Set(),
      postedPartyAmounts: [],
      postedAccountAmounts: [
        // Unrelated party paid 15M on 6422 in Oct -> must NOT suppress PARTY_LANDLORD's Oct rent.
        { expenseAccount: '6422', period: '2026-10', amount: '15000000', partyId: otherParty },
        // Partyless direct voucher paid 15M on 6422 in Nov -> still deduplicates Nov rent.
        { expenseAccount: '6422', period: '2026-11', amount: '15000000', partyId: null },
      ],
    });
    expect(out.map((r) => [r.templateId, r.period, r.dueDate])).toEqual([
      [TPL_RENT, '2026-10', '2026-10-15'],
      [TPL_RENT, '2026-12', '2026-12-15'],
    ]);
  });
});

describe('derivePayrollBaseline & projectPayrollEstimate (#10610)', () => {
  it('returns clean zero-state for a 1-person company with no payroll history', () => {
    const est = projectPayrollEstimate([], TODAY, [], []);
    expect(est).toEqual({
      baselinePeriod: null,
      payDayOfMonth: 31,
      monthlyNetPay: '0',
      monthlyStatutoryInsurance: '0',
      monthlyTotal: '0',
      occurrences: [],
    });
  });

  it('derives monthly net pay and statutory insurance from latest cash-settled payroll and projects on normal pay day', () => {
    const rows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-08-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '45000000',
        wagesNetCredit: '-45000000',
        insuranceDebit: '11500000',
        insuranceNetCredit: '-11500000',
      },
    ];
    const baseline = derivePayrollBaseline(rows);
    expect(baseline.baselinePeriod).toBe('2026-09');
    expect(baseline.payDayOfMonth).toBe(25);
    expect(baseline.monthlyNetPay).toBe('45000000');
    expect(baseline.monthlyStatutoryInsurance).toBe('11500000');
    expect(baseline.monthlyTotal).toBe('56500000');

    const est = projectPayrollEstimate(rows, TODAY, [], []);
    expect(est.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '45000000', statutoryInsuranceAmount: '11500000', totalAmount: '56500000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '45000000', statutoryInsuranceAmount: '11500000', totalAmount: '56500000', source: 'payroll_estimate' },
      { period: '2026-12', dueDate: '2026-12-25', netPayAmount: '45000000', statutoryInsuranceAmount: '11500000', totalAmount: '56500000', source: 'payroll_estimate' },
    ]);
  });

  it('falls back to latest net accrual (Cr 334 - Dr 334) defaulting to end-of-month when no cash settlement exists yet', () => {
    const rows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-30',
        isCashSettlement: false,
        wagesDebit: '5000000',
        wagesNetCredit: '30000000',
        insuranceDebit: '0',
        insuranceNetCredit: '8000000',
      },
    ];
    const est = projectPayrollEstimate(rows, TODAY, [], []);
    expect(est.baselinePeriod).toBe('2026-09');
    expect(est.payDayOfMonth).toBe(31);
    expect(est.monthlyTotal).toBe('38000000');
    expect(est.occurrences.map((o) => o.dueDate)).toEqual(['2026-10-31', '2026-11-30', '2026-12-31']);
  });

  it('deduplicates against already-paid current-month payroll, manual payroll/insurance items, and payroll_bhxh recurring templates', () => {
    const rows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '45000000',
        wagesNetCredit: '-45000000',
        insuranceDebit: '11500000',
        insuranceNetCredit: '-11500000',
      },
      // Current month wages already paid early on Oct 8 (insurance still unpaid).
      {
        entryDate: '2026-10-08',
        isCashSettlement: true,
        wagesDebit: '45000000',
        wagesNetCredit: '-45000000',
        insuranceDebit: '0',
        insuranceNetCredit: '0',
      },
    ];
    const manualNovPayroll: EnteredForecastItem = {
      category: 'payroll',
      direction: 'out',
      amount: '50000000',
      firstDate: '2026-11-25',
      recurrence: 'once',
      endDate: null,
    };
    const decRecurringPayroll = [
      {
        templateId: TPL_PAYROLL,
        category: 'payroll_bhxh' as const,
        period: '2026-12',
        dueDate: '2026-12-25',
        amount: '56500000',
        source: 'recurring_template' as const,
      },
    ];
    const est = projectPayrollEstimate(rows, TODAY, [manualNovPayroll], decRecurringPayroll);
    // Baseline stays on completed prior month 2026-09 (day 25, 45M + 11.5M):
    // Oct wages already settled on Oct 8 -> only 11.5M insurance projected on Oct 25;
    // Nov has manual payroll -> only 11.5M insurance projected on Nov 25;
    // Dec is covered by payroll_bhxh recurring template -> skipped.
    expect(est.baselinePeriod).toBe('2026-09');
    expect(est.payDayOfMonth).toBe(25);
    expect(est.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '0', statutoryInsuranceAmount: '11500000', totalAmount: '11500000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '0', statutoryInsuranceAmount: '11500000', totalAmount: '11500000', source: 'payroll_estimate' },
    ]);
  });

  it('keeps prior completed month baseline and subtracts a mid-month partial wage advance rather than shrinking future months', () => {
    const rows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '45000000',
        wagesNetCredit: '-45000000',
        insuranceDebit: '11500000',
        insuranceNetCredit: '-11500000',
      },
      // Mid-month partial wage advance (5M on Oct 5) and partial insurance (4M on Oct 5).
      {
        entryDate: '2026-10-05',
        isCashSettlement: true,
        wagesDebit: '5000000',
        wagesNetCredit: '-5000000',
        insuranceDebit: '4000000',
        insuranceNetCredit: '-4000000',
      },
    ];
    const est = projectPayrollEstimate(rows, TODAY, [], [], 60);
    // Baseline stays 2026-09 (45M + 11.5M on day 25); Oct projects remaining 40M + 7.5M; Nov projects full 45M + 11.5M.
    expect(est.baselinePeriod).toBe('2026-09');
    expect(est.payDayOfMonth).toBe(25);
    expect(est.monthlyNetPay).toBe('45000000');
    expect(est.monthlyStatutoryInsurance).toBe('11500000');
    expect(est.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '40000000', statutoryInsuranceAmount: '7500000', totalAmount: '47500000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '45000000', statutoryInsuranceAmount: '11500000', totalAmount: '56500000', source: 'payroll_estimate' },
    ]);

    // Verify partial manual payroll item subtracts only its amount (does not wipe out the entire month).
    const partialManualPayroll: EnteredForecastItem = {
      category: 'payroll',
      direction: 'out',
      amount: '10000000',
      firstDate: '2026-11-15',
      recurrence: 'once',
      endDate: null,
    };
    const estWithPartialManual = projectPayrollEstimate(rows, TODAY, [partialManualPayroll], [], 60);
    expect(estWithPartialManual.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '40000000', statutoryInsuranceAmount: '7500000', totalAmount: '47500000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '35000000', statutoryInsuranceAmount: '11500000', totalAmount: '46500000', source: 'payroll_estimate' },
    ]);
  });

  it('guards against one-off outlier payroll months (> 1.5x adjacent prior month) while accepting normal growth under 1.5x', () => {
    const outlierRows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-08-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
      // 2026-09 includes a 2x bonus / catch-up (> 1.5x adjacent prior month 2026-08).
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '85000000',
        wagesNetCredit: '-85000000',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
    ];
    const outlierBaseline = derivePayrollBaseline(outlierRows, TODAY);
    expect(outlierBaseline.baselinePeriod).toBe('2026-08');
    expect(outlierBaseline.monthlyNetPay).toBe('40000000');

    // Normal hiring/raise growth under 1.5x (40M -> 55M = 1.375x) is accepted immediately.
    const growthRows: PayrollLedgerRow[] = [
      outlierRows[0] as PayrollLedgerRow,
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '55000000',
        wagesNetCredit: '-55000000',
        insuranceDebit: '13000000',
        insuranceNetCredit: '-13000000',
      },
    ];
    const growthBaseline = derivePayrollBaseline(growthRows, TODAY);
    expect(growthBaseline.baselinePeriod).toBe('2026-09');
    expect(growthBaseline.monthlyNetPay).toBe('55000000');
  });

  it('preserves unpaid statutory insurance due later in the month after wage pay day has passed', () => {
    const rows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '0',
        insuranceNetCredit: '0',
      },
      {
        entryDate: '2026-09-30',
        isCashSettlement: true,
        wagesDebit: '0',
        wagesNetCredit: '0',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
      // Current month (2026-10): wages paid on Oct 25, today is Oct 27, insurance still unpaid and due Oct 30.
      {
        entryDate: '2026-10-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '0',
        insuranceNetCredit: '0',
      },
    ];
    const est = projectPayrollEstimate(rows, '2026-10-27', [], [], 10);
    expect(est.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-30', netPayAmount: '0', statutoryInsuranceAmount: '10000000', totalAmount: '10000000', source: 'payroll_estimate' },
    ]);
  });

  it('splits wages and statutory insurance onto separate due dates sorted chronologically when paid on different days (P1-1)', () => {
    // Wages paid on day 25, BHXH paid on day 30.
    const rowsWagesFirst: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '0',
        insuranceNetCredit: '0',
      },
      {
        entryDate: '2026-09-30',
        isCashSettlement: true,
        wagesDebit: '0',
        wagesNetCredit: '0',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
    ];
    const estWagesFirst = projectPayrollEstimate(rowsWagesFirst, TODAY, [], [], 60);
    expect(estWagesFirst.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '40000000', statutoryInsuranceAmount: '0', totalAmount: '40000000', source: 'payroll_estimate' },
      { period: '2026-10', dueDate: '2026-10-30', netPayAmount: '0', statutoryInsuranceAmount: '10000000', totalAmount: '10000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '40000000', statutoryInsuranceAmount: '0', totalAmount: '40000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-30', netPayAmount: '0', statutoryInsuranceAmount: '10000000', totalAmount: '10000000', source: 'payroll_estimate' },
    ]);

    // Insurance paid earlier in the month (day 5) than wages (day 25) -> occurrences sorted by dueDate!
    const rowsInsFirst: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-05',
        isCashSettlement: true,
        wagesDebit: '0',
        wagesNetCredit: '0',
        insuranceDebit: '10000000',
        insuranceNetCredit: '-10000000',
      },
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '40000000',
        wagesNetCredit: '-40000000',
        insuranceDebit: '0',
        insuranceNetCredit: '0',
      },
    ];
    const estInsFirst = projectPayrollEstimate(rowsInsFirst, '2026-10-01', [], [], 60);
    expect(estInsFirst.occurrences).toEqual([
      { period: '2026-10', dueDate: '2026-10-05', netPayAmount: '0', statutoryInsuranceAmount: '10000000', totalAmount: '10000000', source: 'payroll_estimate' },
      { period: '2026-10', dueDate: '2026-10-25', netPayAmount: '40000000', statutoryInsuranceAmount: '0', totalAmount: '40000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-05', netPayAmount: '0', statutoryInsuranceAmount: '10000000', totalAmount: '10000000', source: 'payroll_estimate' },
      { period: '2026-11', dueDate: '2026-11-25', netPayAmount: '40000000', statutoryInsuranceAmount: '0', totalAmount: '40000000', source: 'payroll_estimate' },
    ]);
  });

  it('applies the 1.5x adjacent-month outlier guard to Path B accruedWages fallback', () => {
    const accruedOutlier: PayrollLedgerRow[] = [
      {
        entryDate: '2026-08-31',
        isCashSettlement: false,
        wagesDebit: '0',
        wagesNetCredit: '30000000',
        insuranceDebit: '0',
        insuranceNetCredit: '7500000',
      },
      // 2026-09 accrual has a 2x bonus spike (> 1.5x adjacent prior month 2026-08).
      {
        entryDate: '2026-09-30',
        isCashSettlement: false,
        wagesDebit: '0',
        wagesNetCredit: '62000000',
        insuranceDebit: '0',
        insuranceNetCredit: '7500000',
      },
    ];
    const baselineOutlier = derivePayrollBaseline(accruedOutlier, TODAY);
    expect(baselineOutlier.baselinePeriod).toBe('2026-08');
    expect(baselineOutlier.monthlyNetPay).toBe('30000000');

    // Growth <= 1.5x (30M -> 45M = 1.5x exact) is accepted.
    const accruedGrowth: PayrollLedgerRow[] = [
      accruedOutlier[0] as PayrollLedgerRow,
      {
        entryDate: '2026-09-30',
        isCashSettlement: false,
        wagesDebit: '0',
        wagesNetCredit: '45000000',
        insuranceDebit: '0',
        insuranceNetCredit: '10000000',
      },
    ];
    const baselineGrowth = derivePayrollBaseline(accruedGrowth, TODAY);
    expect(baselineGrowth.baselinePeriod).toBe('2026-09');
    expect(baselineGrowth.monthlyNetPay).toBe('45000000');
  });
});

describe('buildCashForecast auto-population & 30-day cashDipAlert (#10610)', () => {
  it('detects 30-day cash dip with obligations breakdown and actionable deep-link flags (overdue_ar, ap_batch)', () => {
    const vatTax: CashForecastTaxEstimate = {
      kind: 'vat_payable',
      obligation: 'vat_return',
      period: '2026-09',
      dueDate: '2026-10-20',
      amount: '10000000',
      source: 'derived_tax',
    };
    const payrollRows: PayrollLedgerRow[] = [
      {
        entryDate: '2026-09-25',
        isCashSettlement: true,
        wagesDebit: '20000000',
        wagesNetCredit: '-20000000',
        insuranceDebit: '5000000',
        insuranceNetCredit: '-5000000',
      },
    ];
    const rentTpl: RecurringExpenseSchedule = {
      id: TPL_RENT,
      category: 'rent',
      amount: '8000000',
      partyId: null,
      expenseAccount: '6422',
      dayOfMonth: 15,
    };

    const f = buildCashForecast(
      baseInput({
        openingCash: '35000000',
        // Overdue AR exists -> triggers overdue_ar flag.
        receivables: [{ dueDate: '2026-10-01', amountDue: '12000000' }],
        // Open AP in 30d exists -> triggers ap_batch flag.
        payables: [{ dueDate: '2026-10-18', amountDue: '5000000', estimated: false }],
        taxEstimates: [vatTax],
        recurringTemplates: [rentTpl],
        payrollRows,
      }),
    );

    // Day 0: 35M
    // Oct 15 (rent): 27M
    // Oct 18 (AP): 22M
    // Oct 20 (VAT): 12M
    // Oct 25 (Payroll 25M): -13M -> cash dip!
    expect(f.recurringExpenses).toHaveLength(3);
    expect(f.payrollEstimate?.occurrences).toHaveLength(3);
    expect(f.notIncluded).toEqual(['tax', 'loans', 'recurring']);
    expect(f.cashDipAlert).toEqual({
      date: '2026-10-25',
      projectedBalance: '-13000000',
      shortfall: '13000000',
      obligations: {
        payroll: '25000000',
        tax: '10000000',
        total: '35000000',
      },
      actionLinks: ['overdue_ar', 'ap_batch'],
    });
  });

  it('returns cashDipAlert: null when projected cash stays non-negative across days 0..30', () => {
    const f = buildCashForecast(
      baseInput({
        openingCash: '100000000',
        payrollRows: [
          {
            entryDate: '2026-09-25',
            isCashSettlement: true,
            wagesDebit: '20000000',
            wagesNetCredit: '-20000000',
            insuranceDebit: '5000000',
            insuranceNetCredit: '-5000000',
          },
        ],
      }),
    );
    expect(f.cashDipAlert).toBeNull();
    expect(f.payrollEstimate?.monthlyTotal).toBe('25000000');
  });

  it('skips payroll_bhxh recurring periods in payrollEstimate even after current-month execution deduplicates the template (P1-3)', () => {
    const payrollTpl: RecurringExpenseSchedule = {
      id: TPL_PAYROLL,
      category: 'payroll_bhxh',
      amount: '25000000',
      partyId: null,
      expenseAccount: '6422',
      dayOfMonth: 15,
    };
    const f = buildCashForecast(
      baseInput({
        openingCash: '100000000',
        recurringTemplates: [payrollTpl],
        recurringDedup: {
          // 2026-10 payroll_bhxh recurring template was already executed & paid!
          postedTemplatePeriods: new Set([`${TPL_PAYROLL}:2026-10`]),
          postedPartyAmounts: [],
          postedAccountAmounts: [],
        },
        payrollRows: [
          {
            entryDate: '2026-09-25',
            isCashSettlement: true,
            wagesDebit: '20000000',
            wagesNetCredit: '-20000000',
            insuranceDebit: '5000000',
            insuranceNetCredit: '-5000000',
          },
        ],
      }),
    );
    // 2026-10 is deduplicated from recurringExpenses; Nov & Dec remain projected.
    expect(f.recurringExpenses?.map((r) => r.period)).toEqual(['2026-11', '2026-12']);
    // payrollEstimate must NOT re-project 2026-10 (or any horizon month covered by the active payroll_bhxh template).
    expect(f.payrollEstimate?.occurrences).toEqual([]);

    // Conversely, an UNEXECUTED past-due payroll_bhxh template (day 5 < today Oct 10) must NOT suppress unpaid Oct payroll on day 25.
    const pastDueTpl: RecurringExpenseSchedule = { ...payrollTpl, dayOfMonth: 5 };
    const fPastDue = buildCashForecast(
      baseInput({
        openingCash: '100000000',
        recurringTemplates: [pastDueTpl],
        payrollRows: [
          {
            entryDate: '2026-09-25',
            isCashSettlement: true,
            wagesDebit: '20000000',
            wagesNetCredit: '-20000000',
            insuranceDebit: '5000000',
            insuranceNetCredit: '-5000000',
          },
        ],
      }),
    );
    expect(fPastDue.recurringExpenses?.map((r) => r.period)).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(fPastDue.payrollEstimate?.occurrences.map((o) => [o.period, o.dueDate])).toEqual([['2026-10', '2026-10-25']]);
  });
});
