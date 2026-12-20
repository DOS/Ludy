// SPDX-License-Identifier: AGPL-3.0-only
import { Decimal, money, type Money } from '../money.ts';

type DecimalInstance = ReturnType<typeof money>;

export const COMMISSION_PRESET_KINDS = [
  'flat_rate',
  'progressive_tiers',
  'quota_attainment',
] as const;
export type CommissionPresetKind = (typeof COMMISSION_PRESET_KINDS)[number];

export const COMMISSION_RECOGNITION_BASES = [
  'collected_131',
  'confirmed_order',
  'manual_batch',
] as const;
export type CommissionRecognitionBasis = (typeof COMMISSION_RECOGNITION_BASES)[number];

export const COMMISSION_REVENUE_BASES = [
  'subtotal_ex_vat',
  'total_incl_vat',
] as const;
export type CommissionRevenueBasis = (typeof COMMISSION_REVENUE_BASES)[number];

export interface ProgressiveCommissionTier {
  minVnd: Money;
  maxVnd: Money | null;
  ratePct: Money;
}

export interface QuotaAttainmentCommissionTier {
  minAttainmentPct: Money;
  maxAttainmentPct: Money | null;
  ratePct: Money;
}

export type CommissionTier = ProgressiveCommissionTier | QuotaAttainmentCommissionTier;

export interface CommissionPlanRule {
  presetKind: CommissionPresetKind;
  flatRatePct?: Money | null;
  tiers?: readonly CommissionTier[];
}

export interface VnSmeCommissionPreset {
  code: 'vn_sme_flat_3pct' | 'vn_sme_progressive_3tier' | 'vn_sme_quota_attainment';
  nameVi: string;
  nameEn: string;
  presetKind: CommissionPresetKind;
  recognitionBasis: CommissionRecognitionBasis;
  revenueBasis: CommissionRevenueBasis;
  flatRatePct: Money | null;
  tiers: readonly CommissionTier[];
  defaultClawbackEnabled: boolean;
}

export const VN_SME_COMMISSION_PRESETS: readonly VnSmeCommissionPreset[] = [
  {
    code: 'vn_sme_flat_3pct',
    nameVi: 'Hoa hồng cố định 3% theo doanh thu thực thu',
    nameEn: 'Flat 3% on collected revenue',
    presetKind: 'flat_rate',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: '3.000',
    tiers: [],
    defaultClawbackEnabled: true,
  },
  {
    code: 'vn_sme_progressive_3tier',
    nameVi: 'Hoa hồng bậc thang 3 mức (2% / 4% / 6%)',
    nameEn: '3-tier progressive brackets (2% / 4% / 6%)',
    presetKind: 'progressive_tiers',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: null,
    tiers: [
      { minVnd: '0', maxVnd: '100000000', ratePct: '2.000' },
      { minVnd: '100000000', maxVnd: '300000000', ratePct: '4.000' },
      { minVnd: '300000000', maxVnd: null, ratePct: '6.000' },
    ],
    defaultClawbackEnabled: true,
  },
  {
    code: 'vn_sme_quota_attainment',
    nameVi: 'Hoa hồng theo tỷ lệ hoàn thành chỉ tiêu (80% / 100% / 120%)',
    nameEn: 'Quota attainment tiers (80% / 100% / 120%)',
    presetKind: 'quota_attainment',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: null,
    tiers: [
      { minAttainmentPct: '80.00', maxAttainmentPct: '100.00', ratePct: '2.000' },
      { minAttainmentPct: '100.00', maxAttainmentPct: '120.00', ratePct: '4.000' },
      { minAttainmentPct: '120.00', maxAttainmentPct: null, ratePct: '6.000' },
    ],
    defaultClawbackEnabled: true,
  },
];

export interface CommissionBracketSlice {
  minVnd: Money;
  maxVnd: Money | null;
  ratePct: Money;
  sliceRevenueVnd: Money;
  sliceCommissionVnd: Money;
}

export interface CalculateSalesCommissionInput {
  plan: CommissionPlanRule;
  grossRevenueVnd: Money;
  splitPct?: Money;
  priorCumulativeRevenueVnd?: Money;
  quotaTargetVnd?: Money | null;
}

export interface CommissionCalculationResult {
  splitPct: Money;
  eligibleRevenueVnd: Money;
  priorCumulativeRevenueVnd: Money;
  newCumulativeRevenueVnd: Money;
  quotaTargetVnd: Money | null;
  quotaAttainmentPct: Money | null;
  effectiveRatePct: Money;
  commissionAmountVnd: Money;
  bracketBreakdown: CommissionBracketSlice[];
}

export interface CalculateCommissionClawbackInput {
  originalCommissionVnd: Money;
  refundRatioPct?: Money;
}

export interface CommissionClawbackResult {
  refundRatioPct: Money;
  clawbackMagnitudeVnd: Money;
  clawbackAmountVnd: Money;
}

export interface NetPayrollCommissionLineInput {
  commissionAmountVnd: Money;
}

export interface NetPayrollCommissionSummary {
  grossCommissionVnd: Money;
  totalClawbackVnd: Money;
  rawNetVnd: Money;
  payableCommissionVnd: Money;
  carryoverClawbackVnd: Money;
  art102FloorApplied: boolean;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const MAX_COMMISSION_TIERS = 10;

function formatSignedZeroSafe(value: DecimalInstance, decimals?: number): Money {
  const rounded =
    decimals === undefined
      ? value
      : value.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) {
    return decimals === undefined || decimals === 0 ? '0' : new Decimal(0).toFixed(decimals);
  }
  return decimals === undefined ? rounded.toFixed() : rounded.toFixed(decimals);
}

export function roundCommissionVnd(amount: Money | DecimalInstance): Money {
  const dec = typeof amount === 'string' ? money(amount) : amount;
  return formatSignedZeroSafe(dec, 0);
}

function parseNonNegative(label: string, raw: Money): DecimalInstance {
  const dec = money(raw);
  if (dec.isNegative()) {
    throw new Error(`${label} must be non-negative`);
  }
  return dec;
}

function parseRatePct(label: string, raw: Money): DecimalInstance {
  const dec = money(raw);
  if (dec.isNegative() || dec.greaterThan(HUNDRED)) {
    throw new Error(`${label} must be between 0 and 100`);
  }
  return dec;
}

function parseSplitPct(label: string, raw: Money): DecimalInstance {
  const dec = money(raw);
  if (dec.lessThanOrEqualTo(ZERO) || dec.greaterThan(HUNDRED)) {
    throw new Error(`${label} must be greater than 0 and at most 100`);
  }
  return dec;
}

function isProgressiveTier(tier: CommissionTier): tier is ProgressiveCommissionTier {
  return 'minVnd' in tier;
}

function isQuotaTier(tier: CommissionTier): tier is QuotaAttainmentCommissionTier {
  return 'minAttainmentPct' in tier;
}

export function validateCommissionPlanRule(rule: CommissionPlanRule): {
  presetKind: CommissionPresetKind;
  flatRatePct: Money | null;
  tiers: CommissionTier[];
} {
  const rawTiers = rule.tiers ?? [];

  if (rule.presetKind === 'flat_rate') {
    if (rule.flatRatePct === null || rule.flatRatePct === undefined) {
      throw new Error('flat_rate plan requires flatRatePct');
    }
    if (rawTiers.length > 0) {
      throw new Error('flat_rate plan must not define tiers');
    }
    const rate = parseRatePct('flatRatePct', rule.flatRatePct);
    return {
      presetKind: 'flat_rate',
      flatRatePct: formatSignedZeroSafe(rate, 3),
      tiers: [],
    };
  }

  if (rule.flatRatePct !== null && rule.flatRatePct !== undefined) {
    throw new Error(`${rule.presetKind} plan must not set flatRatePct`);
  }
  if (rawTiers.length < 1 || rawTiers.length > MAX_COMMISSION_TIERS) {
    throw new Error(`${rule.presetKind} plan requires between 1 and ${MAX_COMMISSION_TIERS} tiers`);
  }

  if (rule.presetKind === 'progressive_tiers') {
    const normalized: ProgressiveCommissionTier[] = [];
    let expectedMin = ZERO;

    for (let i = 0; i < rawTiers.length; i += 1) {
      const tier = rawTiers[i]!;
      if (!isProgressiveTier(tier)) {
        throw new Error(`progressive_tiers[${i}] must specify minVnd and maxVnd`);
      }
      const minDec = parseNonNegative(`progressive_tiers[${i}].minVnd`, tier.minVnd);
      if (!minDec.equals(expectedMin)) {
        throw new Error(
          `progressive_tiers[${i}].minVnd must equal ${expectedMin.toFixed()} for contiguous brackets`,
        );
      }
      const rateDec = parseRatePct(`progressive_tiers[${i}].ratePct`, tier.ratePct);
      let maxNorm: Money | null = null;
      if (tier.maxVnd !== null) {
        const maxDec = parseNonNegative(`progressive_tiers[${i}].maxVnd`, tier.maxVnd);
        if (maxDec.lessThanOrEqualTo(minDec)) {
          throw new Error(`progressive_tiers[${i}].maxVnd must be greater than minVnd`);
        }
        expectedMin = maxDec;
        maxNorm = formatSignedZeroSafe(maxDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
      } else if (i !== rawTiers.length - 1) {
        throw new Error('Only the final progressive tier may have maxVnd = null');
      }
      normalized.push({
        minVnd: formatSignedZeroSafe(minDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
        maxVnd: maxNorm,
        ratePct: formatSignedZeroSafe(rateDec, 3),
      });
    }

    return {
      presetKind: 'progressive_tiers',
      flatRatePct: null,
      tiers: normalized,
    };
  }

  // quota_attainment
  const normalized: QuotaAttainmentCommissionTier[] = [];
  let prevMax: DecimalInstance | null = null;

  for (let i = 0; i < rawTiers.length; i += 1) {
    const tier = rawTiers[i]!;
    if (!isQuotaTier(tier)) {
      throw new Error(`quota_attainment[${i}] must specify minAttainmentPct and maxAttainmentPct`);
    }
    const minDec = parseNonNegative(
      `quota_attainment[${i}].minAttainmentPct`,
      tier.minAttainmentPct,
    );
    if (prevMax !== null && minDec.lessThan(prevMax)) {
      throw new Error(`quota_attainment[${i}].minAttainmentPct overlaps previous tier`);
    }
    const rateDec = parseRatePct(`quota_attainment[${i}].ratePct`, tier.ratePct);
    let maxNorm: Money | null = null;
    if (tier.maxAttainmentPct !== null) {
      const maxDec = parseNonNegative(
        `quota_attainment[${i}].maxAttainmentPct`,
        tier.maxAttainmentPct,
      );
      if (maxDec.lessThanOrEqualTo(minDec)) {
        throw new Error(
          `quota_attainment[${i}].maxAttainmentPct must be greater than minAttainmentPct`,
        );
      }
      prevMax = maxDec;
      maxNorm = formatSignedZeroSafe(maxDec, 2);
    } else if (i !== rawTiers.length - 1) {
      throw new Error('Only the final quota_attainment tier may have maxAttainmentPct = null');
    } else {
      prevMax = null;
    }

    normalized.push({
      minAttainmentPct: formatSignedZeroSafe(minDec, 2),
      maxAttainmentPct: maxNorm,
      ratePct: formatSignedZeroSafe(rateDec, 3),
    });
  }

  return {
    presetKind: 'quota_attainment',
    flatRatePct: null,
    tiers: normalized,
  };
}

export function applyRevenueSplit(grossRevenueVnd: Money, splitPct: Money = '100'): Money {
  const gross = parseNonNegative('grossRevenueVnd', grossRevenueVnd);
  const split = parseSplitPct('splitPct', splitPct);
  const eligible = gross.mul(split).div(HUNDRED).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return formatSignedZeroSafe(eligible);
}

export function calculateSalesCommission(
  input: CalculateSalesCommissionInput,
): CommissionCalculationResult {
  const normalizedPlan = validateCommissionPlanRule(input.plan);
  const splitDec = parseSplitPct('splitPct', input.splitPct ?? '100');
  const eligibleStr = applyRevenueSplit(input.grossRevenueVnd, formatSignedZeroSafe(splitDec, 3));
  const eligibleDec = money(eligibleStr);
  const priorDec = parseNonNegative(
    'priorCumulativeRevenueVnd',
    input.priorCumulativeRevenueVnd ?? '0',
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const newCumDec = priorDec.plus(eligibleDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  let quotaTargetNorm: Money | null = null;
  let quotaTargetDec: DecimalInstance | null = null;
  if (input.quotaTargetVnd !== null && input.quotaTargetVnd !== undefined) {
    quotaTargetDec = parseNonNegative('quotaTargetVnd', input.quotaTargetVnd).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );
    quotaTargetNorm = formatSignedZeroSafe(quotaTargetDec);
  }

  if (normalizedPlan.presetKind === 'flat_rate') {
    const rateDec = money(normalizedPlan.flatRatePct!);
    const rawCommission = eligibleDec.mul(rateDec).div(HUNDRED);
    const quotaAttainmentPct =
      quotaTargetDec !== null && quotaTargetDec.greaterThan(ZERO)
        ? formatSignedZeroSafe(newCumDec.mul(HUNDRED).div(quotaTargetDec), 2)
        : null;
    return {
      splitPct: formatSignedZeroSafe(splitDec, 3),
      eligibleRevenueVnd: eligibleStr,
      priorCumulativeRevenueVnd: formatSignedZeroSafe(priorDec),
      newCumulativeRevenueVnd: formatSignedZeroSafe(newCumDec),
      quotaTargetVnd: quotaTargetNorm,
      quotaAttainmentPct,
      effectiveRatePct: formatSignedZeroSafe(rateDec, 3),
      commissionAmountVnd: roundCommissionVnd(rawCommission),
      bracketBreakdown: [],
    };
  }

  if (normalizedPlan.presetKind === 'progressive_tiers') {
    const tiers = normalizedPlan.tiers as ProgressiveCommissionTier[];
    let rawCommission = ZERO;
    const bracketBreakdown: CommissionBracketSlice[] = [];

    for (const tier of tiers) {
      const tierMin = money(tier.minVnd);
      const tierMax = tier.maxVnd === null ? null : money(tier.maxVnd);
      const overlapStart = Decimal.max(priorDec, tierMin);
      const overlapEnd = tierMax === null ? newCumDec : Decimal.min(newCumDec, tierMax);

      if (overlapEnd.greaterThan(overlapStart)) {
        const sliceRevenue = overlapEnd.minus(overlapStart);
        const tierRate = money(tier.ratePct);
        const sliceCommission = sliceRevenue.mul(tierRate).div(HUNDRED);
        rawCommission = rawCommission.plus(sliceCommission);
        bracketBreakdown.push({
          minVnd: tier.minVnd,
          maxVnd: tier.maxVnd,
          ratePct: tier.ratePct,
          sliceRevenueVnd: formatSignedZeroSafe(
            sliceRevenue.toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
          ),
          sliceCommissionVnd: roundCommissionVnd(sliceCommission),
        });
      }
    }

    const effectiveRate = eligibleDec.greaterThan(ZERO)
      ? rawCommission.mul(HUNDRED).div(eligibleDec)
      : ZERO;
    const quotaAttainmentPct =
      quotaTargetDec !== null && quotaTargetDec.greaterThan(ZERO)
        ? formatSignedZeroSafe(newCumDec.mul(HUNDRED).div(quotaTargetDec), 2)
        : null;

    return {
      splitPct: formatSignedZeroSafe(splitDec, 3),
      eligibleRevenueVnd: eligibleStr,
      priorCumulativeRevenueVnd: formatSignedZeroSafe(priorDec),
      newCumulativeRevenueVnd: formatSignedZeroSafe(newCumDec),
      quotaTargetVnd: quotaTargetNorm,
      quotaAttainmentPct,
      effectiveRatePct: formatSignedZeroSafe(effectiveRate, 3),
      commissionAmountVnd: roundCommissionVnd(rawCommission),
      bracketBreakdown,
    };
  }

  // quota_attainment
  if (quotaTargetDec === null || quotaTargetDec.lessThanOrEqualTo(ZERO)) {
    return {
      splitPct: formatSignedZeroSafe(splitDec, 3),
      eligibleRevenueVnd: eligibleStr,
      priorCumulativeRevenueVnd: formatSignedZeroSafe(priorDec),
      newCumulativeRevenueVnd: formatSignedZeroSafe(newCumDec),
      quotaTargetVnd: quotaTargetNorm,
      quotaAttainmentPct: null,
      effectiveRatePct: '0.000',
      commissionAmountVnd: '0',
      bracketBreakdown: [],
    };
  }

  const attainment = newCumDec.mul(HUNDRED).div(quotaTargetDec);
  const tiers = normalizedPlan.tiers as QuotaAttainmentCommissionTier[];
  let matchedRate = ZERO;

  for (const tier of tiers) {
    const minAtt = money(tier.minAttainmentPct);
    const maxAtt = tier.maxAttainmentPct === null ? null : money(tier.maxAttainmentPct);
    if (attainment.greaterThanOrEqualTo(minAtt) && (maxAtt === null || attainment.lessThan(maxAtt))) {
      matchedRate = money(tier.ratePct);
      break;
    }
  }

  const rawCommission = eligibleDec.mul(matchedRate).div(HUNDRED);
  return {
    splitPct: formatSignedZeroSafe(splitDec, 3),
    eligibleRevenueVnd: eligibleStr,
    priorCumulativeRevenueVnd: formatSignedZeroSafe(priorDec),
    newCumulativeRevenueVnd: formatSignedZeroSafe(newCumDec),
    quotaTargetVnd: quotaTargetNorm,
    quotaAttainmentPct: formatSignedZeroSafe(attainment, 2),
    effectiveRatePct: formatSignedZeroSafe(matchedRate, 3),
    commissionAmountVnd: roundCommissionVnd(rawCommission),
    bracketBreakdown: [],
  };
}

export function calculateCommissionClawback(
  input: CalculateCommissionClawbackInput,
): CommissionClawbackResult {
  const original = money(input.originalCommissionVnd);
  if (original.lessThanOrEqualTo(ZERO)) {
    throw new Error('originalCommissionVnd must be greater than zero');
  }
  const ratio = parseSplitPct('refundRatioPct', input.refundRatioPct ?? '100');
  const rawMagnitude = original.mul(ratio).div(HUNDRED);
  const roundedMagnitude = rawMagnitude.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const magnitudeStr = formatSignedZeroSafe(roundedMagnitude, 0);
  const clawbackAmountStr = roundedMagnitude.isZero()
    ? '0'
    : `-${roundedMagnitude.toFixed(0)}`;

  return {
    refundRatioPct: formatSignedZeroSafe(ratio, 3),
    clawbackMagnitudeVnd: magnitudeStr,
    clawbackAmountVnd: clawbackAmountStr,
  };
}

export function calculateNetPayrollCommission(
  lines: readonly NetPayrollCommissionLineInput[],
): NetPayrollCommissionSummary {
  let grossCommission = ZERO;
  let totalClawback = ZERO;

  for (const line of lines) {
    const amount = money(line.commissionAmountVnd);
    if (amount.isNegative()) {
      totalClawback = totalClawback.plus(amount);
    } else {
      grossCommission = grossCommission.plus(amount);
    }
  }

  const rawNet = grossCommission.plus(totalClawback);
  const art102FloorApplied = rawNet.isNegative();
  const payable = art102FloorApplied ? ZERO : rawNet;
  const carryover = art102FloorApplied ? rawNet.abs() : ZERO;

  return {
    grossCommissionVnd: formatSignedZeroSafe(grossCommission, 0),
    totalClawbackVnd: formatSignedZeroSafe(totalClawback, 0),
    rawNetVnd: formatSignedZeroSafe(rawNet, 0),
    payableCommissionVnd: formatSignedZeroSafe(payable, 0),
    carryoverClawbackVnd: formatSignedZeroSafe(carryover, 0),
    art102FloorApplied,
  };
}
