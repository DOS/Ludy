// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { computeStatutoryProbationEndOn } from '../src/labor-contracts.ts';
import {
  calculateBudgetVariance,
  calculateEmployerStatutoryBurden,
  calculatePayrollRevenueRatio,
  projectPayrollCashOutflow,
  simulateHireImpact,
} from '../src/payroll/budget-forecast.ts';

describe('payroll budget & cash-outflow forecast calculator (Stage 39D, #11135)', () => {
  describe('calculateEmployerStatutoryBurden', () => {
    it('computes 21.5% employer insurance + 2% KPCD (23.5%) below caps', () => {
      const res = calculateEmployerStatutoryBurden({
        month: '2026-08',
        monthlyGrossVnd: '20000000',
        region: 'I',
      });
      expect(res.monthlyGrossVnd).toBe('20000000');
      expect(res.socialInsuranceBaseVnd).toBe('20000000');
      expect(res.unemploymentInsuranceBaseVnd).toBe('20000000');
      expect(res.bhxhEmployerVnd).toBe('3500000');
      expect(res.bhytEmployerVnd).toBe('600000');
      expect(res.bhtnEmployerVnd).toBe('200000');
      expect(res.employerInsuranceTotalVnd).toBe('4300000');
      expect(res.unionFeeEmployerVnd).toBe('400000');
      expect(res.employerBurdenTotalVnd).toBe('4700000');
      expect(res.employerTotalCostVnd).toBe('24700000');
      expect(res.effectiveBurdenRatePct).toBe('23.50');
      expect(res.rulesUsed.length).toBeGreaterThan(0);
      expect(res.hasCommentaryRules).toBe(true);
    });

    it('applies 20x reference-level cap (BHXH/BHYT/KPCD) and 20x regional minimum wage cap (BHTN) across July 2026 transition', () => {
      const june = calculateEmployerStatutoryBurden({
        month: '2026-06',
        monthlyGrossVnd: '120000000',
        region: 'I',
      });
      expect(june.socialInsuranceBaseVnd).toBe('46800000');
      expect(june.unemploymentInsuranceBaseVnd).toBe('106200000');
      expect(june.bhxhEmployerVnd).toBe('8190000');
      expect(june.bhytEmployerVnd).toBe('1404000');
      expect(june.bhtnEmployerVnd).toBe('1062000');
      expect(june.employerInsuranceTotalVnd).toBe('10656000');
      expect(june.unionFeeEmployerVnd).toBe('936000');
      expect(june.employerBurdenTotalVnd).toBe('11592000');
      expect(june.employerTotalCostVnd).toBe('131592000');

      const aug = calculateEmployerStatutoryBurden({
        month: '2026-08',
        monthlyGrossVnd: '120000000',
        region: 'I',
      });
      expect(aug.socialInsuranceBaseVnd).toBe('50600000');
      expect(aug.unemploymentInsuranceBaseVnd).toBe('106200000');
      expect(aug.bhxhEmployerVnd).toBe('8855000');
      expect(aug.bhytEmployerVnd).toBe('1518000');
      expect(aug.bhtnEmployerVnd).toBe('1062000');
      expect(aug.employerInsuranceTotalVnd).toBe('11435000');
      expect(aug.unionFeeEmployerVnd).toBe('1012000');
      expect(aug.employerBurdenTotalVnd).toBe('12447000');
      expect(aug.employerTotalCostVnd).toBe('132447000');
      expect(aug.effectiveBurdenRatePct).toBe('10.37');
    });

    it('applies Region IV BHTN cap, foreign BHTN exemption, optional union fee toggle, and uninsured probation', () => {
      const reg4 = calculateEmployerStatutoryBurden({
        month: '2026-08',
        monthlyGrossVnd: '90000000',
        region: 'IV',
        includeUnionFee: false,
      });
      expect(reg4.unemploymentInsuranceBaseVnd).toBe('74000000');
      expect(reg4.bhtnEmployerVnd).toBe('740000');
      expect(reg4.unionFeeEmployerVnd).toBe('0');

      const foreign = calculateEmployerStatutoryBurden({
        month: '2026-08',
        monthlyGrossVnd: '20000000',
        region: 'I',
        isForeign: true,
      });
      expect(foreign.unemploymentInsuranceBaseVnd).toBe('0');
      expect(foreign.bhtnEmployerVnd).toBe('0');
      expect(foreign.employerInsuranceTotalVnd).toBe('4100000');
      expect(foreign.employerBurdenTotalVnd).toBe('4500000');
      expect(foreign.effectiveBurdenRatePct).toBe('22.50');

      const uninsured = calculateEmployerStatutoryBurden({
        month: '2026-08',
        monthlyGrossVnd: '17000000',
        region: 'I',
        insured: false,
      });
      expect(uninsured.employerBurdenTotalVnd).toBe('0');
      expect(uninsured.employerTotalCostVnd).toBe('17000000');
      expect(uninsured.effectiveBurdenRatePct).toBe('0.00');
    });

    it('rejects malformed months and negative wages', () => {
      expect(() =>
        calculateEmployerStatutoryBurden({ month: '2026-13', monthlyGrossVnd: '10000000' }),
      ).toThrow(/YYYY-MM/);
      expect(() =>
        calculateEmployerStatutoryBurden({ month: '2026-08', monthlyGrossVnd: '-1' }),
      ).toThrow(/negative/);
    });
  });

  describe('projectPayrollCashOutflow', () => {
    it('projects 3-month horizon with scheduled raises, committed offers (probation -> formal), planned hires, offboarding, Tet accrual, and Tet cliff month', () => {
      const res = projectPayrollCashOutflow({
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: true,
        tetPayoutMonth: '2027-01',
        activeEmployees: [
          {
            id: 'emp-1',
            monthlyGrossVnd: '20000000',
            region: 'I',
            scheduledRaises: [{ effectiveOn: '2026-12-01', newMonthlyGrossVnd: '24000000' }],
          },
          {
            id: 'emp-leaving',
            monthlyGrossVnd: '15000000',
            region: 'I',
            endedOn: '2026-11-30',
          },
        ],
        committedOffers: [
          {
            id: 'offer-1',
            startOn: '2026-12-01',
            monthlyGrossVnd: '20000000',
            region: 'I',
            probationMonths: 1,
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
          },
        ],
        plannedHires: [
          {
            id: 'plan-1',
            headcount: 2,
            plannedStartMonth: '2027-01',
            monthlyGrossVnd: '10000000',
            region: 'I',
          },
        ],
        defaultMonthlyBudgetCapVnd: '80000000',
      });

      expect(res.months).toHaveLength(3);

      // Month 1 (2026-11): emp-1 (20M) + emp-leaving (15M) = 35M gross, burden = 4.7M + 3.525M = 8.225M
      // Tet accrual = 35,000,000 / 12 = 2,916,666.666... -> ROUND_HALF_UP = 2,916,667
      const m1 = res.months[0]!;
      expect(m1.month).toBe('2026-11');
      expect(m1.activeHeadcount).toBe(2);
      expect(m1.committedOfferHeadcount).toBe(0);
      expect(m1.plannedHireHeadcount).toBe(0);
      expect(m1.totalGrossVnd).toBe('35000000');
      expect(m1.totalEmployerBurdenVnd).toBe('8225000');
      expect(m1.tetAccrualVnd).toBe('2916667');
      expect(m1.tetPayoutCliffVnd).toBe('0');
      expect(m1.totalCashOutflowVnd).toBe('43225000');
      expect(m1.budgetVarianceVnd).toBe('36775000');

      // Month 2 (2026-12, 31 days): emp-1 raised to 24M (burden 5.64M), emp-leaving gone,
      // offer-1 starts 2026-12-01 with 1-month probation capped at 30 calendar days (2026-12-30),
      // so days 1..30 at 17M + day 31 at 20M formal => round((510M + 20M) / 31) = 17,096,774,
      // transitioning to formal/insured on 2026-12-31 (burden 4.7M).
      // Total gross = 41,096,774, burden = 10,340,000, cash outflow = 51,436,774.
      const m2 = res.months[1]!;
      expect(m2.month).toBe('2026-12');
      expect(m2.activeHeadcount).toBe(1);
      expect(m2.committedOfferHeadcount).toBe(1);
      expect(m2.activeGrossVnd).toBe('24000000');
      expect(m2.activeEmployerBurdenVnd).toBe('5640000');
      expect(m2.committedOfferGrossVnd).toBe('17096774');
      expect(m2.committedOfferEmployerBurdenVnd).toBe('4700000');
      expect(m2.totalCashOutflowVnd).toBe('51436774');

      // Month 3 (2027-01): Tet payout cliff month!
      // emp-1 (24M, burden 5.64M) + offer-1 formal (20M, burden 4.7M) + plan-1 (2 * 10M = 20M, burden 2 * 2.35M = 4.7M)
      // Total gross = 64M, total burden = 15.04M
      // Tet eligible gross (active + committed offers + planned hires) = 24M + 20M + 20M = 64M -> Tet cliff = 64M
      // Tet accrual = 64M / 12 = 5,333,333
      // Total cash outflow = 64M + 15.04M + 64M = 143.04M -> budgetVariance = 80M - 143.04M = -63.04M
      const m3 = res.months[2]!;
      expect(m3.month).toBe('2027-01');
      expect(m3.isTetPayoutMonth).toBe(true);
      expect(m3.totalHeadcount).toBe(4);
      expect(m3.totalGrossVnd).toBe('64000000');
      expect(m3.totalEmployerBurdenVnd).toBe('15040000');
      expect(m3.tetAccrualVnd).toBe('5333333');
      expect(m3.tetPayoutCliffVnd).toBe('64000000');
      expect(m3.totalCashOutflowVnd).toBe('143040000');
      expect(m3.budgetVarianceVnd).toBe('-63040000');

      expect(res.totals.peakMonth).toBe('2027-01');
      expect(res.totals.peakCashOutflowVnd).toBe('143040000');
      expect(res.totals.totalCashOutflowVnd).toBe('237701774');
    });

    it('skips months before active employee startOn and prorates the joining month while keeping full insurable basis', () => {
      const res = projectPayrollCashOutflow({
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [
          {
            id: 'emp-future-hire',
            startOn: '2026-12-16',
            monthlyGrossVnd: '31000000',
            region: 'I',
          },
        ],
      });

      // Nov 2026: before startOn -> 0 headcount, 0 cost.
      expect(res.months[0]!.activeHeadcount).toBe(0);
      expect(res.months[0]!.activeGrossVnd).toBe('0');
      expect(res.months[0]!.activeEmployerBurdenVnd).toBe('0');

      // Dec 2026 (31 days): days 16..31 = 16/31 of 31,000,000 = 16,000,000 gross;
      // statutory burden stays on full monthly 31,000,000 (23.5% = 7,285,000).
      expect(res.months[1]!.activeHeadcount).toBe(1);
      expect(res.months[1]!.activeGrossVnd).toBe('16000000');
      expect(res.months[1]!.activeEmployerBurdenVnd).toBe('7285000');

      // Jan 2027: full month active.
      expect(res.months[2]!.activeHeadcount).toBe(1);
      expect(res.months[2]!.activeGrossVnd).toBe('31000000');
      expect(res.months[2]!.activeEmployerBurdenVnd).toBe('7285000');
    });

    it('prorates mid-month scheduled raises by exact day, excludes raises after endedOn, and preserves full monthly insurable gross', () => {
      const res = projectPayrollCashOutflow({
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [
          {
            id: 'emp-mid-raise',
            monthlyGrossVnd: '20000000',
            region: 'I',
            // 2026-11 has 30 days: days 1..15 at 20M + days 16..30 at 26M => avg 23M gross;
            // insurable monthly wage basis uses full 26M (26M * 23.5% = 6,110,000).
            scheduledRaises: [{ effectiveOn: '2026-11-16', newMonthlyGrossVnd: '26000000' }],
          },
          {
            id: 'emp-leave-before-raise',
            monthlyGrossVnd: '20000000',
            region: 'I',
            // Offboards 2026-12-10 (10/31 days in Dec); raise on 2026-12-20 MUST NOT apply!
            // Dec gross = round(20,000,000 * 10 / 31) = 6,451,613;
            // insurable monthly wage basis stays unprorated 20M (20M * 23.5% = 4,700,000).
            endedOn: '2026-12-10',
            scheduledRaises: [{ effectiveOn: '2026-12-20', newMonthlyGrossVnd: '30000000' }],
          },
        ],
        committedOffers: [
          {
            id: 'offer-mid-month-insured',
            // Joins 2026-11-16 (15/30 days active in Nov), 0 probation months, insured immediately.
            // Nov gross = 10M, but insurable monthly wage basis is full 20M (burden = 4,700,000).
            startOn: '2026-11-16',
            monthlyGrossVnd: '20000000',
            region: 'I',
            probationMonths: 0,
            insured: true,
          },
        ],
      });

      const nov = res.months[0]!;
      expect(nov.month).toBe('2026-11');
      // activeGross = 23,000,000 (mid-raise) + 20,000,000 (emp-leave-before-raise) = 43,000,000
      expect(nov.activeGrossVnd).toBe('43000000');
      // activeBurden = 6,110,000 (on 26M) + 4,700,000 (on 20M) = 10,810,000
      expect(nov.activeEmployerBurdenVnd).toBe('10810000');
      // offer prorated gross = 10,000,000; full insurable burden on 20M = 4,700,000
      expect(nov.committedOfferGrossVnd).toBe('10000000');
      expect(nov.committedOfferEmployerBurdenVnd).toBe('4700000');

      const dec = res.months[1]!;
      expect(dec.month).toBe('2026-12');
      // activeGross = 26,000,000 + round(20,000,000 * 10 / 31 = 6,451,613) = 32,451,613
      expect(dec.activeGrossVnd).toBe('32451613');
      // activeBurden = 6,110,000 (26M) + 4,700,000 (unprorated 20M, raise on Dec 20 ignored) = 10,810,000
      expect(dec.activeEmployerBurdenVnd).toBe('10810000');
    });

    it('splits probationEndOn by exact day and keeps probation wage/insurance when leaving before probationEndOn', () => {
      const res = projectPayrollCashOutflow({
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [
          {
            id: 'emp-probation-split',
            // 2026-11 has 30 days: days 1..15 at 20M probation + days 16..30 at 26M formal => 23M gross;
            // transitions to formal insured (26M * 23.5% = 6,110,000).
            monthlyGrossVnd: '26000000',
            probationMonthlyGrossVnd: '20000000',
            probationEndOn: '2026-11-15',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
          {
            id: 'emp-leave-before-probation-end',
            // Probation ends 2026-12-20, but employee leaves 2026-12-10:
            // Nov: full probation 25.5M, uninsured (burden 0).
            // Dec: 10/31 of 25.5M = round(8,225,806.45) = 8,225,806, stays uninsured (burden 0).
            monthlyGrossVnd: '30000000',
            probationMonthlyGrossVnd: '25500000',
            probationEndOn: '2026-12-20',
            endedOn: '2026-12-10',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });

      const nov = res.months[0]!;
      expect(nov.activeGrossVnd).toBe('48500000'); // 23,000,000 + 25,500,000
      expect(nov.activeEmployerBurdenVnd).toBe('6110000'); // 6,110,000 + 0

      const dec = res.months[1]!;
      expect(dec.activeGrossVnd).toBe('34225806'); // 26,000,000 + 8,225,806
      expect(dec.activeEmployerBurdenVnd).toBe('6110000'); // 6,110,000 + 0
    });

    it('splits mid-month committed offer probation end by exact calendar day', () => {
      const res = projectPayrollCashOutflow({
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-mid-month-probation',
            // Starts 2026-11-16 with 1-month probation => inclusive probation end 2026-12-15.
            // Probation gross = 85% * 20M = 17M (uninsured); formal gross = 20M (insured 23.5% = 4.7M).
            // Nov (30 days): days 16..30 (15 days) at 17M => 8,500,000, burden 0.
            // Dec (31 days): days 1..15 (15 days) at 17M + days 16..31 (16 days) at 20M
            //   => round((255M + 320M) / 31) = 18,548,387, formal insured burden = 4,700,000.
            // Jan (31 days): full 20,000,000, burden = 4,700,000.
            startOn: '2026-11-16',
            monthlyGrossVnd: '20000000',
            probationMonths: 1,
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });

      const nov = res.months[0]!;
      expect(nov.month).toBe('2026-11');
      expect(nov.committedOfferGrossVnd).toBe('8500000');
      expect(nov.committedOfferEmployerBurdenVnd).toBe('0');

      const dec = res.months[1]!;
      expect(dec.month).toBe('2026-12');
      expect(dec.committedOfferGrossVnd).toBe('18548387');
      expect(dec.committedOfferEmployerBurdenVnd).toBe('4700000');

      const jan = res.months[2]!;
      expect(jan.month).toBe('2027-01');
      expect(jan.committedOfferGrossVnd).toBe('20000000');
      expect(jan.committedOfferEmployerBurdenVnd).toBe('4700000');
    });

    it('aligns committed offer probation end with Labor Code 2019 Art. 25 30-day statutory caps (2027-01-01 + 1 month -> 2027-01-30, formal/insured on 2027-01-31)', () => {
      expect(computeStatutoryProbationEndOn('2027-01-01', 1)).toBe('2027-01-30');
      expect(computeStatutoryProbationEndOn('2027-01-01', 2)).toBe('2027-03-01');
      expect(computeStatutoryProbationEndOn('2027-01-01', 3)).toBe('2027-03-01');
      expect(computeStatutoryProbationEndOn('2027-01-01', 3, 'enterprise_manager')).toBe('2027-03-31');
      expect(computeStatutoryProbationEndOn('2027-01-01', 2, 'intermediate_technical')).toBe('2027-01-30');
      // 'other' tier caps at 6 working days (default Mon-Sat skips Sun 2027-01-03 => 2027-01-07,
      // and skips Sun 2027-03-28 from Thu 2027-03-25 => Wed 2027-03-31).
      expect(computeStatutoryProbationEndOn('2027-01-01', 1, 'other')).toBe('2027-01-07');
      expect(computeStatutoryProbationEndOn('2027-03-25', 1, 'other')).toBe('2027-03-31');
      expect(computeStatutoryProbationEndOn('2027-01-01', 0)).toBeNull();
      expect(computeStatutoryProbationEndOn(null, 1)).toBeNull();

      const oneMonth = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-jan-1m',
            // 2027-01-01 + 1 month = 30 calendar days inclusive => probation ends 2027-01-30;
            // 2027-01-31 is 1 formal/insured day => round((17M * 30 + 20M * 1) / 31) = 17,096,774,
            // formal insured burden = 20M * 23.5% = 4,700,000.
            startOn: '2027-01-01',
            monthlyGrossVnd: '20000000',
            probationMonths: 1,
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });

      const jan = oneMonth.months[0]!;
      expect(jan.month).toBe('2027-01');
      expect(jan.committedOfferGrossVnd).toBe('17096774');
      expect(jan.committedOfferEmployerBurdenVnd).toBe('4700000');

      const feb = oneMonth.months[1]!;
      expect(feb.month).toBe('2027-02');
      expect(feb.committedOfferGrossVnd).toBe('20000000');
      expect(feb.committedOfferEmployerBurdenVnd).toBe('4700000');

      // Default college_or_above tier caps probationMonths: 3 at 60 calendar days (2027-03-01);
      // enterprise_manager tier allows up to 180 calendar days (3 * 30 = 90 days => 2027-03-31).
      const defaultCapped = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-jan-3m-default',
            startOn: '2027-01-01',
            monthlyGrossVnd: '20000000',
            probationMonths: 3,
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });
      expect(defaultCapped.months[0]!.committedOfferGrossVnd).toBe('17000000');
      expect(defaultCapped.months[0]!.committedOfferEmployerBurdenVnd).toBe('0');
      expect(defaultCapped.months[1]!.committedOfferGrossVnd).toBe('17000000');
      expect(defaultCapped.months[1]!.committedOfferEmployerBurdenVnd).toBe('0');
      // 2027-03 (31 days): 1 day probation (2027-03-01) + 30 formal days => round(617M / 31) = 19,903,226.
      expect(defaultCapped.months[2]!.committedOfferGrossVnd).toBe('19903226');
      expect(defaultCapped.months[2]!.committedOfferEmployerBurdenVnd).toBe('4700000');

      const managerTier = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-jan-3m-manager',
            startOn: '2027-01-01',
            monthlyGrossVnd: '20000000',
            probationMonths: 3,
            probationRoleTier: 'enterprise_manager',
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });
      expect(managerTier.months[0]!.committedOfferGrossVnd).toBe('17000000');
      expect(managerTier.months[0]!.committedOfferEmployerBurdenVnd).toBe('0');
      expect(managerTier.months[1]!.committedOfferGrossVnd).toBe('17000000');
      expect(managerTier.months[1]!.committedOfferEmployerBurdenVnd).toBe('0');
      expect(managerTier.months[2]!.committedOfferGrossVnd).toBe('17000000');
      expect(managerTier.months[2]!.committedOfferEmployerBurdenVnd).toBe('0');

      // 'other' tier starting Thu 2027-03-25 spans Sun 2027-03-28 => 6 working days end Wed 2027-03-31:
      // all 7 active days in March stay in uninsured probation (round(17M * 7 / 31) = 3,838,710, burden 0).
      const otherTier = projectPayrollCashOutflow({
        startMonth: '2027-03',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-mar-other',
            startOn: '2027-03-25',
            monthlyGrossVnd: '20000000',
            probationMonths: 1,
            probationRoleTier: 'other',
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });
      expect(otherTier.months[0]!.committedOfferGrossVnd).toBe('3838710');
      expect(otherTier.months[0]!.committedOfferEmployerBurdenVnd).toBe('0');
      expect(otherTier.months[1]!.committedOfferGrossVnd).toBe('20000000');
      expect(otherTier.months[1]!.committedOfferEmployerBurdenVnd).toBe('4700000');

      // Global localization pack keeps calendar-month probation (does not apply VN Art. 25 60-day cap).
      const globalThreeMonth = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        localizationPack: 'global',
        currency: 'USD',
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-global-3m',
            startOn: '2027-01-01',
            monthlyGrossVnd: '6000.00',
            probationMonths: 3,
            probationWagePct: '85',
          },
        ],
      });
      expect(globalThreeMonth.months[0]!.committedOfferGrossVnd).toBe('5100.00');
      expect(globalThreeMonth.months[1]!.committedOfferGrossVnd).toBe('5100.00');
      expect(globalThreeMonth.months[2]!.committedOfferGrossVnd).toBe('5100.00');
      expect(globalThreeMonth.months[2]!.committedOfferEmployerBurdenVnd).toBe('0');
    });

    it('honors explicit committed offer probationEndOn override over probationMonths and rejects invalid probationRoleTier', () => {
      const fullMonthOverride = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-override-full-jan',
            // Explicit probationEndOn overrides probationMonths: 2 (60-day cap) to end 2027-01-31.
            startOn: '2027-01-01',
            monthlyGrossVnd: '20000000',
            probationMonths: 2,
            probationEndOn: '2027-01-31',
            probationWagePct: '85',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });
      expect(fullMonthOverride.months[0]!.committedOfferGrossVnd).toBe('17000000');
      expect(fullMonthOverride.months[0]!.committedOfferEmployerBurdenVnd).toBe('0');
      expect(fullMonthOverride.months[1]!.committedOfferGrossVnd).toBe('20000000');
      expect(fullMonthOverride.months[1]!.committedOfferEmployerBurdenVnd).toBe('4700000');

      const midMonthOverride = projectPayrollCashOutflow({
        startMonth: '2027-01',
        horizonMonths: 3,
        includeTetAccrual: false,
        activeEmployees: [],
        committedOffers: [
          {
            id: 'offer-override-mid-jan',
            // 15 days probation (17M) + 16 days formal (20M) => round(575M / 31) = 18,548,387.
            startOn: '2027-01-01',
            monthlyGrossVnd: '20000000',
            probationMonthlyGrossVnd: '17000000',
            probationMonths: 2,
            probationEndOn: '2027-01-15',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
          {
            id: 'offer-override-before-start',
            // Explicit probationEndOn earlier than startOn => treated as immediately formal (22/31 days of 20M = 14,193,548).
            startOn: '2027-01-10',
            monthlyGrossVnd: '20000000',
            probationMonths: 1,
            probationEndOn: '2027-01-05',
            probationInsured: false,
            insured: true,
            region: 'I',
          },
        ],
      });
      expect(midMonthOverride.months[0]!.committedOfferGrossVnd).toBe('32741935'); // 18,548,387 + 14,193,548
      expect(midMonthOverride.months[0]!.committedOfferEmployerBurdenVnd).toBe('9400000'); // 4,700,000 + 4,700,000

      expect(() =>
        projectPayrollCashOutflow({
          startMonth: '2027-01',
          horizonMonths: 3,
          activeEmployees: [],
          committedOffers: [
            {
              id: 'offer-bad-tier',
              startOn: '2027-01-01',
              monthlyGrossVnd: '20000000',
              probationMonths: 1,
              probationRoleTier: 'invalid_tier' as 'college_or_above',
            },
          ],
        }),
      ).toThrow(/unknown probationRoleTier/);
    });

    it('supports 6 and 12 month horizons cleanly for a 1-person OPC', () => {
      const six = projectPayrollCashOutflow({
        startMonth: '2026-07',
        horizonMonths: 6,
        includeTetAccrual: false,
        activeEmployees: [{ id: 'opc-owner', monthlyGrossVnd: '12000000', region: 'I' }],
      });
      expect(six.months).toHaveLength(6);
      expect(six.totals.totalTetAccrualVnd).toBe('0');
      expect(six.totals.totalGrossVnd).toBe('72000000');
      // 12M * 23.5% = 2,820,000 * 6 = 16,920,000
      expect(six.totals.totalEmployerBurdenVnd).toBe('16920000');
      expect(six.totals.totalCashOutflowVnd).toBe('88920000');

      const twelve = projectPayrollCashOutflow({
        startMonth: '2026-01',
        horizonMonths: 12,
        includeTetAccrual: true,
        activeEmployees: [],
      });
      expect(twelve.months).toHaveLength(12);
      expect(twelve.totals.totalCashOutflowVnd).toBe('0');
    });
  });

  describe('simulateHireImpact', () => {
    it('computes +1 hire employer cost, annual cost, budget overrun, and cash runway delta', () => {
      const sim = simulateHireImpact({
        month: '2026-08',
        monthlyGrossVnd: '20000000',
        count: 1,
        region: 'I',
        includeTetAccrual: true,
        currentMonthlyPayrollCostVnd: '100000000',
        monthlyBudgetCapVnd: '120000000',
        currentMonthlyOtherBurnVnd: '50000000',
        cashReserveVnd: '1500000000',
      });

      // perHireGross = 20M, burden = 4.7M, perHireCashCost = 24.7M, Tet accrual = 1,666,667
      expect(sim.perHireMonthlyGrossVnd).toBe('20000000');
      expect(sim.perHireEmployerBurdenVnd).toBe('4700000');
      expect(sim.perHireTetAccrualVnd).toBe('1666667');
      expect(sim.perHireMonthlyCashCostVnd).toBe('24700000');
      expect(sim.perHireMonthlyAccruedCostVnd).toBe('26366667');
      // Annual = 12 * 24.7M + 20M (13th month) = 296.4M + 20M = 316.4M
      expect(sim.incrementalAnnualCashCostVnd).toBe('316400000');
      expect(sim.projectedMonthlyPayrollCostVnd).toBe('124700000');
      expect(sim.budgetVarianceBeforeVnd).toBe('20000000');
      expect(sim.budgetVarianceAfterVnd).toBe('-4700000');
      expect(sim.exceedsBudget).toBe(true);
      // Burn before = 150M -> 1500M / 150M = 10.00 months
      // Burn after = 174.7M -> 1500M / 174.7M = 8.5861... -> 8.59 months
      // Delta = 8.59 - 10.00 = -1.41 months
      expect(sim.runwayMonthsBefore).toBe('10.00');
      expect(sim.runwayMonthsAfter).toBe('8.59');
      expect(sim.runwayDeltaMonths).toBe('-1.41');
    });
  });

  describe('calculateBudgetVariance & calculatePayrollRevenueRatio', () => {
    it('classifies within_budget, near_cap, over_budget, and no_budget states with exact percentages', () => {
      const ok = calculateBudgetVariance({
        budgetCapVnd: '200000000',
        actualPayrollVnd: '120000000',
        committedOffersVnd: '30000000',
        plannedHiresVnd: '20000000',
      });
      expect(ok.actualPlusCommittedVnd).toBe('150000000');
      expect(ok.totalForecastVnd).toBe('170000000');
      expect(ok.varianceVsActualVnd).toBe('80000000');
      expect(ok.varianceVsCommittedVnd).toBe('50000000');
      expect(ok.varianceVsForecastVnd).toBe('30000000');
      expect(ok.utilizationActualPct).toBe('60.00');
      expect(ok.utilizationCommittedPct).toBe('75.00');
      expect(ok.utilizationForecastPct).toBe('85.00');
      expect(ok.status).toBe('within_budget');

      const near = calculateBudgetVariance({
        budgetCapVnd: '100000000',
        actualPayrollVnd: '92000000',
      });
      expect(near.status).toBe('near_cap');

      const over = calculateBudgetVariance({
        budgetCapVnd: '100000000',
        actualPayrollVnd: '90000000',
        committedOffersVnd: '15000000',
      });
      expect(over.varianceVsCommittedVnd).toBe('-5000000');
      expect(over.status).toBe('over_budget');

      const zero = calculateBudgetVariance({
        budgetCapVnd: '0',
        actualPayrollVnd: '10000000',
      });
      expect(zero.status).toBe('no_budget');
      expect(zero.utilizationActualPct).toBeNull();
    });

    it('computes exact payroll % of revenue and target variance', () => {
      const ratio = calculatePayrollRevenueRatio({
        payrollCostVnd: '125000000',
        revenueVnd: '400000000',
        targetPayrollPctOfRevenue: '28.00',
      });
      expect(ratio.payrollPctOfRevenue).toBe('31.25');
      expect(ratio.targetPayrollPctOfRevenue).toBe('28.00');
      expect(ratio.variancePctPoints).toBe('3.25');
      expect(ratio.exceedsTarget).toBe(true);

      const zeroRev = calculatePayrollRevenueRatio({
        payrollCostVnd: '50000000',
        revenueVnd: '0',
        targetPayrollPctOfRevenue: '30',
      });
      expect(zeroRev.revenueVnd).toBe('0');
      expect(zeroRev.payrollPctOfRevenue).toBeNull();
      expect(zeroRev.variancePctPoints).toBeNull();
      expect(zeroRev.exceedsTarget).toBe(false);

      const negRev = calculatePayrollRevenueRatio({
        payrollCostVnd: '50000000',
        revenueVnd: '-100000000',
        targetPayrollPctOfRevenue: '30',
      });
      expect(negRev.revenueVnd).toBe('-100000000');
      expect(negRev.payrollPctOfRevenue).toBeNull();
      expect(negRev.targetPayrollPctOfRevenue).toBe('30.00');
      expect(negRev.variancePctPoints).toBeNull();
      expect(negRev.exceedsTarget).toBe(false);

      const negUsdRev = calculatePayrollRevenueRatio({
        payrollCostVnd: '12000.00',
        revenueVnd: '-25000.50',
        targetPayrollPctOfRevenue: '25',
        currency: 'USD',
      });
      expect(negUsdRev.revenueVnd).toBe('-25000.50');
      expect(negUsdRev.payrollPctOfRevenue).toBeNull();
      expect(negUsdRev.exceedsTarget).toBe(false);

      const negZeroRev = calculatePayrollRevenueRatio({
        payrollCostVnd: '50000000',
        revenueVnd: '-0.2',
      });
      expect(negZeroRev.revenueVnd).toBe('0');
      expect(negZeroRev.payrollPctOfRevenue).toBeNull();

      expect(() =>
        calculatePayrollRevenueRatio({
          payrollCostVnd: '50000000',
          revenueVnd: 'not-a-number',
        }),
      ).toThrow(/decimal amount/);
    });
  });
});
