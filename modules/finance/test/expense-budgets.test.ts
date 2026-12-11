// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Monthly Operating Expense Budgets pure domain engine (#7929, Wave 65a; Refs #7892).
import { describe, expect, it } from 'vitest';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildExpenseBudgets,
  classifyExpenseAccount,
  evaluateBudgetStatus,
  isOperatingExpenseAccount,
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
});
