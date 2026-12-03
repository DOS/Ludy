// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic scorecard criterion parsing and aggregate metrics shared between recruiting.ts and
// recruiting-offers.ts without circular module initialization dependencies.
import {
  zHrScorecardCriterion,
  type HrScorecardConsensusSignal,
  type HrScorecardCriterion,
  type HrScorecardCriterionAggregate,
  type HrScorecardRecommendation,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';

export function parseCriteriaArray(raw: unknown): HrScorecardCriterion[] {
  if (!Array.isArray(raw)) return [];
  const out: HrScorecardCriterion[] = [];
  for (const item of raw) {
    const parsed = zHrScorecardCriterion.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function computeCriteriaAverage(criteria: readonly HrScorecardCriterion[]): string | null {
  if (criteria.length === 0) return null;
  let sum = new Decimal(0);
  for (const c of criteria) {
    sum = sum.plus(c.score);
  }
  return sum.dividedBy(criteria.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function aggregateScorecardsDeterministically(
  scorecards: ReadonlyArray<{
    criteria: readonly HrScorecardCriterion[];
    recommendation: HrScorecardRecommendation;
  }>,
): {
  scorecardCount: number;
  overallAverageScore: string | null;
  consensusSignal: HrScorecardConsensusSignal;
  recommendationCounts: {
    strong_yes: number;
    yes: number;
    neutral: number;
    no: number;
  };
  criterionAverages: HrScorecardCriterionAggregate[];
} {
  const recommendationCounts = {
    strong_yes: 0,
    yes: 0,
    neutral: 0,
    no: 0,
  };
  if (scorecards.length === 0) {
    return {
      scorecardCount: 0,
      overallAverageScore: null,
      consensusSignal: 'no_scorecards',
      recommendationCounts,
      criterionAverages: [],
    };
  }

  const byCriterion = new Map<
    string,
    { key: string; label: string; sum: DecimalValue; min: number; max: number; count: number }
  >();
  let totalScoreSum = new Decimal(0);
  let totalScoreCount = 0;

  for (const sc of scorecards) {
    recommendationCounts[sc.recommendation] += 1;
    for (const c of sc.criteria) {
      const k = c.key.trim().toLowerCase();
      const cur = byCriterion.get(k);
      if (!cur) {
        byCriterion.set(k, {
          key: c.key.trim(),
          label: c.label.trim(),
          sum: new Decimal(c.score),
          min: c.score,
          max: c.score,
          count: 1,
        });
      } else {
        cur.sum = cur.sum.plus(c.score);
        cur.min = Math.min(cur.min, c.score);
        cur.max = Math.max(cur.max, c.score);
        cur.count += 1;
      }
      totalScoreSum = totalScoreSum.plus(c.score);
      totalScoreCount += 1;
    }
  }

  const criterionAverages: HrScorecardCriterionAggregate[] = [...byCriterion.values()].map((item) => ({
    key: item.key,
    label: item.label,
    averageScore: item.sum.dividedBy(item.count).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    minScore: item.min,
    maxScore: item.max,
    count: item.count,
  }));

  const overallAverageScore =
    totalScoreCount > 0
      ? totalScoreSum.dividedBy(totalScoreCount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      : null;

  const positive = recommendationCounts.strong_yes + recommendationCounts.yes;
  const cautious = recommendationCounts.neutral + recommendationCounts.no;
  let consensusSignal: HrScorecardConsensusSignal;
  if (positive > 0 && cautious === 0) {
    consensusSignal = 'aligned_positive';
  } else if (cautious > 0 && positive === 0) {
    consensusSignal = 'aligned_cautious';
  } else {
    consensusSignal = 'mixed';
  }

  return {
    scorecardCount: scorecards.length,
    overallAverageScore,
    consensusSignal,
    recommendationCounts,
    criterionAverages,
  };
}
