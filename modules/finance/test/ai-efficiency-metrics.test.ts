// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Ly AI Quality & Efficiency Metrics calculator (Wave 68c, Issue #8067).
import { describe, expect, it } from 'vitest';
import {
  ESTIMATED_MINUTES_SAVED_PER_STRAIGHT_THROUGH,
  computeAiEfficiencySummary,
  type IntakeEfficiencyItemSnapshot,
} from '../src/domain/ai-efficiency-metrics.ts';

function isoAt(baseMs: number, offsetSeconds: number): string {
  return new Date(baseMs + offsetSeconds * 1000).toISOString();
}

describe('computeAiEfficiencySummary', () => {
  const baseMs = Date.parse('2026-12-01T08:00:00.000Z');

  it('returns null rates and zero counts for an empty window while preserving learned rules', () => {
    const result = computeAiEfficiencySummary([], 7, 30);
    expect(result).toEqual({
      windowDays: 30,
      totalItems: 0,
      approvedCount: 0,
      straightThroughCount: 0,
      straightThroughRatePct: null,
      zeroAiCount: 0,
      zeroAiHitRatePct: null,
      tier2AiCount: 0,
      medianTriageSeconds: null,
      estimatedMinutesSaved: 0,
      learnedRulesCount: 7,
      truncated: false,
    });
  });

  it('computes straight-through rate, zero-AI hit rate, odd median, and minutes saved across mixed tiers', () => {
    const items: IntakeEfficiencyItemSnapshot[] = [
      // Straight-through Tier 1 (30s)
      {
        status: 'approved',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 30),
      },
      // Straight-through Tier 1.5 memory (90s)
      {
        status: 'approved',
        classifierTier: 'tier1_5_memory',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 90),
      },
      // Straight-through Tier 2 AI (150s)
      {
        status: 'approved',
        classifierTier: 'tier2_ai',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 150),
      },
      // Classified but not yet approved (Tier 1)
      {
        status: 'classified',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: null,
      },
      // Pending item (excluded from classified/approved denominator)
      {
        status: 'pending',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: null,
      },
    ];

    const result = computeAiEfficiencySummary(items, 12, 60);
    expect(result.windowDays).toBe(60);
    expect(result.totalItems).toBe(5);
    expect(result.approvedCount).toBe(3);
    expect(result.straightThroughCount).toBe(3);
    expect(result.straightThroughRatePct).toBe(100);
    // 3 zero-AI out of 4 classified/approved (tier1, tier1_5, tier2_ai, tier1) = 75.0%
    expect(result.zeroAiCount).toBe(3);
    expect(result.zeroAiHitRatePct).toBe(75);
    expect(result.tier2AiCount).toBe(1);
    // Odd count of triage durations [30, 90, 150] -> median 90
    expect(result.medianTriageSeconds).toBe(90);
    expect(result.estimatedMinutesSaved).toBe(3 * ESTIMATED_MINUTES_SAVED_PER_STRAIGHT_THROUGH);
    expect(result.learnedRulesCount).toBe(12);
    expect(result.truncated).toBe(false);
  });

  it('excludes reclassified and manual items from straight-through and computes even median', () => {
    const items: IntakeEfficiencyItemSnapshot[] = [
      // Straight-through Tier 1 (20s)
      {
        status: 'approved',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 20),
      },
      // Reclassified before approval -> NOT straight-through (40s)
      {
        status: 'approved',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: isoAt(baseMs, 15),
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 40),
      },
      // Manual tier -> NOT straight-through (100s)
      {
        status: 'approved',
        classifierTier: 'manual',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 0),
        approvedAt: isoAt(baseMs, 100),
      },
      // Negative clock skew clamped to 0s, straight-through Tier 2 AI
      {
        status: 'approved',
        classifierTier: 'tier2_ai',
        reclassifiedAt: null,
        createdAt: isoAt(baseMs, 50),
        approvedAt: isoAt(baseMs, 10),
      },
    ];

    const result = computeAiEfficiencySummary(items, 3, 90, true);
    expect(result.approvedCount).toBe(4);
    expect(result.straightThroughCount).toBe(2);
    expect(result.straightThroughRatePct).toBe(50);
    // 2 zero-AI (both tier1_deterministic) out of 4 classified/approved = 50%
    expect(result.zeroAiCount).toBe(2);
    expect(result.zeroAiHitRatePct).toBe(50);
    expect(result.tier2AiCount).toBe(1);
    // Sorted durations: [0, 20, 40, 100] -> average of 20 and 40 = 30
    expect(result.medianTriageSeconds).toBe(30);
    expect(result.estimatedMinutesSaved).toBe(4);
    expect(result.truncated).toBe(true);
  });

  it('rounds percentages to 1 decimal place and ignores non-classified statuses in zero-AI denominator', () => {
    const items: IntakeEfficiencyItemSnapshot[] = [
      {
        status: 'approved',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: new Date(baseMs),
        approvedAt: new Date(baseMs + 10_000),
      },
      {
        status: 'approved',
        classifierTier: 'tier2_ai',
        reclassifiedAt: null,
        createdAt: new Date(baseMs),
        approvedAt: new Date(baseMs + 20_000),
      },
      {
        status: 'approved',
        classifierTier: 'manual',
        reclassifiedAt: new Date(baseMs + 5_000),
        createdAt: new Date(baseMs),
        approvedAt: new Date(baseMs + 30_000),
      },
      {
        status: 'rejected',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: new Date(baseMs),
        approvedAt: null,
      },
      {
        status: 'failed',
        classifierTier: 'tier1_deterministic',
        reclassifiedAt: null,
        createdAt: new Date(baseMs),
        approvedAt: null,
      },
    ];

    const result = computeAiEfficiencySummary(items, -5, 30);
    expect(result.totalItems).toBe(5);
    expect(result.approvedCount).toBe(3);
    // 2/3 = 66.666... -> 66.7
    expect(result.straightThroughRatePct).toBe(66.7);
    // 1/3 = 33.333... -> 33.3 (rejected/failed excluded)
    expect(result.zeroAiHitRatePct).toBe(33.3);
    expect(result.learnedRulesCount).toBe(0);
  });
});
