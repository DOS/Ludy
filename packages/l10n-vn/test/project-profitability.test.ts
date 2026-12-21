// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic decimal.js cross-project profitability, client margin,
// multi-currency bucketing, and team utilization math (Wave 34B Slice 1, Refs #10621).
import { describe, expect, it } from 'vitest';
import {
  computePortfolioProfitability,
  computePortfolioUtilization,
  computeProjectProfitabilityRow,
  type ProjectProfitabilityProjectInput,
} from '../src/index.ts';

function baseProject(overrides: Partial<ProjectProfitabilityProjectInput> = {}): ProjectProfitabilityProjectInput {
  return {
    projectId: '00000000-0000-4000-8000-000000000001',
    projectName: 'Alpha Web Build',
    status: 'active',
    visibility: 'org',
    billingMode: 'time_and_materials',
    currency: 'VND',
    contractBudgetAmount: null,
    retainerHoursCap: null,
    clientPartyId: '00000000-0000-4000-8000-000000000101',
    clientPartyName: 'Acme Corp',
    ownerUserId: '00000000-0000-4000-8000-000000000201',
    ownerName: 'Minh Nguyen',
    hasBillableMilestones: false,
    billedMilestonesAmount: '0',
    unbilledMilestonesAmount: '0',
    billedTimeAmount: '0',
    unbilledTimeAmount: '0',
    billedExpenseAmount: '0',
    unbilledExpenseAmount: '0',
    laborCostAmount: '0',
    directExpenseAmount: '0',
    totalLoggedMinutes: 0,
    billableLoggedMinutes: 0,
    nonBillableLoggedMinutes: 0,
    ...overrides,
  };
}

describe('project-profitability (Wave 34B Slice 1)', () => {
  it('enforces anti-double-count revenue rules across fixed_fee, retainer, and time_and_materials', () => {
    // 1. fixed_fee WITH billable milestones: excludes T&M time so milestones are not double-counted.
    const fixedWithMilestones = computeProjectProfitabilityRow(
      baseProject({
        billingMode: 'fixed_fee',
        contractBudgetAmount: '100000000',
        hasBillableMilestones: true,
        billedMilestonesAmount: '60000000',
        unbilledMilestonesAmount: '20000000',
        billedTimeAmount: '15000000',
        unbilledTimeAmount: '10000000',
        billedExpenseAmount: '2000000',
        unbilledExpenseAmount: '1000000',
        laborCostAmount: '40000000',
        directExpenseAmount: '3000000',
        totalLoggedMinutes: 6000, // 100h
        billableLoggedMinutes: 4800,
        nonBillableLoggedMinutes: 1200,
      }),
    );
    expect(fixedWithMilestones.billedRevenueAmount).toBe('62000000.0000');
    expect(fixedWithMilestones.unbilledWipAmount).toBe('21000000.0000');
    expect(fixedWithMilestones.recognizedRevenueAmount).toBe('83000000.0000');
    expect(fixedWithMilestones.totalCostAmount).toBe('43000000.0000');
    expect(fixedWithMilestones.netProfitAmount).toBe('40000000.0000');
    expect(fixedWithMilestones.netMarginPct).toBe('48.2'); // 40 / 83 * 100 = 48.1927...
    expect(fixedWithMilestones.marginHealth).toBe('healthy');
    expect(fixedWithMilestones.effectiveHourlyRate).toBe('830000'); // VND scale 0
    expect(fixedWithMilestones.contractBudgetAmount).toBe('100000000.0000');

    // 2. fixed_fee WITHOUT billable milestones: falls back to T&M time + expenses and surfaces contractBudgetAmount.
    const fixedFallback = computeProjectProfitabilityRow(
      baseProject({
        billingMode: 'fixed_fee',
        contractBudgetAmount: '50000000',
        hasBillableMilestones: false,
        billedTimeAmount: '12000000',
        unbilledTimeAmount: '8000000',
        billedExpenseAmount: '500000',
        unbilledExpenseAmount: '500000',
        laborCostAmount: '17000000',
        directExpenseAmount: '1000000',
        totalLoggedMinutes: 2400, // 40h
        billableLoggedMinutes: 2400,
      }),
    );
    expect(fixedFallback.billedRevenueAmount).toBe('12500000.0000');
    expect(fixedFallback.unbilledWipAmount).toBe('8500000.0000');
    expect(fixedFallback.recognizedRevenueAmount).toBe('21000000.0000');
    expect(fixedFallback.netProfitAmount).toBe('3000000.0000');
    expect(fixedFallback.netMarginPct).toBe('14.3'); // 3 / 21 * 100 = 14.2857 -> thin (< 20%)
    expect(fixedFallback.marginHealth).toBe('thin');
    expect(fixedFallback.contractBudgetAmount).toBe('50000000.0000');

    // 3. retainer WITH retainer milestones: billedTime included (overages), unbilledTime excluded from WIP.
    const retainerWithMs = computeProjectProfitabilityRow(
      baseProject({
        billingMode: 'retainer',
        currency: 'USD',
        retainerHoursCap: '40',
        hasBillableMilestones: true,
        hasRetainerMilestones: true,
        billedMilestonesAmount: '4000',
        unbilledMilestonesAmount: '4000',
        billedTimeAmount: '500', // billed overage
        unbilledTimeAmount: '3000', // excluded because retainer milestones exist
        billedExpenseAmount: '100',
        unbilledExpenseAmount: '50',
        laborCostAmount: '4500',
        directExpenseAmount: '150',
        totalLoggedMinutes: 2100, // 35h total
        billableLoggedMinutes: 1800, // 30h billable -> 30 / 40 = 0.75
        nonBillableLoggedMinutes: 300,
      }),
    );
    expect(retainerWithMs.billedRevenueAmount).toBe('4600.0000');
    expect(retainerWithMs.unbilledWipAmount).toBe('4050.0000');
    expect(retainerWithMs.recognizedRevenueAmount).toBe('8650.0000');
    expect(retainerWithMs.totalCostAmount).toBe('4650.0000');
    expect(retainerWithMs.netProfitAmount).toBe('4000.0000');
    expect(retainerWithMs.netMarginPct).toBe('46.2');
    expect(retainerWithMs.effectiveHourlyRate).toBe('247.14'); // USD scale 2: 8650 / 35 = 247.1428...
    expect(retainerWithMs.retainerHoursUsedRatio).toBe('0.75');

    // 4. retainer WITHOUT retainer milestones: unbilledTime included in WIP.
    const retainerNoMs = computeProjectProfitabilityRow(
      baseProject({
        billingMode: 'retainer',
        currency: 'EUR',
        retainerHoursCap: '20',
        hasBillableMilestones: false,
        hasRetainerMilestones: false,
        billedTimeAmount: '1000',
        unbilledTimeAmount: '1500',
        laborCostAmount: '2000',
        totalLoggedMinutes: 1500, // 25h
        billableLoggedMinutes: 1500, // 25 / 20 = 1.25
      }),
    );
    expect(retainerNoMs.billedRevenueAmount).toBe('1000.0000');
    expect(retainerNoMs.unbilledWipAmount).toBe('1500.0000');
    expect(retainerNoMs.recognizedRevenueAmount).toBe('2500.0000');
    expect(retainerNoMs.netProfitAmount).toBe('500.0000');
    expect(retainerNoMs.netMarginPct).toBe('20.0'); // boundary healthy (>= 20%)
    expect(retainerNoMs.marginHealth).toBe('healthy');
    expect(retainerNoMs.effectiveHourlyRate).toBe('100.00'); // EUR scale 2
    expect(retainerNoMs.retainerHoursUsedRatio).toBe('1.25');

    // 5. time_and_materials / null: includes time + milestones + expenses.
    const tmRow = computeProjectProfitabilityRow(
      baseProject({
        billingMode: null,
        billedMilestonesAmount: '1000000',
        unbilledMilestonesAmount: '500000',
        billedTimeAmount: '2000000',
        unbilledTimeAmount: '1500000',
        billedExpenseAmount: '200000',
        unbilledExpenseAmount: '100000',
        laborCostAmount: '6000000',
        directExpenseAmount: '300000',
        totalLoggedMinutes: 600,
      }),
    );
    expect(tmRow.billedRevenueAmount).toBe('3200000.0000');
    expect(tmRow.unbilledWipAmount).toBe('2100000.0000');
    expect(tmRow.recognizedRevenueAmount).toBe('5300000.0000');
    expect(tmRow.netProfitAmount).toBe('-1000000.0000');
    expect(tmRow.netMarginPct).toBe('-18.9');
    expect(tmRow.marginHealth).toBe('negative');
  });

  it('handles zero-activity none state and zero-revenue negative-cost edge cases', () => {
    const empty = computeProjectProfitabilityRow(baseProject());
    expect(empty.recognizedRevenueAmount).toBe('0.0000');
    expect(empty.totalCostAmount).toBe('0.0000');
    expect(empty.netMarginPct).toBeNull();
    expect(empty.marginHealth).toBe('none');
    expect(empty.effectiveHourlyRate).toBeNull();

    const costOnly = computeProjectProfitabilityRow(
      baseProject({
        laborCostAmount: '5000000',
        totalLoggedMinutes: 600,
      }),
    );
    expect(costOnly.recognizedRevenueAmount).toBe('0.0000');
    expect(costOnly.netProfitAmount).toBe('-5000000.0000');
    expect(costOnly.netMarginPct).toBeNull();
    expect(costOnly.marginHealth).toBe('negative');
    expect(costOnly.effectiveHourlyRate).toBe('0');
  });

  it('keeps VND, USD, and EUR strictly isolated across portfolio totals and client rollups', () => {
    const clientA = '00000000-0000-4000-8000-000000000101';
    const result = computePortfolioProfitability(
      [
        baseProject({
          projectId: '00000000-0000-4000-8000-000000000010',
          projectName: 'EUR Retainer',
          currency: 'EUR',
          clientPartyId: null,
          clientPartyName: null,
          billedTimeAmount: '3000',
          laborCostAmount: '1500',
          totalLoggedMinutes: 1200,
        }),
        baseProject({
          projectId: '00000000-0000-4000-8000-000000000011',
          projectName: 'Client A USD Project',
          currency: 'USD',
          clientPartyId: clientA,
          clientPartyName: 'Acme Corp',
          billedTimeAmount: '10000',
          laborCostAmount: '6000',
          totalLoggedMinutes: 3000,
        }),
        baseProject({
          projectId: '00000000-0000-4000-8000-000000000012',
          projectName: 'Client A VND Project 1',
          currency: 'VND',
          clientPartyId: clientA,
          clientPartyName: 'Acme Corp',
          billedTimeAmount: '50000000',
          laborCostAmount: '25000000',
          totalLoggedMinutes: 6000,
        }),
        baseProject({
          projectId: '00000000-0000-4000-8000-000000000013',
          projectName: 'Client A VND Project 2',
          currency: 'VND',
          clientPartyId: clientA,
          clientPartyName: 'Acme Corp',
          unbilledTimeAmount: '10000000',
          laborCostAmount: '12000000',
          totalLoggedMinutes: 1200,
        }),
      ],
      { sortBy: 'margin_asc' },
    );

    // Strictly sorted VND, USD, EUR and never summed across currencies.
    expect(result.totalsByCurrency.map((b) => b.currency)).toEqual(['VND', 'USD', 'EUR']);
    expect(result.totalsByCurrency[0]).toMatchObject({
      currency: 'VND',
      projectCount: 2,
      healthyCount: 1,
      negativeCount: 1,
      recognizedRevenueAmount: '60000000.0000',
      totalCostAmount: '37000000.0000',
      netProfitAmount: '23000000.0000',
      netMarginPct: '38.3',
      marginHealth: 'healthy',
      effectiveHourlyRate: '500000', // 60,000,000 / 120h
    });
    expect(result.totalsByCurrency[1]).toMatchObject({
      currency: 'USD',
      projectCount: 1,
      recognizedRevenueAmount: '10000.0000',
      netProfitAmount: '4000.0000',
      netMarginPct: '40.0',
      effectiveHourlyRate: '200.00',
    });
    expect(result.totalsByCurrency[2]).toMatchObject({
      currency: 'EUR',
      projectCount: 1,
      recognizedRevenueAmount: '3000.0000',
      netProfitAmount: '1500.0000',
      netMarginPct: '50.0',
      effectiveHourlyRate: '150.00',
    });

    // Client A has TWO isolated rollup rows: one for VND (2 projects), one for USD (1 project).
    expect(result.clients).toHaveLength(3);
    expect(result.clients.map((c) => `${c.clientPartyId ?? 'unassigned'}:${c.currency}`)).toEqual([
      `${clientA}:VND`,
      `${clientA}:USD`,
      'unassigned:EUR',
    ]);
    expect(result.clients[0]?.projectCount).toBe(2);
    expect(result.clients[1]?.projectCount).toBe(1);

    // sortBy: margin_asc places negative project first.
    expect(result.projects[0]?.projectName).toBe('Client A VND Project 2');
    expect(result.projects[0]?.marginHealth).toBe('negative');
  });

  it('computes team utilization with VN holidays, compensatory workdays, fractional leaves, and all 5 status bands', () => {
    // Week 2026-04-27 (Mon) .. 2026-05-03 (Sun):
    // Thu 30/4 and Fri 1/5 are VN statutory holidays -> 3 Mon-Fri working days.
    // Sat 2/5 is compensatory_workday -> 4 working days total!
    const result = computePortfolioUtilization({
      fromOn: '2026-04-27',
      toOn: '2026-05-03',
      holidays: [
        { date: '2026-04-30', kind: 'holiday' },
        { date: '2026-05-01', kind: 'holiday' },
        { date: '2026-05-02', kind: 'compensatory_workday' },
      ],
      members: [
        {
          // Overloaded (>100%): 4 working days * 480m = 1920m gross; 0.5 day leave -> 1680m available (28h).
          // Logged 1500m billable + 300m non-billable = 1800m -> 107.1% total, 89.3% billable.
          userId: 'u-overloaded',
          role: 'member',
          displayName: 'An Nguyen',
          email: 'an@example.com',
          weeklyMinutes: 2400,
          hasCapacityOverride: false,
          leaves: [{ startOn: '2026-04-27', endOn: '2026-04-27', days: '0.5' }],
          totalLoggedMinutes: 1800,
          billableLoggedMinutes: 1500,
          nonBillableLoggedMinutes: 300,
          projectBreakdown: [
            { projectId: 'p1', projectName: 'Alpha', totalMinutes: 1500, billableMinutes: 1500, nonBillableMinutes: 0 },
            { projectId: 'p2', projectName: 'Internal', totalMinutes: 300, billableMinutes: 0, nonBillableMinutes: 300 },
          ],
        },
        {
          // High (85-100%): 4 working days * 480m = 1920m available; logged 1728m -> 90.0%.
          userId: 'u-high',
          role: 'member',
          displayName: 'Binh Tran',
          email: 'binh@example.com',
          weeklyMinutes: 2400,
          hasCapacityOverride: false,
          leaves: [],
          totalLoggedMinutes: 1728,
          billableLoggedMinutes: 1536,
          nonBillableLoggedMinutes: 192,
          projectBreakdown: [],
        },
        {
          // Optimal (65-84.9%): custom 2000m/week -> 400m/day * 4 = 1600m; logged 1200m -> 75.0%.
          userId: 'u-optimal',
          role: 'admin',
          displayName: 'Chi Le',
          email: 'chi@example.com',
          weeklyMinutes: 2000,
          hasCapacityOverride: true,
          leaves: [],
          totalLoggedMinutes: 1200,
          billableLoggedMinutes: 1000,
          nonBillableLoggedMinutes: 200,
          projectBreakdown: [],
        },
        {
          // Underutilized (<65%): 1920m available; logged 960m -> 50.0%.
          userId: 'u-under',
          role: 'member',
          displayName: 'Dung Pham',
          email: 'dung@example.com',
          weeklyMinutes: 2400,
          hasCapacityOverride: false,
          leaves: [],
          totalLoggedMinutes: 960,
          billableLoggedMinutes: 480,
          nonBillableLoggedMinutes: 480,
          projectBreakdown: [],
        },
        {
          // No capacity: on leave all 4 working days -> availableCapacityMinutes = 0 -> pcts null, status no_capacity.
          userId: 'u-nocap',
          role: 'member',
          displayName: 'Hoa Vo',
          email: 'hoa@example.com',
          weeklyMinutes: 2400,
          hasCapacityOverride: false,
          leaves: [{ startOn: '2026-04-27', endOn: '2026-05-03', days: '6' }],
          totalLoggedMinutes: 60,
          billableLoggedMinutes: 60,
          nonBillableLoggedMinutes: 0,
          projectBreakdown: [],
        },
      ],
    });

    expect(result.workingDaysInRange).toBe(4);
    expect(result.holidayDays).toBe(2);
    expect(result.holidayDates).toEqual(['2026-04-30', '2026-05-01']);

    const byId = new Map(result.members.map((m) => [m.userId, m]));

    expect(byId.get('u-overloaded')).toMatchObject({
      leaveDays: '0.50',
      leaveDates: ['2026-04-27'],
      availableWorkingDays: '3.50',
      grossCapacityMinutes: 1920,
      availableCapacityMinutes: 1680,
      availableCapacityHours: '28.00',
      billableUtilizationPct: '89.3',
      totalUtilizationPct: '107.1',
      billableRatioPct: '83.3',
      status: 'overloaded',
    });
    expect(byId.get('u-high')?.status).toBe('high');
    expect(byId.get('u-high')?.totalUtilizationPct).toBe('90.0');
    expect(byId.get('u-optimal')?.status).toBe('optimal');
    expect(byId.get('u-optimal')?.totalUtilizationPct).toBe('75.0');
    expect(byId.get('u-under')?.status).toBe('underutilized');
    expect(byId.get('u-under')?.totalUtilizationPct).toBe('50.0');
    expect(byId.get('u-nocap')).toMatchObject({
      leaveDays: '4.00', // capped at workingDaysInRange
      availableWorkingDays: '0.00',
      availableCapacityMinutes: 0,
      billableUtilizationPct: null,
      totalUtilizationPct: null,
      status: 'no_capacity',
    });

    expect(result.teamTotals).toMatchObject({
      memberCount: 5,
      overloadedCount: 1,
      highCount: 1,
      optimalCount: 1,
      underutilizedCount: 1,
      noCapacityCount: 1,
      // Total available capacity: 1680 + 1920 + 1600 + 1920 + 0 = 7120m
      availableCapacityMinutes: 7120,
      // Total logged: 1800 + 1728 + 1200 + 960 + 60 = 5748m -> 5748 / 7120 * 100 = 80.73 -> 80.7% (optimal)
      totalLoggedMinutes: 5748,
      totalUtilizationPct: '80.7',
      status: 'optimal',
    });
  });

  it('rejects utilization windows longer than 90 calendar days or reversed dates', () => {
    expect(() =>
      computePortfolioUtilization({
        fromOn: '2026-01-01',
        toOn: '2026-04-01', // 91 calendar days
        members: [],
      }),
    ).toThrow(/90 calendar days/);

    expect(() =>
      computePortfolioUtilization({
        fromOn: '2026-03-10',
        toOn: '2026-03-01',
        members: [],
      }),
    ).toThrow(/on or after/);

    // Exactly 90 calendar days (2026-01-01..2026-03-31) succeeds.
    const exact90 = computePortfolioUtilization({
      fromOn: '2026-01-01',
      toOn: '2026-03-31',
      members: [],
    });
    expect(exact90.workingDaysInRange).toBeGreaterThan(60);
  });

  it('prorates a leave straddling VN statutory holidays outside the report window without under-deducting', () => {
    // Leave spans 2026-04-29..2026-05-05 (3 VN working days: Apr 29, May 4, May 5; Apr 30 & May 1 are VN holidays).
    // When viewing only 2026-05-04..2026-05-05 (2 working days, no holidays inside window),
    // the full 2.00 overlapping days must be deducted rather than prorated over 5 raw weekdays.
    const result = computePortfolioUtilization({
      fromOn: '2026-05-04',
      toOn: '2026-05-05',
      holidays: [],
      members: [
        {
          userId: '00000000-0000-4000-8000-000000000399',
          role: 'member',
          displayName: 'Straddle Member',
          email: 'straddle@example.com',
          weeklyMinutes: 2400,
          hasCapacityOverride: false,
          leaves: [{ startOn: '2026-04-29', endOn: '2026-05-05', days: '3' }],
          totalLoggedMinutes: 0,
          billableLoggedMinutes: 0,
          nonBillableLoggedMinutes: 0,
          projectBreakdown: [],
        },
      ],
    });
    expect(result.workingDaysInRange).toBe(2);
    expect(result.members[0]).toMatchObject({
      leaveDays: '2.00',
      availableWorkingDays: '0.00',
      availableCapacityMinutes: 0,
      status: 'no_capacity',
    });
  });
});
