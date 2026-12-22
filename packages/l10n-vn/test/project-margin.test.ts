// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for exact decimal.js labor cost, non-labor expenses, gross margin, weekly burn rate, and runway helpers (#9539, Refs #9538).
import { describe, expect, it } from 'vitest';
import {
  computePortfolioProfitability,
  computeProjectMarginSummary,
  computeProjectMarginSummaryFromTotals,
  computeProjectProfitabilityRow,
} from '../src/index.ts';

describe('computeProjectMarginSummary (decimal.js exact math)', () => {
  it('resolves cleanly to zero-setup defaults when no cost rate, entries, or expenses exist', () => {
    const empty = computeProjectMarginSummary(
      { budgetAmount: null, budgetCurrency: 'VND', defaultHourlyCostRate: null },
      [],
      [],
    );
    expect(empty).toEqual({
      currency: 'VND',
      defaultHourlyCostRate: null,
      budgetAmount: null,
      laborMinutesTotal: 0,
      laborHoursTotal: '0.00',
      laborCostAmount: '0.0000',
      expenseTotalAmount: '0.0000',
      billableExpenseAmount: '0.0000',
      unbilledExpenseAmount: '0.0000',
      expenseCount: 0,
      materialCostAmount: '0.0000',
      materialIssueCount: 0,
      hasProvisionalMaterialCost: false,
      totalActualCostAmount: '0.0000',
      openAdvanceAmount: '0.0000',
      openAdvanceCount: 0,
      committedExposureAmount: '0.0000',
      grossMarginAmount: null,
      grossMarginPct: null,
      costBurnPct: null,
      costAlertTier: 'none',
      marginStatus: 'none',
      weeklyBurnRateAmount: '0.0000',
      estimatedRunwayWeeks: null,
      hasCostData: false,
    });
  });

  it('includes both billable and non-billable completed entries with per-entry override priority and ignores running entries', () => {
    const summary = computeProjectMarginSummary(
      { budgetAmount: '10000000', budgetCurrency: 'VND', defaultHourlyCostRate: '100000' },
      [
        // 20m at default 100000 -> 33333.3333
        { durationMinutes: 20, costRate: null, startedAt: '2026-11-10T02:00:00.000Z' },
        // 40m at default 100000 -> 66666.6667 (sum = 100000.0000 exact)
        { durationMinutes: 40, costRate: undefined, startedAt: '2026-11-10T03:00:00.000Z' },
        // 90m non-billable/internal override 250000.5 -> 375000.7500
        { durationMinutes: 90, costRate: '250000.5', startedAt: '2026-11-11T04:00:00.000Z' },
        // Running entry -> skipped
        { durationMinutes: null, costRate: '999999', startedAt: '2026-11-12T04:00:00.000Z' },
      ],
      [
        { amount: '1250000.25', billable: true, billedAt: null, incurredOn: '2026-11-11' },
        { amount: '275000', billable: true, billedAt: '2026-11-12T00:00:00.000Z', incurredOn: '2026-11-12' },
        { amount: '500000.5', billable: false, billedAt: null, incurredOn: '2026-11-12' },
      ],
      { nowIso: '2026-11-15T10:00:00.000Z' },
    );

    expect(summary.laborMinutesTotal).toBe(150);
    expect(summary.laborHoursTotal).toBe('2.50');
    expect(summary.laborCostAmount).toBe('475000.7500');
    expect(summary.expenseTotalAmount).toBe('2025000.7500');
    expect(summary.billableExpenseAmount).toBe('1525000.2500');
    expect(summary.unbilledExpenseAmount).toBe('1250000.2500');
    expect(summary.expenseCount).toBe(3);
    expect(summary.totalActualCostAmount).toBe('2500001.5000');
    expect(summary.grossMarginAmount).toBe('7499998.5000');
    expect(summary.grossMarginPct).toBe('75.0');
    expect(summary.costBurnPct).toBe('25.0');
    expect(summary.marginStatus).toBe('healthy');
    expect(summary.costAlertTier).toBe('none');
    expect(summary.weeklyBurnRateAmount).toBe('2500001.5000');
    expect(summary.estimatedRunwayWeeks).toBe('3.0');
    expect(summary.hasCostData).toBe(true);
  });

  it('transitions marginStatus (healthy -> thin -> negative) and costAlertTier (none -> warning_80 -> over_100) accurately', () => {
    // 80.0% cost burn -> margin 20.0% -> still healthy (>= 20%), warning_80 alert tier
    const at80 = computeProjectMarginSummaryFromTotals(
      { budgetAmount: '1000.00', budgetCurrency: 'USD' },
      {
        laborMinutesTotal: 240,
        laborCostAmount: '500.0000',
        expenseTotalAmount: '300.0000',
        trailing28dCostAmount: '800.0000',
        activeWeeksInTrailingWindow: 4,
      },
    );
    expect(at80.grossMarginPct).toBe('20.0');
    expect(at80.marginStatus).toBe('healthy');
    expect(at80.costBurnPct).toBe('80.0');
    expect(at80.costAlertTier).toBe('warning_80');
    expect(at80.weeklyBurnRateAmount).toBe('200.0000');
    expect(at80.estimatedRunwayWeeks).toBe('1.0');

    // 85.0% cost burn -> margin 15.0% (< 20%) -> thin margin + warning_80
    const at85 = computeProjectMarginSummaryFromTotals(
      { budgetAmount: '1000.00', budgetCurrency: 'EUR' },
      {
        laborMinutesTotal: 240,
        laborCostAmount: '550.0000',
        expenseTotalAmount: '300.0000',
        trailing28dCostAmount: '400.0000',
        activeWeeksInTrailingWindow: 2,
      },
    );
    expect(at85.grossMarginAmount).toBe('150.0000');
    expect(at85.grossMarginPct).toBe('15.0');
    expect(at85.marginStatus).toBe('thin');
    expect(at85.costAlertTier).toBe('warning_80');
    expect(at85.weeklyBurnRateAmount).toBe('200.0000');
    expect(at85.estimatedRunwayWeeks).toBe('0.8');

    // 100.0% cost burn -> 0.0% margin (< 20%) -> thin + over_100
    const at100 = computeProjectMarginSummaryFromTotals(
      { budgetAmount: '1000.00', budgetCurrency: 'USD' },
      {
        laborMinutesTotal: 240,
        laborCostAmount: '700.0000',
        expenseTotalAmount: '300.0000',
        trailing28dCostAmount: '1000.0000',
        activeWeeksInTrailingWindow: 4,
      },
    );
    expect(at100.grossMarginAmount).toBe('0.0000');
    expect(at100.marginStatus).toBe('thin');
    expect(at100.costAlertTier).toBe('over_100');
    expect(at100.estimatedRunwayWeeks).toBe('0.0');

    // 125.0% cost burn -> negative margin -> negative + over_100 + runway 0.0
    const negative = computeProjectMarginSummaryFromTotals(
      { budgetAmount: '1000.00', budgetCurrency: 'USD' },
      {
        laborMinutesTotal: 300,
        laborCostAmount: '900.0000',
        expenseTotalAmount: '350.0000',
        trailing28dCostAmount: '600.0000',
        activeWeeksInTrailingWindow: 2,
      },
    );
    expect(negative.grossMarginAmount).toBe('-250.0000');
    expect(negative.grossMarginPct).toBe('-25.0');
    expect(negative.marginStatus).toBe('negative');
    expect(negative.costAlertTier).toBe('over_100');
    expect(negative.estimatedRunwayWeeks).toBe('0.0');
  });

  it('handles zero budget, zero trailing burn rate, and 16-digit VND arithmetic without precision loss', () => {
    const zeroBudget = computeProjectMarginSummaryFromTotals(
      { budgetAmount: '0.00', budgetCurrency: 'VND', defaultHourlyCostRate: '200000' },
      {
        laborMinutesTotal: 60,
        laborCostAmount: '200000.0000',
        expenseTotalAmount: '0.0000',
        trailing28dCostAmount: '0.0000',
        activeWeeksInTrailingWindow: 1,
      },
    );
    expect(zeroBudget.marginStatus).toBe('none');
    expect(zeroBudget.costAlertTier).toBe('none');
    expect(zeroBudget.grossMarginAmount).toBe('-200000.0000');
    expect(zeroBudget.grossMarginPct).toBeNull();
    expect(zeroBudget.estimatedRunwayWeeks).toBeNull();
    expect(zeroBudget.hasCostData).toBe(true);

    const largeVnd = computeProjectMarginSummary(
      { budgetAmount: '9999999999999.99', budgetCurrency: 'VND', defaultHourlyCostRate: '123456.7891' },
      [{ durationMinutes: 60, costRate: null }],
      [{ amount: '0.1111', billable: false }],
    );
    expect(largeVnd.laborCostAmount).toBe('123456.7891');
    expect(largeVnd.expenseTotalAmount).toBe('0.1111');
    expect(largeVnd.totalActualCostAmount).toBe('123456.9002');
    expect(largeVnd.grossMarginAmount).toBe('9999999876543.0898');
  });

  it('keeps unpriced logged hours as hasCostData=false (marginStatus=none) and ignores zero-rate or future items in burn rate', () => {
    const unpriced = computeProjectMarginSummary(
      { budgetAmount: '10000000', budgetCurrency: 'VND', defaultHourlyCostRate: null },
      [{ durationMinutes: 300, costRate: null, startedAt: '2026-11-10T02:00:00.000Z' }],
      [],
      { nowIso: '2026-11-15T10:00:00.000Z' },
    );
    expect(unpriced.hasCostData).toBe(false);
    expect(unpriced.marginStatus).toBe('none');
    expect(unpriced.totalActualCostAmount).toBe('0.0000');
    expect(unpriced.grossMarginAmount).toBe('10000000.0000');

    // Old zero-rate time entry (22 days ago) must not stretch activeWeeks when only today has cost; future items excluded from 28d burn.
    const parity = computeProjectMarginSummary(
      { budgetAmount: '1000.00', budgetCurrency: 'USD', defaultHourlyCostRate: null },
      [
        { durationMinutes: 60, costRate: null, startedAt: '2026-10-24T02:00:00.000Z' },
        { durationMinutes: 60, costRate: '500', startedAt: '2026-12-20T02:00:00.000Z' },
      ],
      [
        { amount: '400', billable: false, billedAt: null, incurredOn: '2026-11-15' },
        { amount: '900', billable: false, billedAt: null, incurredOn: '2026-11-25' },
      ],
      { nowIso: '2026-11-15T10:00:00.000Z' },
    );
    expect(parity.weeklyBurnRateAmount).toBe('400.0000');
    expect(parity.hasCostData).toBe(true);
  });

  it('rolls 3-pillar costs (labor + net materials + expenses) into margin summary and portfolio profitability via decimal.js', () => {
    const summary = computeProjectMarginSummary(
      { budgetAmount: '10000000', budgetCurrency: 'VND', defaultHourlyCostRate: '200000' },
      [{ durationMinutes: 300, costRate: null, startedAt: '2026-11-10T02:00:00.000Z' }], // 5h -> 1,000,000
      [{ amount: '1500000', billable: false, billedAt: null, incurredOn: '2026-11-11' }],
      {
        nowIso: '2026-11-15T10:00:00.000Z',
        materials: [
          // Issued 10, returned 2.5 -> net 7.5 * 400,000 = 3,000,000 (provisional)
          {
            quantity: '10',
            returnedQuantity: '2.5',
            unitCost: '400000',
            issuedOn: '2026-11-12',
            provisional: true,
            status: 'partially_returned',
          },
          // Voided issue must be excluded
          {
            quantity: '50',
            returnedQuantity: '50',
            unitCost: '999999',
            issuedOn: '2026-11-12',
            provisional: true,
            status: 'voided',
          },
          // Fully returned issue -> net 0, does not trigger provisional flag
          {
            quantity: '4',
            returnedQuantity: '4',
            unitCost: '500000',
            issuedOn: '2026-11-13',
            provisional: true,
            status: 'fully_returned',
          },
        ],
      },
    );

    expect(summary.laborCostAmount).toBe('1000000.0000');
    expect(summary.expenseTotalAmount).toBe('1500000.0000');
    expect(summary.materialCostAmount).toBe('3000000.0000');
    expect(summary.materialIssueCount).toBe(2);
    expect(summary.hasProvisionalMaterialCost).toBe(true);
    expect(summary.totalActualCostAmount).toBe('5500000.0000');
    expect(summary.grossMarginAmount).toBe('4500000.0000');
    expect(summary.grossMarginPct).toBe('45.0');
    expect(summary.costBurnPct).toBe('55.0');
    expect(summary.marginStatus).toBe('healthy');
    expect(summary.hasCostData).toBe(true);

    const row = computeProjectProfitabilityRow({
      projectId: '00000000-0000-4000-8000-00000000036c',
      projectName: 'Site Construction A',
      status: 'active',
      visibility: 'org',
      billingMode: 'fixed_fee',
      currency: 'VND',
      contractBudgetAmount: '10000000',
      retainerHoursCap: null,
      clientPartyId: '00000000-0000-4000-8000-000000000101',
      clientPartyName: 'Acme Corp',
      ownerUserId: null,
      ownerName: null,
      hasBillableMilestones: true,
      billedMilestonesAmount: '10000000',
      unbilledMilestonesAmount: '0',
      laborCostAmount: '1000000',
      directExpenseAmount: '1500000',
      materialCostAmount: '3000000',
      totalLoggedMinutes: 300,
      billableLoggedMinutes: 300,
      nonBillableLoggedMinutes: 0,
    });
    expect(row.materialCostAmount).toBe('3000000.0000');
    expect(row.totalCostAmount).toBe('5500000.0000');
    expect(row.netProfitAmount).toBe('4500000.0000');
    expect(row.netMarginPct).toBe('45.0');

    const portfolio = computePortfolioProfitability([
      {
        projectId: '00000000-0000-4000-8000-00000000036c',
        projectName: 'Site Construction A',
        status: 'active',
        visibility: 'org',
        billingMode: 'fixed_fee',
        currency: 'VND',
        contractBudgetAmount: '10000000',
        retainerHoursCap: null,
        clientPartyId: '00000000-0000-4000-8000-000000000101',
        clientPartyName: 'Acme Corp',
        ownerUserId: null,
        ownerName: null,
        hasBillableMilestones: true,
        billedMilestonesAmount: '10000000',
        laborCostAmount: '1000000',
        directExpenseAmount: '1500000',
        materialCostAmount: '3000000',
        totalLoggedMinutes: 300,
        billableLoggedMinutes: 300,
        nonBillableLoggedMinutes: 0,
      },
    ]);
    expect(portfolio.totalsByCurrency[0]?.materialCostAmount).toBe('3000000.0000');
    expect(portfolio.totalsByCurrency[0]?.totalCostAmount).toBe('5500000.0000');
    expect(portfolio.clients[0]?.materialCostAmount).toBe('3000000.0000');
    expect(portfolio.clients[0]?.totalCostAmount).toBe('5500000.0000');
  });
});
