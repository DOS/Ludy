// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-1 (#11624): Pure decimal.js unit tests for multi-currency Global Mode
// Gross-to-Net payroll calculator, global contractor payouts, international GL posting maps
// (us_gaap, uk_gaap, ifrs_sme), and global budget forecast (0% VN statutory burden & 0 Tet cliff).
import { describe, expect, it } from 'vitest';
import {
  CONTRACTOR_POSTING_MAPS,
  PAYROLL_POSTING_MAPS,
  PAYROLL_REGIMES,
  PAY_FUNCTIONS,
  PayrollRefusedError,
  buildContractorPostingLines,
  buildPosting,
  calculateBudgetVariance,
  calculateEmployerStatutoryBurden,
  calculateGlobalPayroll,
  calculatePayrollRevenueRatio,
  computeGlobalContractorPayout,
  money,
  payrollCurrencyMinorUnits,
  projectPayrollCashOutflow,
  simulateHireImpact,
  type GlobalDeductionRuleInput,
} from '../src/index.ts';

describe('Stage 40 global payroll calculator (#11624)', () => {
  it('supports zero-setup Global OPC with 0 deduction rules across 2-, 0-, 3-, and 4-decimal currencies', () => {
    const cases = [
      { currency: 'USD', baseWage: '5000', expectedGross: '5000.00', minorUnits: 2 },
      { currency: 'EUR', baseWage: '4250.5', expectedGross: '4250.50', minorUnits: 2 },
      { currency: 'GBP', baseWage: '3800.125', expectedGross: '3800.13', minorUnits: 2 },
      { currency: 'SGD', baseWage: '6100.004', expectedGross: '6100.00', minorUnits: 2 },
      { currency: 'JPY', baseWage: '450000.5', expectedGross: '450001', minorUnits: 0 },
      { currency: 'KRW', baseWage: '3500000.4', expectedGross: '3500000', minorUnits: 0 },
      { currency: 'VND', baseWage: '20000000', expectedGross: '20000000', minorUnits: 0 },
      { currency: 'KWD', baseWage: '1250.1235', expectedGross: '1250.124', minorUnits: 3 },
      { currency: 'CLF', baseWage: '10.12345', expectedGross: '10.1235', minorUnits: 4 },
    ] as const;

    for (const c of cases) {
      expect(payrollCurrencyMinorUnits(c.currency)).toBe(c.minorUnits);
      const res = calculateGlobalPayroll(
        { baseWage: c.baseWage },
        { month: '2026-10', currency: c.currency, standardWorkingDays: '22' },
        [],
      );
      expect(res.currency).toBe(c.currency);
      expect(res.minorUnits).toBe(c.minorUnits);
      expect(res.gross).toBe(c.expectedGross);
      expect(res.net).toBe(c.expectedGross);
      expect(res.employerCost).toBe(c.expectedGross);
      expect(res.employeeInsurance).toBe('0');
      expect(res.employerInsurance).toBe('0');
      expect(res.unionFee).toBe('0');
      expect(res.pit).toBe('0');
      expect(res.breakdown.insurance.funds).toEqual([]);
      expect(res.rulesUsed).toEqual([]);
      expect(res.checks).toEqual([]);
      expect(res.appliedDeductionRules).toEqual([]);
    }
  });

  it('applies flat and pct_of_gross voluntary deduction rules and preserves exact gross - pit - deductions = net', () => {
    const rules: GlobalDeductionRuleInput[] = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        code: 'FED_TAX',
        label: 'Federal Withholding',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        flatAmount: null,
        ratePct: '12.5',
        currency: 'USD',
        active: true,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        code: 'HEALTH_INS',
        label: 'Medical Plan',
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: '185.50',
        ratePct: null,
        currency: 'USD',
        active: true,
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        code: 'PARKING',
        label: 'Garage Pass',
        kind: 'other_deduction',
        calcMode: 'flat',
        flatAmount: '40',
        ratePct: null,
        currency: 'USD',
        active: true,
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        code: 'ARCHIVED_RULE',
        label: 'Old Rule',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        flatAmount: null,
        ratePct: '50',
        currency: 'USD',
        active: false,
      },
    ];

    const res = calculateGlobalPayroll(
      {
        baseWage: '5000.00',
        allowances: [{ label: 'Remote Stipend', amount: '250.00' }],
      },
      {
        month: '2026-10',
        currency: 'USD',
        standardWorkingDays: '22',
        bonus: '300.00',
        deductions: [
          { label: 'Salary Advance', kind: 'advance', amount: '200.00' },
          { label: 'Equipment', kind: 'damage', amount: '50.00' },
        ],
      },
      rules,
    );

    // gross = 5000 + 250 + 300 = 5550.00
    // pit (12.5% of 5550) = 693.75
    // other deductions (185.50 + 40.00) = 225.50
    // advance = 200.00, damage = 50.00
    // net = 5550.00 - 693.75 - 200.00 - 50.00 - 225.50 = 4380.75
    expect(res.gross).toBe('5550.00');
    expect(res.pit).toBe('693.75');
    expect(res.breakdown.deductions.advance).toBe('200.00');
    expect(res.breakdown.deductions.damage).toBe('50.00');
    expect(res.breakdown.deductions.other).toBe('225.50');
    expect(res.breakdown.deductions.total).toBe('475.50');
    expect(res.net).toBe('4380.75');
    expect(res.employeeInsurance).toBe('0');
    expect(res.employerInsurance).toBe('0');
    expect(res.unionFee).toBe('0');
    expect(res.employerCost).toBe('5550.00');
    expect(res.breakdown.insurance.funds).toEqual([]);
    expect(res.rulesUsed).toEqual([]);
    expect(res.appliedDeductionRules).toHaveLength(3);

    const checkNet = money(res.gross)
      .minus(res.pit)
      .minus(res.breakdown.deductions.advance)
      .minus(res.breakdown.deductions.damage)
      .minus(res.breakdown.deductions.other);
    expect(checkNet.equals(money(res.net))).toBe(true);
  });

  it('rounds KWD 3-decimal percentage deductions with ROUND_HALF_UP and rejects currency mismatch', () => {
    const rule: GlobalDeductionRuleInput = {
      id: '55555555-5555-4555-8555-555555555555',
      code: 'TAX_KWD',
      label: 'Voluntary Tax',
      kind: 'withholding_tax',
      calcMode: 'pct_of_gross',
      flatAmount: null,
      ratePct: '7.5',
      currency: 'KWD',
    };
    const res = calculateGlobalPayroll(
      { baseWage: '1000.333' },
      { month: '2026-10', currency: 'KWD', standardWorkingDays: '22' },
      [rule],
    );
    // 1000.333 * 0.075 = 75.024975 -> 75.025
    expect(res.gross).toBe('1000.333');
    expect(res.pit).toBe('75.025');
    expect(res.net).toBe('925.308');

    expect(() =>
      calculateGlobalPayroll(
        { baseWage: '1000' },
        { month: '2026-10', currency: 'USD', standardWorkingDays: '22' },
        [rule],
      ),
    ).toThrow(PayrollRefusedError);
  });

  it('supports hourly, piece_rate, proration, and overtime without Vietnam statutory rules', () => {
    const hourly = calculateGlobalPayroll(
      { payBasis: 'hourly', baseWage: '0', hourlyRate: '35.50' },
      {
        month: '2026-10',
        currency: 'USD',
        standardWorkingDays: '22',
        workedHours: '160',
        overtime: [{ dayKind: 'normal_day', hours: '10' }],
      },
    );
    // regular: 35.50 * 160 = 5680.00; OT: 35.50 * 10 * 1.5 = 532.50; gross = 6212.50
    expect(hourly.gross).toBe('6212.50');
    expect(hourly.net).toBe('6212.50');
    expect(hourly.rulesUsed).toEqual([]);

    // Monthly overtime uses unrounded hourly rate (5000 / 176 * 10 * 1.5 = 426.1363... -> 426.14, not 426.15).
    const monthlyOt = calculateGlobalPayroll(
      { payBasis: 'monthly', baseWage: '5000.00' },
      {
        month: '2026-10',
        currency: 'USD',
        standardWorkingDays: '22',
        overtime: [{ dayKind: 'normal_day', hours: '10' }],
      },
    );
    expect(monthlyOt.breakdown.pay.overtime[0]?.pay).toBe('426.14');
    expect(monthlyOt.gross).toBe('5426.14');

    const prorated = calculateGlobalPayroll(
      { baseWage: '4400.00', allowances: [{ label: 'Commute', amount: '220.00' }] },
      { month: '2026-10', currency: 'EUR', standardWorkingDays: '22', unpaidLeaveDays: '2' },
    );
    expect(prorated.gross).toBe('4200.00');
    expect(prorated.breakdown.pay.unpaidReduction).toBe('420.00');
  });
});

describe('Stage 40 global contractor payouts (#11624)', () => {
  it('computes none, flat, and pct_of_gross multi-currency contractor payouts with zero VN 2M threshold', () => {
    const zeroWithhold = computeGlobalContractorPayout({
      grossAmount: '5000.00',
      currency: 'USD',
    });
    expect(zeroWithhold).toEqual({
      currency: 'USD',
      minorUnits: 2,
      grossAmount: '5000.00',
      pitRate: '0.0000',
      pitAmount: '0',
      netAmount: '5000.00',
      exemptionCommitmentId: null,
      splitPaymentWarning: false,
    });

    const pctJpy = computeGlobalContractorPayout({
      grossAmount: '250000',
      currency: 'JPY',
      withholdingMode: 'pct_of_gross',
      withholdingRatePct: '10.21',
    });
    // 250000 * 10.21% = 25525
    expect(pctJpy.pitAmount).toBe('25525');
    expect(pctJpy.netAmount).toBe('224475');
    expect(pctJpy.pitRate).toBe('0.1021');
    expect(pctJpy.splitPaymentWarning).toBe(false);

    const flatKwd = computeGlobalContractorPayout({
      grossAmount: '1500.500',
      currency: 'KWD',
      withholdingMode: 'flat',
      withholdingFlatAmount: '150.250',
    });
    expect(flatKwd.pitAmount).toBe('150.250');
    expect(flatKwd.netAmount).toBe('1350.250');
    expect(flatKwd.exemptionCommitmentId).toBeNull();
  });
});

describe('Stage 40 international posting maps (us_gaap, uk_gaap, ifrs_sme) (#11624)', () => {
  it('registers canonical 4-digit accounts with confirmed status for all international regimes', () => {
    expect(PAYROLL_REGIMES).toEqual(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']);

    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const pMap = PAYROLL_POSTING_MAPS[regime];
      expect(pMap.status).toBe('confirmed');
      expect(pMap.expense).toEqual({
        admin: '6200',
        sales: '6100',
        production: '5000',
        overhead: '6300',
        construction: '5000',
      });
      expect(pMap.wages).toBe('2110');
      expect(pMap.pit).toBe('2220');
      expect(pMap.social).toBe('2120');
      expect(pMap.advance).toBe('1130');
      expect(pMap.otherDeductions).toBe('2390');
      expect(pMap.cash).toBe('1000');
      expect(pMap.bank).toBe('1010');

      const posting = buildPosting(regime, [
        {
          payFunction: 'admin',
          gross: '5550.00',
          funds: [],
          unionFee: '0',
          pit: '693.75',
          advance: '200.00',
          otherDeductions: '275.50',
          net: '4380.75',
        },
      ]);
      expect(posting.mapStatus).toBe('confirmed');
      const dr = posting.lines.reduce((acc, l) => acc.plus(l.debit), money(0));
      const cr = posting.lines.reduce((acc, l) => acc.plus(l.credit), money(0));
      expect(dr.equals(cr)).toBe(true);
      expect(dr.equals(money('5550.00'))).toBe(true);
      expect(posting.lines.map((l) => l.account).sort()).toEqual(['1130', '2110', '2220', '2390', '6200']);
      expect(posting.obligations.map((o) => o.kind)).toEqual(['net_pay', 'tax']);

      const cMap = CONTRACTOR_POSTING_MAPS[regime];
      expect(Object.keys(cMap.expense).sort()).toEqual([...PAY_FUNCTIONS].sort());
      expect(cMap.payable).toEqual({ '3388': '2390', '1121': '1010', '1111': '1000' });
      const cPosting = buildContractorPostingLines({
        regime,
        payableChoice: '3388',
        currency: 'USD',
        items: [{ costFunction: 'sales', grossAmount: '2000.00', pitAmount: '200.00', netAmount: '1800.00' }],
      });
      expect(cPosting.payableAccount).toBe('2390');
      expect(cPosting.lines).toEqual([
        { account: '6100', debit: '2000.00', credit: '0' },
        { account: '2220', debit: '0', credit: '200.00' },
        { account: '2390', debit: '0', credit: '1800.00' },
      ]);
    }
  });
});

describe('Stage 40 global budget forecast (#11624)', () => {
  it('computes 0% VN employer burden and 0 Tet cliff for global orgs in USD and preserves vn defaults', () => {
    const globalBurden = calculateEmployerStatutoryBurden({
      month: '2026-10',
      monthlyGrossVnd: '5000.50',
      localizationPack: 'global',
      currency: 'USD',
    });
    expect(globalBurden.monthlyGrossVnd).toBe('5000.50');
    expect(globalBurden.employerBurdenTotalVnd).toBe('0');
    expect(globalBurden.employerTotalCostVnd).toBe('5000.50');
    expect(globalBurden.effectiveBurdenRatePct).toBe('0.00');
    expect(globalBurden.rulesUsed).toEqual([]);

    const vnBurden = calculateEmployerStatutoryBurden({
      month: '2026-10',
      monthlyGrossVnd: '20000000',
      region: 'I',
    });
    expect(money(vnBurden.employerBurdenTotalVnd).greaterThan(0)).toBe(true);

    const proj = projectPayrollCashOutflow({
      startMonth: '2026-12',
      horizonMonths: 3,
      localizationPack: 'global',
      currency: 'USD',
      includeTetAccrual: true,
      tetPayoutMonth: '2027-01',
      activeEmployees: [{ id: 'emp-1', monthlyGrossVnd: '6000.25' }],
      defaultMonthlyBudgetCapVnd: '7000.00',
    });
    expect(proj.months).toHaveLength(3);
    for (const m of proj.months) {
      expect(m.totalGrossVnd).toBe('6000.25');
      expect(m.totalEmployerBurdenVnd).toBe('0');
      expect(m.tetAccrualVnd).toBe('0');
      expect(m.tetPayoutCliffVnd).toBe('0');
      expect(m.isTetPayoutMonth).toBe(false);
      expect(m.totalCashOutflowVnd).toBe('6000.25');
      expect(m.budgetVarianceVnd).toBe('999.75');
    }
    expect(proj.totals.totalCashOutflowVnd).toBe('18000.75');

    const sim = simulateHireImpact({
      month: '2026-10',
      monthlyGrossVnd: '4500.00',
      count: 2,
      localizationPack: 'global',
      currency: 'USD',
      currentMonthlyPayrollCostVnd: '10000.00',
      monthlyBudgetCapVnd: '20000.00',
    });
    expect(sim.perHireEmployerBurdenVnd).toBe('0');
    expect(sim.perHireTetAccrualVnd).toBe('0');
    expect(sim.incrementalMonthlyCashCostVnd).toBe('9000.00');
    expect(sim.incrementalAnnualCashCostVnd).toBe('108000.00');
    expect(sim.exceedsBudget).toBe(false);

    const variance = calculateBudgetVariance({
      budgetCapVnd: '20000.00',
      actualPayrollVnd: '15000.50',
      committedOffersVnd: '2500.25',
      currency: 'USD',
    });
    expect(variance.varianceVsCommittedVnd).toBe('2499.25');

    const ratio = calculatePayrollRevenueRatio({
      payrollCostVnd: '15000.50',
      revenueVnd: '60000.00',
      targetPayrollPctOfRevenue: '30',
      currency: 'USD',
    });
    expect(ratio.payrollPctOfRevenue).toBe('25.00');
    expect(ratio.exceedsTarget).toBe(false);
  });

  it('refuses negative net pay in calculateGlobalPayroll and empty withholding strings in computeGlobalContractorPayout', () => {
    expect(() =>
      calculateGlobalPayroll(
        { baseWage: '1000.00' },
        { month: '2026-10', currency: 'USD', standardWorkingDays: '22', unpaidLeaveDays: '22' },
        [
          {
            id: 'r-neg',
            code: 'BENEFIT',
            label: 'Flat Benefit',
            kind: 'benefit_deduction',
            calcMode: 'flat',
            flatAmount: '500.00',
            ratePct: null,
            currency: 'USD',
          },
        ],
      ),
    ).toThrow(PayrollRefusedError);

    expect(() =>
      computeGlobalContractorPayout({
        currency: 'USD',
        grossAmount: '1000.00',
        withholdingMode: 'flat',
        withholdingFlatAmount: '   ',
      }),
    ).toThrow(/withholdingFlatAmount is required/);

    expect(() =>
      computeGlobalContractorPayout({
        currency: 'USD',
        grossAmount: '1000.00',
        withholdingMode: 'pct_of_gross',
        withholdingRatePct: '',
      }),
    ).toThrow(/withholdingRatePct is required/);
  });
});
