// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  VN_SME_COMMISSION_PRESETS,
  applyRevenueSplit,
  calculateCommissionClawback,
  calculateNetPayrollCommission,
  calculateSalesCommission,
  roundCommissionVnd,
  validateCommissionPlanRule,
} from '../src/payroll/commission.ts';

describe('sales commission calculator (Stage 39C, #10855)', () => {
  it('ships three valid VN SME presets', () => {
    expect(VN_SME_COMMISSION_PRESETS.map((p) => p.code)).toEqual([
      'vn_sme_flat_3pct',
      'vn_sme_progressive_3tier',
      'vn_sme_quota_attainment',
    ]);
    for (const preset of VN_SME_COMMISSION_PRESETS) {
      const normalized = validateCommissionPlanRule({
        presetKind: preset.presetKind,
        flatRatePct: preset.flatRatePct,
        tiers: preset.tiers,
      });
      expect(normalized.presetKind).toBe(preset.presetKind);
    }
  });

  it('computes flat percentage commission with ROUND_HALF_UP to nearest VND', () => {
    const res = calculateSalesCommission({
      plan: { presetKind: 'flat_rate', flatRatePct: '3.000', tiers: [] },
      grossRevenueVnd: '33333350',
    });
    // 33,333,350 * 3% = 1,000,000.5 -> ROUND_HALF_UP -> 1,000,001
    expect(res.eligibleRevenueVnd).toBe('33333350');
    expect(res.effectiveRatePct).toBe('3.000');
    expect(res.commissionAmountVnd).toBe('1000001');
    expect(roundCommissionVnd('1234.4999')).toBe('1234');
    expect(roundCommissionVnd('1234.5')).toBe('1235');
    expect(roundCommissionVnd('-0.4')).toBe('0');
  });

  it('computes 3-tier progressive marginal brackets spanning multiple tiers', () => {
    const progressive = VN_SME_COMMISSION_PRESETS[1]!;
    // Prior 80M + new 270M = 350M cumulative:
    //   [80M, 100M] = 20M @ 2% = 400,000
    //   [100M, 300M] = 200M @ 4% = 8,000,000
    //   [300M, 350M] = 50M @ 6% = 3,000,000
    //   Total = 11,400,000 VND; effective rate = 11.4M / 270M = 4.222%
    const res = calculateSalesCommission({
      plan: { presetKind: progressive.presetKind, tiers: progressive.tiers },
      grossRevenueVnd: '270000000',
      priorCumulativeRevenueVnd: '80000000',
    });
    expect(res.eligibleRevenueVnd).toBe('270000000');
    expect(res.newCumulativeRevenueVnd).toBe('350000000');
    expect(res.commissionAmountVnd).toBe('11400000');
    expect(res.effectiveRatePct).toBe('4.222');
    expect(res.bracketBreakdown).toEqual([
      {
        minVnd: '0',
        maxVnd: '100000000',
        ratePct: '2.000',
        sliceRevenueVnd: '20000000',
        sliceCommissionVnd: '400000',
      },
      {
        minVnd: '100000000',
        maxVnd: '300000000',
        ratePct: '4.000',
        sliceRevenueVnd: '200000000',
        sliceCommissionVnd: '8000000',
      },
      {
        minVnd: '300000000',
        maxVnd: null,
        ratePct: '6.000',
        sliceRevenueVnd: '50000000',
        sliceCommissionVnd: '3000000',
      },
    ]);
  });

  it('computes quota attainment tiers across thresholds and zero/null targets', () => {
    const quotaPlan = VN_SME_COMMISSION_PRESETS[2]!;
    const rule = { presetKind: quotaPlan.presetKind, tiers: quotaPlan.tiers };

    // Below 80% threshold -> 0%
    const below = calculateSalesCommission({
      plan: rule,
      grossRevenueVnd: '79000000',
      quotaTargetVnd: '100000000',
    });
    expect(below.quotaAttainmentPct).toBe('79.00');
    expect(below.effectiveRatePct).toBe('0.000');
    expect(below.commissionAmountVnd).toBe('0');

    // Exactly 80% -> 2%
    const at80 = calculateSalesCommission({
      plan: rule,
      grossRevenueVnd: '80000000',
      quotaTargetVnd: '100000000',
    });
    expect(at80.quotaAttainmentPct).toBe('80.00');
    expect(at80.effectiveRatePct).toBe('2.000');
    expect(at80.commissionAmountVnd).toBe('1600000');

    // Cumulative 105% (prior 65M + new 40M against 100M target) -> 4% on 40M = 1,600,000
    const at105 = calculateSalesCommission({
      plan: rule,
      grossRevenueVnd: '40000000',
      priorCumulativeRevenueVnd: '65000000',
      quotaTargetVnd: '100000000',
    });
    expect(at105.quotaAttainmentPct).toBe('105.00');
    expect(at105.effectiveRatePct).toBe('4.000');
    expect(at105.commissionAmountVnd).toBe('1600000');

    // 120%+ -> 6%
    const at125 = calculateSalesCommission({
      plan: rule,
      grossRevenueVnd: '125000000',
      quotaTargetVnd: '100000000',
    });
    expect(at125.quotaAttainmentPct).toBe('125.00');
    expect(at125.effectiveRatePct).toBe('6.000');
    expect(at125.commissionAmountVnd).toBe('7500000');

    // Missing or zero target -> throws explicit error so callers never silently emit 0 VND
    expect(() =>
      calculateSalesCommission({
        plan: rule,
        grossRevenueVnd: '100000000',
        quotaTargetVnd: null,
      }),
    ).toThrow(/quotaTargetVnd greater than zero/);
    expect(() =>
      calculateSalesCommission({
        plan: rule,
        grossRevenueVnd: '100000000',
        quotaTargetVnd: '0',
      }),
    ).toThrow(/quotaTargetVnd greater than zero/);
  });

  it('applies multi-rep revenue splitPct cleanly without floating point drift', () => {
    // 100,000,000 split 33.333% = 33,333,000
    expect(applyRevenueSplit('100000000', '33.333')).toBe('33333000');
    const splitRes = calculateSalesCommission({
      plan: { presetKind: 'flat_rate', flatRatePct: '5.000', tiers: [] },
      grossRevenueVnd: '100000000',
      splitPct: '60.000',
    });
    expect(splitRes.splitPct).toBe('60.000');
    expect(splitRes.eligibleRevenueVnd).toBe('60000000');
    expect(splitRes.commissionAmountVnd).toBe('3000000');
  });

  it('computes full and partial clawbacks as negative offsets', () => {
    const full = calculateCommissionClawback({ originalCommissionVnd: '1500000' });
    expect(full).toEqual({
      refundRatioPct: '100.000',
      clawbackMagnitudeVnd: '1500000',
      clawbackAmountVnd: '-1500000',
    });

    const partial = calculateCommissionClawback({
      originalCommissionVnd: '1500001',
      refundRatioPct: '50',
    });
    // 1,500,001 * 50% = 750,000.5 -> ROUND_HALF_UP -> 750,001 -> -750001
    expect(partial).toEqual({
      refundRatioPct: '50.000',
      clawbackMagnitudeVnd: '750001',
      clawbackAmountVnd: '-750001',
    });
  });

  it('enforces Vietnam Labor Code Art. 102 zero-VND payroll floor and tracks carryover clawback', () => {
    const positive = calculateNetPayrollCommission([
      { commissionAmountVnd: '2000000' },
      { commissionAmountVnd: '-500000' },
      { commissionAmountVnd: '250000' },
    ]);
    expect(positive).toEqual({
      grossCommissionVnd: '2250000',
      totalClawbackVnd: '-500000',
      rawNetVnd: '1750000',
      payableCommissionVnd: '1750000',
      carryoverClawbackVnd: '0',
      art102FloorApplied: false,
    });

    const floored = calculateNetPayrollCommission([
      { commissionAmountVnd: '1000000' },
      { commissionAmountVnd: '-2500000' },
    ]);
    expect(floored).toEqual({
      grossCommissionVnd: '1000000',
      totalClawbackVnd: '-2500000',
      rawNetVnd: '-1500000',
      payableCommissionVnd: '0',
      carryoverClawbackVnd: '1500000',
      art102FloorApplied: true,
    });

    const negZero = calculateNetPayrollCommission([
      { commissionAmountVnd: '-0.00' },
      { commissionAmountVnd: '0' },
    ]);
    expect(negZero).toEqual({
      grossCommissionVnd: '0',
      totalClawbackVnd: '0',
      rawNetVnd: '0',
      payableCommissionVnd: '0',
      carryoverClawbackVnd: '0',
      art102FloorApplied: false,
    });
  });

  it('rejects malformed or non-contiguous tier configurations', () => {
    expect(() =>
      validateCommissionPlanRule({
        presetKind: 'flat_rate',
        flatRatePct: '101',
        tiers: [],
      }),
    ).toThrow(/between 0 and 100/);

    expect(() =>
      validateCommissionPlanRule({
        presetKind: 'progressive_tiers',
        tiers: [
          { minVnd: '0', maxVnd: '100000000', ratePct: '2' },
          { minVnd: '150000000', maxVnd: null, ratePct: '4' },
        ],
      }),
    ).toThrow(/contiguous/);

    expect(() =>
      validateCommissionPlanRule({
        presetKind: 'quota_attainment',
        tiers: [
          { minAttainmentPct: '80', maxAttainmentPct: '110', ratePct: '2' },
          { minAttainmentPct: '100', maxAttainmentPct: null, ratePct: '4' },
        ],
      }),
    ).toThrow(/overlaps/);

    expect(() =>
      validateCommissionPlanRule({
        presetKind: 'progressive_tiers',
        tiers: [{ minVnd: '0', maxVnd: '0.001', ratePct: '2' }],
      }),
    ).toThrow(/greater than minVnd/);

    expect(() =>
      validateCommissionPlanRule({
        presetKind: 'quota_attainment',
        tiers: [{ minAttainmentPct: '80.001', maxAttainmentPct: '80.004', ratePct: '2' }],
      }),
    ).toThrow(/greater than minAttainmentPct/);
  });
});
