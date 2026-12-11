// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain calculator for Ly AI Quality & Efficiency Metrics (Wave 68c, Issue #8067).
// Computes straight-through approval rate, zero-AI deterministic/memory hit rate,
// median triage speed, conservative time-saved estimate, and active learned rules count.

export type AiEfficiencyWindowDays = 30 | 60 | 90;

export type AiEfficiencyItemStatus =
  | 'pending'
  | 'classified'
  | 'approved'
  | 'routed'
  | 'rejected'
  | 'failed';

export type AiEfficiencyClassifierTier =
  | 'tier1_deterministic'
  | 'tier1_5_memory'
  | 'tier2_ai'
  | 'manual';

export interface IntakeEfficiencyItemSnapshot {
  status: AiEfficiencyItemStatus;
  classifierTier: AiEfficiencyClassifierTier;
  reclassifiedAt: Date | string | null;
  createdAt: Date | string;
  approvedAt: Date | string | null;
}

export interface AiEfficiencySummary {
  windowDays: AiEfficiencyWindowDays;
  totalItems: number;
  approvedCount: number;
  straightThroughCount: number;
  straightThroughRatePct: number | null;
  zeroAiCount: number;
  zeroAiHitRatePct: number | null;
  tier2AiCount: number;
  medianTriageSeconds: number | null;
  estimatedMinutesSaved: number;
  learnedRulesCount: number;
  truncated: boolean;
}

/** Conservative deterministic estimate: 2 minutes saved per straight-through approved document. */
export const ESTIMATED_MINUTES_SAVED_PER_STRAIGHT_THROUGH = 2;

function toEpochMillis(value: Date | string | null): number | null {
  if (value === null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function computeMedianInteger(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Math.round((left + right) / 2);
}

function isZeroAiTier(tier: AiEfficiencyClassifierTier): boolean {
  return tier === 'tier1_deterministic' || tier === 'tier1_5_memory';
}

export function computeAiEfficiencySummary(
  items: readonly IntakeEfficiencyItemSnapshot[],
  learnedRulesCount: number,
  windowDays: AiEfficiencyWindowDays,
  truncated = false,
): AiEfficiencySummary {
  const totalItems = items.length;
  let approvedCount = 0;
  let straightThroughCount = 0;
  let classifiedOrApprovedCount = 0;
  let zeroAiCount = 0;
  let tier2AiCount = 0;
  const triageSeconds: number[] = [];

  for (const item of items) {
    if (item.classifierTier === 'tier2_ai') {
      tier2AiCount += 1;
    }

    if (item.status === 'classified' || item.status === 'approved') {
      classifiedOrApprovedCount += 1;
      if (isZeroAiTier(item.classifierTier)) {
        zeroAiCount += 1;
      }
    }

    if (item.status === 'approved') {
      approvedCount += 1;
      if (item.reclassifiedAt === null && item.classifierTier !== 'manual') {
        straightThroughCount += 1;
      }
      const createdMs = toEpochMillis(item.createdAt);
      const approvedMs = toEpochMillis(item.approvedAt);
      if (createdMs !== null && approvedMs !== null) {
        triageSeconds.push(Math.max(0, Math.round((approvedMs - createdMs) / 1000)));
      }
    }
  }

  const straightThroughRatePct =
    approvedCount === 0 ? null : roundToOneDecimal((straightThroughCount / approvedCount) * 100);
  const zeroAiHitRatePct =
    classifiedOrApprovedCount === 0 ? null : roundToOneDecimal((zeroAiCount / classifiedOrApprovedCount) * 100);
  const medianTriageSeconds = computeMedianInteger(triageSeconds);
  const estimatedMinutesSaved = straightThroughCount * ESTIMATED_MINUTES_SAVED_PER_STRAIGHT_THROUGH;
  const safeLearnedRulesCount = Number.isFinite(learnedRulesCount)
    ? Math.max(0, Math.trunc(learnedRulesCount))
    : 0;

  return {
    windowDays,
    totalItems,
    approvedCount,
    straightThroughCount,
    straightThroughRatePct,
    zeroAiCount,
    zeroAiHitRatePct,
    tier2AiCount,
    medianTriageSeconds,
    estimatedMinutesSaved,
    learnedRulesCount: safeLearnedRulesCount,
    truncated,
  };
}
