// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Monthly Operating Expense Budgets pure domain engine (#7929, Wave 65a; Refs #7892).
import { describe, expect, it } from 'vitest';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildBudgetRollup,
  buildExpenseBudgets,
  classifyExpenseAccount,
  evaluateBudgetStatus,
  evaluateRevenueStatus,
  isOperatingExpenseAccount,
  resolveBudgetRollupPeriod,
  usableDefaultMonths,
} from '../src/domain/expense-budgets.ts';

describe('expense-budgets domain engine', () => {
  it('identifies operating expense accounts (641*, 642*, 154*) and excludes other classes', () => {
    expect(isOperatingExpenseAccount('641')).toBe(true);
    expect(isOperatingExpenseAccount('6411')).toBe(true);
    expect(isOperatingExpenseAccount('6421')).toBe(true);
    expect(isOperatingExpenseAccount('64227')).toBe(true);
    expect(isOperatingExpenseAccount('1541')).toBe(true);
    expect(isOperatingExpenseAccount('632')).toBe(false);
    expect(isOperatingExpenseAccount('811')).toBe(false);
    expect(isOperatingExpenseAccount('511')).toBe(false);
    expect(isOperatingExpenseAccount('911')).toBe(false);
  });

  it('classifies TT133 and TT99 accounts deterministically with org rule and template precedence', () => {
    // TT133 defaults
    expect(classifyExpenseAccount('64227', 'tt133')).toBe('rent');
    expect(classifyExpenseAccount('64211', 'tt133')).toBe('payroll_bhxh');
    expect(classifyExpenseAccount('64221', 'tt133')).toBe('payroll_bhxh');
    expect(classifyExpenseAccount('1541', 'tt133')).toBe('payroll_bhxh');
    expect(classifyExpenseAccount('64217', 'tt133')).toBe('logistics');
    expect(classifyExpenseAccount('64223', 'tt133')).toBe('saas_software');
    expect(classifyExpenseAccount('642272', 'tt133')).toBe('utilities');
    expect(classifyExpenseAccount('64218', 'tt133')).toBe('ads');
    expect(classifyExpenseAccount('64228', 'tt133')).toBe('office_other');
    expect(classifyExpenseAccount('1542', 'tt133')).toBe('office_other');

    // TT99 defaults
    expect(classifyExpenseAccount('6427', 'tt99')).toBe('rent');
    expect(classifyExpenseAccount('6411', 'tt99')).toBe('payroll_bhxh');
    expect(classifyExpenseAccount('6421', 'tt99')).toBe('payroll_bhxh');
    expect(classifyExpenseAccount('6417', 'tt99')).toBe('logistics');
    expect(classifyExpenseAccount('6423', 'tt99')).toBe('saas_software');
    expect(classifyExpenseAccount('64272', 'tt99')).toBe('utilities');
    expect(classifyExpenseAccount('6418', 'tt99')).toBe('ads');
    expect(classifyExpenseAccount('6428', 'tt99')).toBe('office_other');

    // Precedence: org longest-prefix rule > template provenance > built-in prefix
    expect(
      classifyExpenseAccount('642279', 'tt133', {
        orgRules: [
          { accountPrefix: '6422', category: 'office_other' },
          { accountPrefix: '642279', category: 'utilities' },
        ],
        templateCategory: 'ads',
      }),
    ).toBe('utilities');
    expect(classifyExpenseAccount('6422', 'tt133', { templateCategory: 'rent' })).toBe('rent');
  });

  it('evaluates exact decimal thresholds without rounding false positives', () => {
    // 79.96% displays as 80.0% but has NOT crossed exact 80% -> stays 'ok'
    const justUnderWarn = evaluateBudgetStatus(new Decimal('7996'), new Decimal('10000'));
    expect(justUnderWarn.percentUsed).toBe('80.0');
    expect(justUnderWarn.status).toBe('ok');

    // Exact 80% -> 'warning'
    const exactWarn = evaluateBudgetStatus(new Decimal('8000'), new Decimal('10000'));
    expect(exactWarn.percentUsed).toBe('80.0');
    expect(exactWarn.status).toBe('warning');
    expect(exactWarn.remaining).toBe('2000');

    // 99.96% displays as 100.0% but has NOT crossed exact 100% -> stays 'warning'
    const justUnderOver = evaluateBudgetStatus(new Decimal('9996'), new Decimal('10000'));
    expect(justUnderOver.percentUsed).toBe('100.0');
    expect(justUnderOver.status).toBe('warning');

    // Exact 100% -> 'over'
    const exactOver = evaluateBudgetStatus(new Decimal('10000'), new Decimal('10000'));
    expect(exactOver.percentUsed).toBe('100.0');
    expect(exactOver.status).toBe('over');
    expect(exactOver.remaining).toBe('0');

    // Zero budget with positive actual -> 'over' and null percentUsed
    const zeroBudgetSpent = evaluateBudgetStatus(new Decimal('500000'), new Decimal('0'));
    expect(zeroBudgetSpent.percentUsed).toBeNull();
    expect(zeroBudgetSpent.status).toBe('over');
    expect(zeroBudgetSpent.remaining).toBe('-500000');

    // Zero budget with zero spend -> 'ok'
    const zeroBoth = evaluateBudgetStatus(new Decimal('0'), new Decimal('0'));
    expect(zeroBoth.percentUsed).toBeNull();
    expect(zeroBoth.status).toBe('ok');

    // Net refund (negative actual) -> clamped to '0.0' percentUsed and 'ok'
    const refund = evaluateBudgetStatus(new Decimal('-1000000'), new Decimal('10000000'));
    expect(refund.percentUsed).toBe('0.0');
    expect(refund.status).toBe('ok');
    expect(refund.remaining).toBe('11000000');
  });

  it('excludes unended months, pre-booksStart months, and cross-regime months from defaults', () => {
    const books = [
      { regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' },
      { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-04-01' },
    ];
    // Target 2026-05 (under TT99): only 2026-04 is TT99; 2026-02 and 2026-03 were TT133 -> excluded
    const res = usableDefaultMonths('2026-05', '2026-05-15', books, '2026-01-01');
    expect(res.regime).toBe('tt99');
    expect(res.months).toEqual(['2026-04']);

    // When booksStart is null -> no default months
    expect(usableDefaultMonths('2026-05', '2026-05-15', books, null).months).toEqual([]);

    // When booksStart is 2026-03-10 under TT133 -> only 2026-03 and 2026-04 qualify for 2026-05
    const partial = usableDefaultMonths('2026-05', '2026-05-20', [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }], '2026-03-10');
    expect(partial.months).toEqual(['2026-03', '2026-04']);
  });

  it('builds 7-category Budget vs Actual with trailing 3-month defaults, manual overrides, and KPIs', () => {
    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    const monthlyAmounts = [
      { month: '2026-02', rows: [{ accountCode: '64227', net: '10000000' }, { accountCode: '64218', net: '6000000' }] },
      { month: '2026-03', rows: [{ accountCode: '64227', net: '10000000' }, { accountCode: '64218', net: '9000000' }] },
      { month: '2026-04', rows: [{ accountCode: '64227', net: '10000000' }, { accountCode: '64218', net: '12000000' }] },
      {
        month: '2026-05',
        rows: [
          { accountCode: '64227', net: '12000000' }, // rent: manual cap 15M -> 80.0% warning
          { accountCode: '64218', net: '10000000' }, // ads: default avg 9M -> 111.1% over
          { accountCode: '64228', net: '-500000' }, // office_other: net refund -> 0.0% ok
        ],
      },
    ];
    const manualBudgets = new Map<'rent' | 'payroll_bhxh' | 'ads' | 'saas_software' | 'utilities' | 'logistics' | 'office_other', string>([
      ['rent', '15000000'],
    ]);

    const out = buildExpenseBudgets({
      month: '2026-05',
      today: '2026-05-15',
      books,
      booksStart: '2026-02-01',
      monthlyAmounts,
      manualBudgets,
    });

    expect(out.defaultMonthsUsed).toEqual(['2026-02', '2026-03', '2026-04']);
    expect(out.categories).toHaveLength(7);

    const rent = out.categories.find((c) => c.category === 'rent')!;
    expect(rent.source).toBe('manual');
    expect(rent.budget).toBe('15000000');
    expect(rent.defaultBudget).toBe('10000000');
    expect(rent.actual).toBe('12000000');
    expect(rent.remaining).toBe('3000000');
    expect(rent.percentUsed).toBe('80.0');
    expect(rent.status).toBe('warning');

    const ads = out.categories.find((c) => c.category === 'ads')!;
    expect(ads.source).toBe('default_3m_avg');
    expect(ads.budget).toBe('9000000');
    expect(ads.actual).toBe('10000000');
    expect(ads.remaining).toBe('-1000000');
    expect(ads.percentUsed).toBe('111.1');
    expect(ads.status).toBe('over');

    expect(out.kpis.totalBudget).toBe('24000000');
    expect(out.kpis.totalActual).toBe('21500000');
    expect(out.kpis.totalRemaining).toBe('2500000');
    expect(out.kpis.warningCount).toBe(1);
    expect(out.kpis.overCount).toBe(1);
    expect(out.kpis.flaggedCount).toBe(2);
    expect(out.kpis.manualCount).toBe(1);
    expect(out.kpis.defaultCount).toBe(6);
  });

  it('supports custom per-category warningPct threshold with exact cross-multiplication', () => {
    const justUnderCustom = evaluateBudgetStatus(new Decimal('5999'), new Decimal('10000'), 60);
    expect(justUnderCustom.percentUsed).toBe('60.0');
    expect(justUnderCustom.status).toBe('ok');

    const exactCustom = evaluateBudgetStatus(new Decimal('6000'), new Decimal('10000'), 60);
    expect(exactCustom.status).toBe('warning');

    const highThreshold = evaluateBudgetStatus(new Decimal('8500'), new Decimal('10000'), 90);
    expect(highThreshold.status).toBe('ok');
  });

  it('resolves month, quarter, active YTD, and closed year periods accurately', () => {
    const m = resolveBudgetRollupPeriod('2026-05', '2026-05-15');
    expect(m.granularity).toBe('month');
    expect(m.months).toEqual(['2026-05']);
    expect(m.periodState).toBe('active');
    expect(m.elapsedDays).toBe(15);
    expect(m.totalDays).toBe(31);

    const q = resolveBudgetRollupPeriod('2026-Q2', '2026-05-15');
    expect(q.granularity).toBe('quarter');
    expect(q.months).toEqual(['2026-04', '2026-05', '2026-06']);
    expect(q.periodState).toBe('active');
    expect(q.elapsedDays).toBe(45); // 30 (Apr) + 15 (May)
    expect(q.totalDays).toBe(91); // 30 + 31 + 30

    // Active YTD matches elapsed months (Jan..Jun) so pace denominator aligns with summed budget
    const ytd = resolveBudgetRollupPeriod('2026', '2026-06-15');
    expect(ytd.granularity).toBe('year');
    expect(ytd.months).toEqual(['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06']);
    expect(ytd.periodState).toBe('active');
    expect(ytd.elapsedDays).toBe(166);
    expect(ytd.totalDays).toBe(181);

    const closedYear = resolveBudgetRollupPeriod('2025', '2026-06-15');
    expect(closedYear.months).toHaveLength(12);
    expect(closedYear.periodState).toBe('closed');
    expect(closedYear.elapsedDays).toBeNull();
    expect(closedYear.totalDays).toBe(365);

    // Future periods clamp toDate to asOf so SQL readers never include post-asOf entries
    const futureMonth = resolveBudgetRollupPeriod('2026-08', '2026-06-15');
    expect(futureMonth.periodState).toBe('future');
    expect(futureMonth.toDate).toBe('2026-06-15');
    expect(futureMonth.periodEndDate).toBe('2026-08-31');

    const futureQuarter = resolveBudgetRollupPeriod('2026-Q4', '2026-06-15');
    expect(futureQuarter.periodState).toBe('future');
    expect(futureQuarter.toDate).toBe('2026-06-15');
    expect(futureQuarter.periodEndDate).toBe('2026-12-31');

    const futureYear = resolveBudgetRollupPeriod('2027', '2026-06-15');
    expect(futureYear.periodState).toBe('future');
    expect(futureYear.toDate).toBe('2026-06-15');
    expect(futureYear.periodEndDate).toBe('2027-12-31');
  });

  it('guards periodState === future in evaluateBudgetStatus and buildBudgetRollup', () => {
    expect(evaluateBudgetStatus(new Decimal('15000'), new Decimal('10000'), 80, 'future').status).toBe('ok');
    expect(evaluateBudgetStatus(new Decimal('5000'), new Decimal('0'), 80, 'future').status).toBe('ok');

    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    const futureRollup = buildBudgetRollup({
      period: '2026-08',
      today: '2026-04-15',
      books,
      booksStart: '2025-10-01',
      manualEntries: [
        { periodYm: '2026-08', category: 'revenue_target', budgetAmount: '100000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'cogs_target', budgetAmount: '40000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'rent', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'payroll_bhxh', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'ads', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'saas_software', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'utilities', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'logistics', budgetAmount: '10000000', warningPct: 80 },
        { periodYm: '2026-08', category: 'office_other', budgetAmount: '10000000', warningPct: 80 },
      ],
      monthlyLedger: [
        { month: '2026-08', revenue: '10000000', cogs: '90000000', opexRows: [{ accountCode: '6421', net: '50000000' }] },
      ],
    });
    expect(futureRollup.periodState).toBe('future');
    expect(futureRollup.toDate).toBe('2026-04-15');
    expect(futureRollup.summary.revenue.status).toBe('ok');
    expect(futureRollup.summary.cogs.status).toBe('ok');
    expect(futureRollup.opexCategories.find((c) => c.category === 'ads')!.status).toBe('ok');
    expect(futureRollup.summary.opexTotal.status).toBe('ok');
    expect(futureRollup.alerts).toHaveLength(0);
  });

  it('resolves active month regime from effectiveTo when a mid-month switch occurs after asOf', () => {
    const books = [
      { regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' },
      { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-04-20' },
    ];
    // On 2026-04-15 the active books are still TT133, so 6421 maps to ads and prior TT133 months stay eligible.
    const defaults = usableDefaultMonths('2026-04', '2026-04-15', books, '2026-01-01');
    expect(defaults.regime).toBe('tt133');
    expect(defaults.months).toEqual(['2026-01', '2026-02', '2026-03']);

    const rollup = buildBudgetRollup({
      period: '2026-04',
      today: '2026-04-15',
      books,
      booksStart: '2026-01-01',
      manualEntries: [],
      monthlyLedger: [
        { month: '2026-04', revenue: '0', cogs: '0', opexRows: [{ accountCode: '6421', net: '5000000' }] },
      ],
    });
    expect(rollup.regime).toBe('tt133');
    expect(rollup.opexCategories.find((c) => c.category === 'ads')!.actual).toBe('5000000');
    expect(rollup.opexCategories.find((c) => c.category === 'payroll_bhxh')!.actual).toBe('0');
  });

  it('evaluates revenue targets with exact pacing in active periods and shortfall in closed periods', () => {
    // Closed: 80% of 100M with warningPct 85 -> critical shortfall ('over')
    const closedShort = evaluateRevenueStatus(new Decimal('80000000'), new Decimal('100000000'), 85, 'closed', null, 30);
    expect(closedShort.status).toBe('over');
    expect(closedShort.variance).toBe('-20000000');
    expect(closedShort.percentUsed).toBe('80.0');

    // Closed: 90% of 100M with warningPct 85 -> 'warning' (below target)
    const closedBelow = evaluateRevenueStatus(new Decimal('90000000'), new Decimal('100000000'), 85, 'closed', null, 30);
    expect(closedBelow.status).toBe('warning');

    // Closed: 110% of 100M -> 'ok' with positive variance
    const closedBeat = evaluateRevenueStatus(new Decimal('110000000'), new Decimal('100000000'), 80, 'closed', null, 30);
    expect(closedBeat.status).toBe('ok');
    expect(closedBeat.variance).toBe('10000000');

    // Active: day 15 of 30 (50% pace), target 100M -> actual 50M is on pace ('ok'), actual 35M (< 80% of 50M pace = 40M) is 'over'
    expect(evaluateRevenueStatus(new Decimal('50000000'), new Decimal('100000000'), 80, 'active', 15, 30).status).toBe('ok');
    expect(evaluateRevenueStatus(new Decimal('45000000'), new Decimal('100000000'), 80, 'active', 15, 30).status).toBe('warning');
    expect(evaluateRevenueStatus(new Decimal('35000000'), new Decimal('100000000'), 80, 'active', 15, 30).status).toBe('over');

    // Active Day 1 (< 10% elapsed): zero sales does not fire noisy critical shortfall
    expect(evaluateRevenueStatus(new Decimal('0'), new Decimal('100000000'), 80, 'active', 1, 30).status).toBe('ok');
    expect(evaluateRevenueStatus(new Decimal('0'), new Decimal('100000000'), 80, 'active', 3, 30).status).toBe('over');
  });

  it('suppresses false alarms when COGS/revenue targets are missing or only partially set across a quarter', () => {
    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    const noTargets = buildBudgetRollup({
      period: '2026-Q1',
      today: '2026-04-15',
      books,
      booksStart: '2026-01-01',
      manualEntries: [],
      monthlyLedger: [
        { month: '2026-01', revenue: '50000000', cogs: '30000000', opexRows: [] },
        { month: '2026-02', revenue: '50000000', cogs: '30000000', opexRows: [] },
        { month: '2026-03', revenue: '50000000', cogs: '30000000', opexRows: [] },
      ],
    });
    expect(noTargets.summary.revenue.status).toBe('ok');
    expect(noTargets.summary.cogs.status).toBe('ok');
    expect(noTargets.summary.grossProfit.budget).toBeNull();
    expect(noTargets.summary.grossProfit.variance).toBeNull();
    expect(noTargets.summary.netProfit.budget).toBeNull();
    expect(noTargets.summary.netProfit.variance).toBeNull();
    expect(noTargets.alerts).toHaveLength(0);

    const partial = buildBudgetRollup({
      period: '2026-Q1',
      today: '2026-04-15',
      books,
      booksStart: '2026-01-01',
      manualEntries: [
        { periodYm: '2026-01', category: 'revenue_target', budgetAmount: '100000000', warningPct: 80 },
        { periodYm: '2026-01', category: 'cogs_target', budgetAmount: '20000000', warningPct: 80 },
      ],
      monthlyLedger: [
        { month: '2026-01', revenue: '40000000', cogs: '30000000', opexRows: [] },
        { month: '2026-02', revenue: '40000000', cogs: '30000000', opexRows: [] },
        { month: '2026-03', revenue: '40000000', cogs: '30000000', opexRows: [] },
      ],
    });
    expect(partial.summary.revenue.monthsWithManual).toBe(1);
    expect(partial.summary.revenue.status).toBe('ok');
    expect(partial.summary.cogs.monthsWithManual).toBe(1);
    expect(partial.summary.cogs.status).toBe('ok');
    expect(partial.summary.grossProfit.budget).toBeNull();
    expect(partial.summary.grossProfit.variance).toBeNull();
    expect(partial.summary.netProfit.budget).toBeNull();
    expect(partial.summary.netProfit.variance).toBeNull();
    expect(partial.alerts).toHaveLength(0);
  });

  it('emits warning alerts when custom warningPct is crossed and applies 10% grace to active pacing alerts', () => {
    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    // Day 28 of 30: spend 75% against 70% threshold -> status 'warning' MUST emit an alert
    const thresholdHit = buildBudgetRollup({
      period: '2026-04',
      today: '2026-04-28',
      books,
      booksStart: '2026-01-01',
      manualEntries: [{ periodYm: '2026-04', category: 'ads', budgetAmount: '10000000', warningPct: 70 }],
      monthlyLedger: [{ month: '2026-04', revenue: '0', cogs: '0', opexRows: [{ accountCode: '6421', net: '7500000' }] }],
    });
    expect(thresholdHit.opexCategories.find((c) => c.category === 'ads')!.status).toBe('warning');
    expect(thresholdHit.alerts.some((a) => a.category === 'ads' && a.kind === 'pacing_at_risk')).toBe(true);

    // Day 1 of 30 (< 10% elapsed): front-loaded rent at 50% of cap does NOT trigger noisy pacing_at_risk
    const dayOne = buildBudgetRollup({
      period: '2026-04',
      today: '2026-04-01',
      books,
      booksStart: '2026-01-01',
      manualEntries: [{ periodYm: '2026-04', category: 'rent', budgetAmount: '10000000', warningPct: 80 }],
      monthlyLedger: [{ month: '2026-04', revenue: '0', cogs: '0', opexRows: [{ accountCode: '64227', net: '5000000' }] }],
    });
    expect(dayOne.alerts.some((a) => a.category === 'rent')).toBe(false);
  });

  it('builds quarterly rollup across Revenue, COGS, OpEx, Gross Profit, Net Profit, and alerts for VN & Global', () => {
    const books = [{ regime: 'us_gaap', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    const out = buildBudgetRollup({
      period: '2026-Q1',
      today: '2026-04-15',
      books,
      booksStart: '2025-10-01',
      bookCurrency: 'USD',
      manualEntries: [
        { periodYm: '2026-01', category: 'revenue_target', budgetAmount: '10000.00', warningPct: 85 },
        { periodYm: '2026-02', category: 'revenue_target', budgetAmount: '10000.00', warningPct: 85 },
        { periodYm: '2026-03', category: 'revenue_target', budgetAmount: '10000.00', warningPct: 85 },
        { periodYm: '2026-01', category: 'cogs_target', budgetAmount: '4000.00', warningPct: 80 },
        { periodYm: '2026-02', category: 'cogs_target', budgetAmount: '4000.00', warningPct: 80 },
        { periodYm: '2026-03', category: 'cogs_target', budgetAmount: '4000.00', warningPct: 80 },
        { periodYm: '2026-01', category: 'ads', budgetAmount: '1000.00', warningPct: 75 },
        { periodYm: '2026-02', category: 'ads', budgetAmount: '1000.00', warningPct: 75 },
        { periodYm: '2026-03', category: 'ads', budgetAmount: '1000.00', warningPct: 75 },
      ],
      monthlyLedger: [
        { month: '2026-01', revenue: '7000.00', cogs: '3000.00', opexRows: [{ accountCode: '6100', net: '1200.00' }] },
        { month: '2026-02', revenue: '7000.00', cogs: '3000.00', opexRows: [{ accountCode: '6100', net: '1200.00' }] },
        { month: '2026-03', revenue: '7000.00', cogs: '3000.00', opexRows: [{ accountCode: '6100', net: '1200.00' }] },
      ],
    });

    expect(out.currency).toBe('USD');
    expect(out.regime).toBe('us_gaap');
    expect(out.summary.revenue.budget).toBe('30000');
    expect(out.summary.revenue.actual).toBe('21000');
    expect(out.summary.revenue.variance).toBe('-9000');
    expect(out.summary.revenue.status).toBe('over'); // 70% < 85%
    expect(out.summary.cogs.budget).toBe('12000');
    expect(out.summary.cogs.actual).toBe('9000');
    expect(out.summary.cogs.variance).toBe('3000');
    expect(out.summary.grossProfit.budget).toBe('18000');
    expect(out.summary.grossProfit.actual).toBe('12000');
    expect(out.summary.grossProfit.marginPct).toBe('57.1');
    expect(out.summary.opexTotal.budget).toBe('3000');
    expect(out.summary.opexTotal.actual).toBe('3600');
    expect(out.summary.netProfit.budget).toBe('15000');
    expect(out.summary.netProfit.actual).toBe('8400');
    expect(out.summary.netProfit.marginPct).toBe('40.0');
    expect(out.alerts.map((a) => `${a.category}:${a.kind}`)).toEqual([
      'revenue_target:revenue_shortfall',
      'ads:over_budget',
    ]);
  });

  it('guards OpEx status, alerts, and operating profit budget when booksStart falls inside the period', () => {
    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    const out = buildBudgetRollup({
      period: '2026-Q1',
      today: '2026-04-15',
      books,
      booksStart: '2026-01-01',
      manualEntries: [
        { periodYm: '2026-01', category: 'revenue_target', budgetAmount: '100000000', warningPct: 80 },
        { periodYm: '2026-02', category: 'revenue_target', budgetAmount: '100000000', warningPct: 80 },
        { periodYm: '2026-03', category: 'revenue_target', budgetAmount: '100000000', warningPct: 80 },
        { periodYm: '2026-01', category: 'cogs_target', budgetAmount: '60000000', warningPct: 80 },
        { periodYm: '2026-02', category: 'cogs_target', budgetAmount: '60000000', warningPct: 80 },
        { periodYm: '2026-03', category: 'cogs_target', budgetAmount: '60000000', warningPct: 80 },
      ],
      monthlyLedger: [
        { month: '2026-01', revenue: '100000000', cogs: '40000000', opexRows: [{ accountCode: '64227', net: '10000000' }] },
        { month: '2026-02', revenue: '100000000', cogs: '40000000', opexRows: [{ accountCode: '64227', net: '10000000' }] },
        { month: '2026-03', revenue: '100000000', cogs: '40000000', opexRows: [{ accountCode: '64227', net: '10000000' }] },
      ],
    });
    const rent = out.opexCategories.find((c) => c.category === 'rent')!;
    expect(rent.coveredMonths).toBe(2);
    expect(rent.status).toBe('ok');
    expect(rent.percentUsed).toBeNull();
    expect(out.summary.opexTotal.status).toBe('ok');
    expect(out.summary.opexTotal.percentUsed).toBeNull();
    expect(out.summary.grossProfit.budget).toBe('120000000');
    expect(out.summary.netProfit.budget).toBeNull();
    expect(out.summary.netProfit.variance).toBeNull();
    expect(out.alerts).toHaveLength(0);
  });

  it('excludes balance-sheet WIP accounts (154/1220) from operating profit and handles 154 -> 632 transfers across periods', () => {
    const books = [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
    // Period 1: open WIP Dr 154 / Cr 331 for 100M must NOT reduce operating profit
    const period1 = buildBudgetRollup({
      period: '2026-04',
      today: '2026-05-10',
      books,
      booksStart: '2025-10-01',
      manualEntries: [],
      monthlyLedger: [
        { month: '2026-04', revenue: '200000000', cogs: '0', opexRows: [{ accountCode: '1541', net: '100000000' }, { accountCode: '6422', net: '20000000' }] },
      ],
    });
    expect(period1.summary.opexTotal.actual).toBe('120000000'); // OpEx cap still tracks 154 + 6422
    expect(period1.summary.netProfit.actual).toBe('180000000'); // Operating profit = 200M - 0 - 20M (excludes 154!)

    // Period 2: WIP transferred to COGS (Dr 632 / Cr 154 for 100M) -> COGS +100M, 154 -100M, operating profit drops by 100M
    const period2 = buildBudgetRollup({
      period: '2026-05',
      today: '2026-06-10',
      books,
      booksStart: '2025-10-01',
      manualEntries: [],
      monthlyLedger: [
        { month: '2026-05', revenue: '200000000', cogs: '100000000', opexRows: [{ accountCode: '1541', net: '-100000000' }, { accountCode: '6422', net: '20000000' }] },
      ],
    });
    expect(period2.summary.netProfit.actual).toBe('80000000'); // 200M - 100M - 20M = 80M
    expect(period2.summary.wipExcluded).toBe('-100000000');

    // Manual cap on a category with WIP (1541) makes netProfit.budget null so target & actual stay on compatible bases
    const manualWithWip = buildBudgetRollup({
      period: '2026-04',
      today: '2026-05-10',
      books,
      booksStart: '2025-10-01',
      manualEntries: [
        { periodYm: '2026-04', category: 'revenue_target', budgetAmount: '200000000', warningPct: 80 },
        { periodYm: '2026-04', category: 'cogs_target', budgetAmount: '0', warningPct: 80 },
        { periodYm: '2026-04', category: 'payroll_bhxh', budgetAmount: '100000000', warningPct: 80 },
      ],
      monthlyLedger: [
        { month: '2026-04', revenue: '200000000', cogs: '0', opexRows: [{ accountCode: '1541', net: '100000000' }] },
      ],
    });
    expect(manualWithWip.summary.wipExcluded).toBe('100000000');
    expect(manualWithWip.summary.netProfit.actual).toBe('200000000');
    expect(manualWithWip.summary.netProfit.budget).toBeNull();
    expect(manualWithWip.summary.netProfit.variance).toBeNull();
  });
});
