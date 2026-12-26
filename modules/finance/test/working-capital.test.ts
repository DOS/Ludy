// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for Working Capital (DSO/DPO), Live AR/AP Aging,
// Party Concentration Risk & Credit-Risk Watchlist (Wave 7C-2A, issue #10960).
import { describe, expect, it } from 'vitest';
import { zFinanceWorkingCapitalOut } from '@ludy/kernel-contract';
import {
  WORKING_CAPITAL_TOP_ACTION_MAX,
  WORKING_CAPITAL_WATCHLIST_MAX,
  buildConcentrationMetric,
  buildTopSlowPayingCustomers,
  buildTopUpcomingSupplierPayables,
  buildWorkingCapitalExecutiveCsv,
  buildWorkingCapitalWorkbench,
  computeCashConversionCycleDays,
  computeWorkingCapitalRatios,
  daysInclusive,
  effectiveFlowTo,
  isPeriodNotStarted,
  sanitizeExecutiveCsvCell,
  type BuildWorkingCapitalWorkbenchInput,
} from '../src/domain/working-capital.ts';

const ENTITY_ID = '11111111-1111-4111-8111-111111111111';
const CUST_A = '22222222-2222-4222-8222-222222222221';
const CUST_B = '22222222-2222-4222-8222-222222222222';
const CUST_C = '22222222-2222-4222-8222-222222222223';
const CUST_D = '22222222-2222-4222-8222-222222222224';
const SUPP_A = '33333333-3333-4333-8333-333333333331';
const SUPP_B = '33333333-3333-4333-8333-333333333332';

function baseInput(
  overrides: Partial<BuildWorkingCapitalWorkbenchInput> = {},
): BuildWorkingCapitalWorkbenchInput {
  return {
    period: '2026-07',
    from: '2026-07-01',
    to: '2026-07-31',
    asOf: '2026-07-31',
    legalEntityId: ENTITY_ID,
    regime: 'tt133',
    arInvoices: [],
    arAdvances: '0',
    apInvoices: [],
    apAdvances: '0',
    periodRevenue: '0',
    periodCogs: '0',
    periodPurchases: '0',
    customerRevenueParties: [],
    ...overrides,
  };
}

describe('working-capital domain engine (#10960)', () => {
  it('computes inclusive period days and mid-period elapsed flowTo accurately', () => {
    expect(daysInclusive('2026-07-01', '2026-07-31')).toBe(31);
    expect(daysInclusive('2026-02-01', '2026-02-28')).toBe(28);
    expect(daysInclusive('2024-02-01', '2024-02-29')).toBe(29);
    expect(effectiveFlowTo('2026-12-01', '2026-12-31', '2026-12-21')).toBe('2026-12-21');
    expect(effectiveFlowTo('2026-07-01', '2026-07-31', '2026-12-21')).toBe('2026-07-31');
    expect(effectiveFlowTo('2026-07-01', '2026-07-31', '2026-06-30')).toBe('2026-06-30');
    expect(isPeriodNotStarted('2026-07-01', '2026-06-30')).toBe(true);
    expect(isPeriodNotStarted('2026-07-01', '2026-07-01')).toBe(false);
  });

  it('returns null DSO/DPO when asOf precedes period start so future revenue is never mixed with prior AR/AP', () => {
    const wb = buildWorkingCapitalWorkbench(
      baseInput({
        period: '2026-07',
        from: '2026-07-01',
        to: '2026-07-31',
        asOf: '2026-06-30',
        arInvoices: [{ partyId: CUST_A, partyName: 'Alpha Co', amountDue: '50000000', daysOverdue: 10 }],
        periodRevenue: '100000000',
        periodCogs: '60000000',
      }),
    );
    expect(wb.flowTo).toBe('2026-06-30');
    expect(wb.ratios.periodRevenue).toBe('0');
    expect(wb.ratios.dsoDays).toBeNull();
    expect(wb.ratios.dpoDays).toBeNull();
    expect(wb.ratios.netWorkingCapitalGapDays).toBeNull();
  });

  it('handles zero-state OPC cleanly with null DSO/DPO and zero concentration flags', () => {
    const wb = buildWorkingCapitalWorkbench(baseInput());
    expect(wb.arAging.totalOpen).toBe('0');
    expect(wb.apAging.totalOpen).toBe('0');
    expect(wb.arAging.overdueSharePct).toBe('0.00');
    expect(wb.ratios.dsoDays).toBeNull();
    expect(wb.ratios.dpoDays).toBeNull();
    expect(wb.ratios.netWorkingCapitalGapDays).toBeNull();
    expect(wb.ratios.dpoDenominatorSource).toBe('none');
    expect(wb.concentration.anyHighConcentration).toBe(false);
    expect(wb.watchlist).toEqual([]);
    expect(wb.watchlistSummary.totalCount).toBe(0);
    expect(wb.truncated).toBe(false);
  });

  it('computes DSO, DPO (COGS primary & purchases fallback), and cash gap strictly with decimal.js', () => {
    // Positive cash funding gap (DSO > DPO) using COGS
    const cogsCase = computeWorkingCapitalRatios({
      closingAr: '150000000',
      closingAp: '60000000',
      periodRevenue: '100000000',
      periodCogs: '80000000',
      periodPurchases: '90000000',
      periodDays: 30,
    });
    expect(cogsCase.dsoDays).toBe('45.0');
    expect(cogsCase.dpoDays).toBe('22.5');
    expect(cogsCase.netWorkingCapitalGapDays).toBe('22.5');
    expect(cogsCase.dpoDenominatorSource).toBe('cogs');
    expect(cogsCase.netArMinusAp).toBe('90000000');

    // Service SME fallback to periodPurchases when COGS == 0, with negative (supplier-funded) gap
    const serviceCase = computeWorkingCapitalRatios({
      closingAr: '30000000',
      closingAp: '90000000',
      periodRevenue: '90000000',
      periodCogs: '0',
      periodPurchases: '60000000',
      periodDays: 30,
    });
    expect(serviceCase.dsoDays).toBe('10.0');
    expect(serviceCase.dpoDays).toBe('45.0');
    expect(serviceCase.netWorkingCapitalGapDays).toBe('-35.0');
    expect(serviceCase.dpoDenominatorSource).toBe('purchases');
    expect(serviceCase.dpoDenominator).toBe('60000000');

    // Boundary: zero or negative revenue/purchases yields null ratios (never Infinity or NaN)
    const zeroFlow = computeWorkingCapitalRatios({
      closingAr: '50000000',
      closingAp: '20000000',
      periodRevenue: '-1000000',
      periodCogs: '0',
      periodPurchases: '0',
      periodDays: 31,
    });
    expect(zeroFlow.dsoDays).toBeNull();
    expect(zeroFlow.dpoDays).toBeNull();
    expect(zeroFlow.netWorkingCapitalGapDays).toBeNull();
  });

  it('buckets AR/AP aging across all 5 bands while keeping undated and advances strictly separate', () => {
    const wb = buildWorkingCapitalWorkbench(
      baseInput({
        arInvoices: [
          { partyId: CUST_A, partyName: 'Alpha Co', amountDue: '100000000', daysOverdue: 0 },
          { partyId: CUST_A, partyName: 'Alpha Co', amountDue: '20000000', daysOverdue: 15 },
          { partyId: CUST_B, partyName: 'Beta Co', amountDue: '30000000', daysOverdue: 45 },
          { partyId: CUST_B, partyName: 'Beta Co', amountDue: '25000000', daysOverdue: 75 },
          { partyId: CUST_C, partyName: 'Gamma Co', amountDue: '15000000', daysOverdue: 120 },
        ],
        arUndatedByParty: [{ partyId: CUST_D, partyName: 'Delta Co', amount: '10000000' }],
        arAdvances: '50000000',
        apInvoices: [
          { partyId: SUPP_A, partyName: 'Supplier One', amountDue: '40000000', daysOverdue: -5 },
          { partyId: SUPP_B, partyName: 'Supplier Two', amountDue: '10000000', daysOverdue: 31 },
        ],
        apAdvances: '8000000',
        apEstimatedDueDates: true,
        periodRevenue: '200000000',
        periodCogs: '100000000',
      }),
    );

    expect(wb.arAging.buckets).toEqual({
      not_due: '100000000',
      overdue_1_30: '20000000',
      overdue_31_60: '30000000',
      overdue_61_90: '25000000',
      overdue_over_90: '15000000',
    });
    expect(wb.arAging.datedTotal).toBe('190000000');
    expect(wb.arAging.undated).toBe('10000000');
    expect(wb.arAging.totalOpen).toBe('200000000');
    expect(wb.arAging.advances).toBe('50000000');
    expect(wb.arAging.overdueTotal).toBe('90000000');
    expect(wb.arAging.overdueOver30Total).toBe('70000000');
    expect(wb.arAging.overdueSharePct).toBe('45.00');
    expect(wb.arAging.overdueOver30SharePct).toBe('35.00');
    expect(wb.arAging.bucketSharesPct.not_due).toBe('50.00');
    expect(wb.arAging.openPartyCount).toBe(4);
    expect(wb.arAging.overduePartyCount).toBe(3);

    expect(wb.apAging.buckets.not_due).toBe('40000000');
    expect(wb.apAging.buckets.overdue_31_60).toBe('10000000');
    expect(wb.apAging.totalOpen).toBe('50000000');
    expect(wb.apAging.advances).toBe('8000000');
    expect(wb.apAging.estimatedDueDates).toBe(true);
  });

  it('flags concentration boundaries accurately (>=50% single-party, >=75% Top-3, 100% single-party)', () => {
    // Single-party 100% concentration -> both single_party_50pct and top3_75pct
    const monopoly = buildConcentrationMetric([
      { partyId: CUST_A, partyName: 'Sole Client', amount: '50000000' },
    ]);
    expect(monopoly.top1SharePct).toBe('100.00');
    expect(monopoly.top3SharePct).toBe('100.00');
    expect(monopoly.highSingleParty).toBe(true);
    expect(monopoly.highTop3).toBe(true);
    expect(monopoly.highConcentration).toBe(true);
    expect(monopoly.flagReason).toBe('both');

    // Exact 50% single party, Top-3 = 70% (<75%) -> single_party_50pct only
    const singleOnly = buildConcentrationMetric([
      { partyId: CUST_A, partyName: 'A', amount: '50' },
      { partyId: CUST_B, partyName: 'B', amount: '10' },
      { partyId: CUST_C, partyName: 'C', amount: '10' },
      { partyId: CUST_D, partyName: 'D', amount: '10' },
      { partyId: '22222222-2222-4222-8222-222222222225', partyName: 'E', amount: '10' },
      { partyId: '22222222-2222-4222-8222-222222222226', partyName: 'F', amount: '10' },
    ]);
    expect(singleOnly.top1SharePct).toBe('50.00');
    expect(singleOnly.top3SharePct).toBe('70.00');
    expect(singleOnly.highSingleParty).toBe(true);
    expect(singleOnly.highTop3).toBe(false);
    expect(singleOnly.flagReason).toBe('single_party_50pct');

    // Exact Top-3 = 75.00% (Top-1 = 30% < 50%) -> top3_75pct only
    const exactTop3 = buildConcentrationMetric([
      { partyId: CUST_A, partyName: 'A', amount: '30' },
      { partyId: CUST_B, partyName: 'B', amount: '25' },
      { partyId: CUST_C, partyName: 'C', amount: '20' },
      { partyId: CUST_D, partyName: 'D', amount: '15' },
      { partyId: '22222222-2222-4222-8222-222222222225', partyName: 'E', amount: '10' },
    ]);
    expect(exactTop3.top1SharePct).toBe('30.00');
    expect(exactTop3.top3SharePct).toBe('75.00');
    expect(exactTop3.highSingleParty).toBe(false);
    expect(exactTop3.highTop3).toBe(true);
    expect(exactTop3.flagReason).toBe('top3_75pct');

    // Just below boundary: Top-1 = 49.99%, Top-3 = 74.99% -> none
    const justBelow = buildConcentrationMetric([
      { partyId: CUST_A, partyName: 'A', amount: '4999' },
      { partyId: CUST_B, partyName: 'B', amount: '1500' },
      { partyId: CUST_C, partyName: 'C', amount: '1000' },
      { partyId: CUST_D, partyName: 'D', amount: '900' },
      { partyId: '22222222-2222-4222-8222-222222222225', partyName: 'E', amount: '900' },
      { partyId: '22222222-2222-4222-8222-222222222226', partyName: 'F', amount: '701' },
    ]);
    expect(justBelow.top1SharePct).toBe('49.99');
    expect(justBelow.top3SharePct).toBe('74.99');
    expect(justBelow.highSingleParty).toBe(false);
    expect(justBelow.highTop3).toBe(false);
    expect(justBelow.highConcentration).toBe(false);
    expect(justBelow.flagReason).toBe('none');

    // Diversified: Top-1 = 25%, Top-3 = 70% -> none
    const diversified = buildConcentrationMetric([
      { partyId: CUST_A, partyName: 'A', amount: '25' },
      { partyId: CUST_B, partyName: 'B', amount: '25' },
      { partyId: CUST_C, partyName: 'C', amount: '20' },
      { partyId: CUST_D, partyName: 'D', amount: '15' },
      { partyId: '22222222-2222-4222-8222-222222222225', partyName: 'E', amount: '15' },
    ]);
    expect(diversified.top1SharePct).toBe('25.00');
    expect(diversified.top3SharePct).toBe('70.00');
    expect(diversified.highConcentration).toBe(false);
    expect(diversified.flagReason).toBe('none');
  });

  it('ranks credit-risk watchlist by overdue VND with thin/negative margin tie-breaking and caps at 25 rows', () => {
    const wb = buildWorkingCapitalWorkbench(
      baseInput({
        arInvoices: [
          // CUST_A: 40M overdue (45d), negative margin (-10%) -> tied at 40M, ranks ahead of CUST_B (thin) and CUST_C (healthy)
          { partyId: CUST_A, partyName: 'Loss Margin Client', amountDue: '40000000', daysOverdue: 45 },
          // CUST_B: 40M overdue (45d), thin margin (10%)
          { partyId: CUST_B, partyName: 'Thin Margin Client', amountDue: '40000000', daysOverdue: 45 },
          // CUST_C: 40M overdue (45d), healthy margin (35%)
          { partyId: CUST_C, partyName: 'Healthy Margin Client', amountDue: '40000000', daysOverdue: 45 },
          // CUST_D: 100M total, only 20M overdue (15d, 20% ratio) -> excluded from watchlist!
          { partyId: CUST_D, partyName: 'Low Risk Client', amountDue: '80000000', daysOverdue: 0 },
          { partyId: CUST_D, partyName: 'Low Risk Client', amountDue: '20000000', daysOverdue: 15 },
          // Huge overdue 90M with unknown costing -> ranks #1 strictly by overdue VND risk
          {
            partyId: '22222222-2222-4222-8222-222222222229',
            partyName: 'Biggest Overdue Client',
            amountDue: '90000000',
            daysOverdue: 20,
          },
        ],
        customerCosting: [
          { partyId: CUST_A, revenue: '100000000', cogs: '110000000' },
          { partyId: CUST_B, revenue: '100000000', cogs: '90000000' },
          { partyId: CUST_C, revenue: '100000000', cogs: '65000000' },
          { partyId: '22222222-2222-4222-8222-222222222229', revenue: '120000000', cogs: null },
        ],
      }),
    );

    expect(wb.watchlist.map((r) => r.partyName)).toEqual([
      'Biggest Overdue Client',
      'Loss Margin Client',
      'Thin Margin Client',
      'Healthy Margin Client',
    ]);
    expect(wb.watchlist[0]!.marginStatus).toBe('unknown');
    expect(wb.watchlist[0]!.grossMarginPct).toBeNull();
    expect(wb.watchlist[0]!.riskLevel).toBe('elevated');

    expect(wb.watchlist[1]!.marginStatus).toBe('loss');
    expect(wb.watchlist[1]!.grossMarginPct).toBe('-10.00');
    expect(wb.watchlist[1]!.riskLevel).toBe('critical');
    expect(wb.watchlist[1]!.reasons).toContain('negative_margin');

    expect(wb.watchlist[2]!.marginStatus).toBe('thin');
    expect(wb.watchlist[2]!.grossMarginPct).toBe('10.00');
    expect(wb.watchlist[2]!.riskLevel).toBe('critical');
    expect(wb.watchlist[2]!.reasons).toContain('thin_margin');

    expect(wb.watchlist[3]!.marginStatus).toBe('healthy');
    expect(wb.watchlist[3]!.riskLevel).toBe('high');

    expect(wb.watchlistSummary).toEqual({
      totalCount: 4,
      returnedCount: 4,
      truncated: false,
      totalOverdueVnd: '210000000',
      marginPressureCount: 2,
      criticalCount: 2,
    });

    // Cap test: 30 qualifying overdue customers -> bounded at WORKING_CAPITAL_WATCHLIST_MAX (25)
    const manyInvoices = Array.from({ length: 30 }, (_, idx) => ({
      partyId: `44444444-4444-4444-8444-${String(idx + 1).padStart(12, '0')}`,
      partyName: `Client ${idx + 1}`,
      amountDue: String((idx + 1) * 1_000_000),
      daysOverdue: 40,
    }));
    const capped = buildWorkingCapitalWorkbench(baseInput({ arInvoices: manyInvoices }));
    expect(capped.watchlist).toHaveLength(WORKING_CAPITAL_WATCHLIST_MAX);
    expect(capped.watchlistSummary.totalCount).toBe(30);
    expect(capped.watchlistSummary.returnedCount).toBe(25);
    expect(capped.watchlistSummary.truncated).toBe(true);
    expect(capped.truncated).toBe(true);
    // Largest overdue (Client 30 = 30M) comes first
    expect(capped.watchlist[0]!.overdueTotal).toBe('30000000');

    // High-precision 10-decimal stock COGS rounds cleanly to 4dp and passes zFinanceWorkingCapitalOut (zMoney <= 8dp)
    const fractional = buildWorkingCapitalWorkbench(
      baseInput({
        arInvoices: [{ partyId: CUST_A, partyName: 'Fractional Cost Co', amountDue: '20000000', daysOverdue: 45 }],
        customerCosting: [{ partyId: CUST_A, revenue: '100000', cogs: '41.6666666251' }],
      }),
    );
    expect(fractional.watchlist[0]!.periodCogs).toBe('41.6667');
    expect(fractional.watchlist[0]!.grossProfit).toBe('99958.3333');
    expect(() => zFinanceWorkingCapitalOut.parse(fractional)).not.toThrow();
  });

  it('computes DIO and Cash Conversion Cycle (CCC) with decimal.js and zero-denominator safety (#13050)', () => {
    // Trading SME: DIO = 40M / 80M * 30 = 15.0, DSO = 45.0, DPO = 22.5 -> CCC = 37.5
    const trading = computeWorkingCapitalRatios({
      closingAr: '150000000',
      closingAp: '60000000',
      closingInventory: '40000000',
      periodRevenue: '100000000',
      periodCogs: '80000000',
      periodPurchases: '90000000',
      periodDays: 30,
    });
    expect(trading.closingInventory).toBe('40000000');
    expect(trading.dioDays).toBe('15.0');
    expect(trading.dsoDays).toBe('45.0');
    expect(trading.dpoDays).toBe('22.5');
    expect(trading.cashConversionCycleDays).toBe('37.5');
    expect(trading.cccIncludesInventory).toBe(true);

    // Service SME (COGS == 0, purchases > 0): DIO is null, CCC = DSO - DPO = -35.0
    const service = computeWorkingCapitalRatios({
      closingAr: '30000000',
      closingAp: '90000000',
      closingInventory: '0',
      periodRevenue: '90000000',
      periodCogs: '0',
      periodPurchases: '60000000',
      periodDays: 30,
    });
    expect(service.dioDays).toBeNull();
    expect(service.cashConversionCycleDays).toBe('-35.0');
    expect(service.cccIncludesInventory).toBe(false);

    // Zero denominators return null cleanly (zero NaN/Infinity)
    const zeroDenom = computeWorkingCapitalRatios({
      closingAr: '50000000',
      closingAp: '25000000',
      closingInventory: '10000000',
      periodRevenue: '0',
      periodCogs: '0',
      periodPurchases: '0',
      periodDays: 30,
    });
    expect(zeroDenom.dsoDays).toBeNull();
    expect(zeroDenom.dpoDays).toBeNull();
    expect(zeroDenom.dioDays).toBeNull();
    expect(zeroDenom.cashConversionCycleDays).toBeNull();
    expect(zeroDenom.cccIncludesInventory).toBe(false);

    // Negative closing inventory never produces negative DIO
    const negInv = computeWorkingCapitalRatios({
      closingAr: '60000000',
      closingAp: '30000000',
      closingInventory: '-5000000',
      periodRevenue: '60000000',
      periodCogs: '60000000',
      periodPurchases: '0',
      periodDays: 30,
    });
    expect(negInv.dioDays).toBeNull();
    expect(negInv.cashConversionCycleDays).toBe('15.0');
    expect(negInv.cccIncludesInventory).toBe(false);

    expect(computeCashConversionCycleDays(null, '20.0', '10.0')).toBeNull();
    expect(computeCashConversionCycleDays('30.0', null, '10.0')).toBeNull();
    expect(computeCashConversionCycleDays('30.0', '20.0', '10.5')).toBe('20.5');
  });

  it('ranks Top-5 slow-paying customers and Top-5 upcoming supplier payables deterministically (#13050)', () => {
    const arInvoices = Array.from({ length: 7 }, (_, idx) => ({
      partyId: `55555555-5555-4555-8555-${String(idx + 1).padStart(12, '0')}`,
      partyName: `Customer ${idx + 1}`,
      amountDue: String((idx + 1) * 10_000_000),
      daysOverdue: idx === 0 ? 0 : idx * 10,
    }));
    const slowPayers = buildTopSlowPayingCustomers(arInvoices);
    expect(slowPayers).toHaveLength(WORKING_CAPITAL_TOP_ACTION_MAX);
    expect(slowPayers[0]!.partyName).toBe('Customer 7');
    expect(slowPayers[0]!.overdueTotal).toBe('70000000');
    expect(slowPayers[0]!.overdueSharePct).toBe('100.00');
    expect(slowPayers[0]!.maxDaysOverdue).toBe(60);
    expect(slowPayers[4]!.partyName).toBe('Customer 3');

    const apInvoices = [
      { partyId: SUPP_B, partyName: 'Later Vendor', amountDue: '80000000', daysOverdue: -20, dueDate: '2026-08-20' },
      { partyId: SUPP_A, partyName: 'Urgent Vendor', amountDue: '25000000', daysOverdue: 5, dueDate: '2026-07-26' },
      { partyId: '33333333-3333-4333-8333-333333333333', partyName: 'Due Today Vendor', amountDue: '15000000', daysOverdue: 0, dueDate: '2026-07-31' },
      { partyId: '33333333-3333-4333-8333-333333333335', partyName: 'Null Due Vendor', amountDue: '12000000', daysOverdue: 0, dueDate: null },
    ];
    const upcoming = buildTopUpcomingSupplierPayables(apInvoices, [
      { partyId: '33333333-3333-4333-8333-333333333334', partyName: 'Undated Vendor', amount: '99000000' },
    ]);
    expect(upcoming.map((r) => r.partyName)).toEqual([
      'Urgent Vendor',
      'Due Today Vendor',
      'Later Vendor',
      'Undated Vendor',
      'Null Due Vendor',
    ]);
    expect(upcoming[0]!.daysUntilDue).toBe(-5);
    expect(upcoming[0]!.overdueAmount).toBe('25000000');
    expect(upcoming[0]!.dueSoonAmount).toBe('0');
    expect(upcoming[1]!.daysUntilDue).toBe(0);
    expect(upcoming[1]!.dueSoonAmount).toBe('15000000');
    expect(upcoming[2]!.daysUntilDue).toBe(20);
    expect(upcoming[2]!.dueSoonAmount).toBe('80000000');
    expect(upcoming[3]!.daysUntilDue).toBeNull();
    expect(upcoming[4]!.daysUntilDue).toBeNull();
    expect(upcoming[4]!.dueSoonAmount).toBe('0');
    expect(upcoming[4]!.overdueAmount).toBe('0');
  });

  it('builds a formula-safe executive CSV neutralizing injection payloads and raw UUIDs (#13050)', () => {
    expect(sanitizeExecutiveCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"');
    expect(sanitizeExecutiveCsvCell('  +1+1')).toBe("'  +1+1");
    expect(sanitizeExecutiveCsvCell('-SUM(A1:A2)')).toBe("'-SUM(A1:A2)");
    expect(sanitizeExecutiveCsvCell('@evil')).toBe("'@evil");

    const wb = buildWorkingCapitalWorkbench(
      baseInput({
        closingInventory: '30000000',
        periodRevenue: '100000000',
        periodCogs: '60000000',
        arInvoices: [
          { partyId: CUST_A, partyName: '=HYPERLINK("https://evil.test","Click")', amountDue: '40000000', daysOverdue: 35 },
          { partyId: CUST_B, partyName: CUST_B, amountDue: '10000000', daysOverdue: 15 },
        ],
        apInvoices: [
          { partyId: SUPP_A, partyName: '+Vendor, Inc.', amountDue: '20000000', daysOverdue: -5, dueDate: '2026-08-05', dueDateEstimated: true },
        ],
        apEstimatedDueDates: true,
      }),
    );
    expect(() => zFinanceWorkingCapitalOut.parse(wb)).not.toThrow();

    const csv = buildWorkingCapitalExecutiveCsv(wb, 'VND');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.test"",""Click"")",40000000`);
    expect(csv).toContain(`"'+Vendor, Inc.",20000000`);
    expect(csv).not.toContain(CUST_B);
    expect(csv).toContain('Unnamed customer');
    expect(csv).toContain('Cash Conversion Cycle (CCC, days)');
    expect(csv).toContain('estimated due dates');
  });
});
