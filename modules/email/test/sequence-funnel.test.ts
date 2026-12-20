// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for sequence step-level funnel calculation and Uy optimization rules (#10762).
import { describe, expect, it } from 'vitest';
import {
  computeSequenceFunnel,
  roundPct1,
  type ComputeSequenceFunnelInput,
} from '../src/domain/sequence-funnel.ts';

const BASE_SEQUENCE: ComputeSequenceFunnelInput['sequence'] = {
  id: '00000000-0000-7000-8000-000000000010',
  name: 'Chào mừng khách mới',
  status: 'active',
  topicName: 'Bản tin tuần',
  stepCount: 3,
  stopOnReply: true,
  stopOnUnsubscribe: true,
};

const BASE_STEPS: ComputeSequenceFunnelInput['steps'] = [
  { stepId: '00000000-0000-7000-8000-000000000101', stepOrder: 1, delayHours: 0, subject: 'Chào mừng bạn mới' },
  { stepId: '00000000-0000-7000-8000-000000000102', stepOrder: 2, delayHours: 72, subject: 'Hướng dẫn nhanh' },
  { stepId: '00000000-0000-7000-8000-000000000103', stepOrder: 3, delayHours: 168, subject: 'Ưu đãi dành cho bạn' },
];

describe('computeSequenceFunnel (#10762)', () => {
  it('computes 1-decimal rates, inter-step conversion/drop-off, separates positive replies from negative exits, and tracks preStep1Stopped', () => {
    const result = computeSequenceFunnel({
      sequence: BASE_SEQUENCE,
      filters: { dateRange: '30d', statusFilter: 'all', language: 'vi' },
      truncated: false,
      steps: BASE_STEPS,
      enrollments: [
        // 4 completed all 3 steps
        { status: 'completed', currentStep: 3 },
        { status: 'completed', currentStep: 3 },
        { status: 'completed', currentStep: 3 },
        { status: 'completed', currentStep: 3 },
        // 2 replied at step 1 (positive stop, NOT negative exit)
        { status: 'stopped_replied', currentStep: 1 },
        { status: 'stopped_replied', currentStep: 1 },
        // 1 unsubscribed at step 2 (negative exit)
        { status: 'stopped_unsubscribed', currentStep: 2 },
        // 1 suppressed at step 2 (negative exit)
        { status: 'stopped_suppressed', currentStep: 2 },
        // 1 manual stop before step 1 (preStep1Stopped + negative exit)
        { status: 'stopped_manual', currentStep: 0 },
        // 1 active waiting for step 2
        { status: 'active', currentStep: 1 },
      ],
      deliveryByStep: [
        { stepOrder: 1, sent: 9, delivered: 8, bounced: 1, hardBounced: 1, softBounced: 0, complained: 0, queued: 0, failed: 0 },
        { stepOrder: 2, sent: 6, delivered: 6, bounced: 0, hardBounced: 0, softBounced: 0, complained: 0, queued: 0, failed: 0 },
        { stepOrder: 3, sent: 4, delivered: 4, bounced: 0, hardBounced: 0, softBounced: 0, complained: 0, queued: 0, failed: 0 },
      ],
    });

    expect(result.trackingCapabilities).toEqual({
      openTrackingSupported: false,
      clickTrackingSupported: false,
    });
    expect(result.kpis).toEqual({
      enrolled: 10,
      active: 1,
      completed: 4,
      completionRatePct: 40,
      totalSent: 19,
      delivered: 18,
      deliveryRatePct: 94.7,
      bounced: 1,
      hardBounced: 1,
      softBounced: 0,
      bounceRatePct: 5.3,
      complained: 0,
      replied: 2,
      replyRatePct: 20,
      unsubscribed: 1,
      suppressed: 1,
      manualStopped: 1,
      negativeExits: 3,
      negativeExitRatePct: 30,
      paused: 0,
      preStep1Stopped: 1,
    });

    const [s1, s2, s3] = result.steps;
    expect(s1).toMatchObject({
      stepOrder: 1,
      reached: 9,
      waiting: 0,
      progressedToNext: 6,
      replied: 2,
      negativeExits: 0,
      deliveryRatePct: 88.9,
      bounceRatePct: 11.1,
      replyRatePct: 22.2,
      reachSharePct: 90,
      conversionFromPrevPct: null,
      dropoffFromPrevPct: null,
    });
    expect(s2).toMatchObject({
      stepOrder: 2,
      reached: 6,
      waiting: 1,
      progressedToNext: 4,
      unsubscribed: 1,
      suppressed: 1,
      negativeExits: 2,
      unsubscribeRatePct: 16.7,
      negativeExitRatePct: 33.3,
      conversionFromPrevPct: 66.7,
      dropoffFromPrevPct: 33.3,
    });
    expect(s3).toMatchObject({
      stepOrder: 3,
      reached: 4,
      waiting: 0,
      progressedToNext: 0,
      conversionFromPrevPct: 66.7,
      dropoffFromPrevPct: 33.3,
    });

    // Deterministic Uy rules should trigger high_bounce_step (step 1), high_unsubscribe_step (step 2),
    // steep_dropoff_step (step 2 & 3), and strong_reply_step (step 1), with zero em dashes.
    const codes = result.uyFindings.map((f) => f.code);
    expect(codes).toContain('high_bounce_step');
    expect(codes).toContain('high_unsubscribe_step');
    expect(codes).toContain('steep_dropoff_step');
    expect(codes).toContain('strong_reply_step');
    for (const finding of result.uyFindings) {
      expect(finding.title).not.toMatch(/[\u2014\u2013]/);
      expect(finding.detail).not.toMatch(/[\u2014\u2013]/);
      expect(finding.recommendation).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('returns low_sample finding when enrolled < 5 (VI and EN) and handles empty sequences safely', () => {
    const emptyVi = computeSequenceFunnel({
      sequence: { ...BASE_SEQUENCE, stepCount: 0 },
      filters: { dateRange: '30d', statusFilter: 'all', language: 'vi' },
      truncated: false,
      steps: [],
      enrollments: [],
      deliveryByStep: [],
    });
    expect(emptyVi.kpis.enrolled).toBe(0);
    expect(emptyVi.kpis.deliveryRatePct).toBeNull();
    expect(emptyVi.uyFindings).toHaveLength(1);
    expect(emptyVi.uyFindings[0]!.code).toBe('low_sample');
    expect(emptyVi.uyFindings[0]!.severity).toBe('info');

    const smallEn = computeSequenceFunnel({
      sequence: BASE_SEQUENCE,
      filters: { dateRange: '7d', statusFilter: 'all', language: 'en' },
      truncated: false,
      steps: BASE_STEPS,
      enrollments: [
        { status: 'completed', currentStep: 3 },
        { status: 'active', currentStep: 1 },
      ],
      deliveryByStep: [],
    });
    expect(smallEn.uyFindings).toHaveLength(1);
    expect(smallEn.uyFindings[0]!.code).toBe('low_sample');
    expect(smallEn.uyFindings[0]!.title).toContain('Early sample');
  });

  it('returns healthy_funnel when enrolled >= 5 and no warning or standout reply thresholds fire (VI and EN)', () => {
    const enrollments = Array.from({ length: 10 }, () => ({ status: 'completed' as const, currentStep: 3 }));
    const deliveryByStep = [
      { stepOrder: 1, sent: 10, delivered: 10, bounced: 0, hardBounced: 0, softBounced: 0, complained: 0, queued: 0, failed: 0 },
      { stepOrder: 2, sent: 10, delivered: 10, bounced: 0, hardBounced: 0, softBounced: 0, complained: 0, queued: 0, failed: 0 },
      { stepOrder: 3, sent: 10, delivered: 10, bounced: 0, hardBounced: 0, softBounced: 0, complained: 0, queued: 0, failed: 0 },
    ];

    const viRes = computeSequenceFunnel({
      sequence: BASE_SEQUENCE,
      filters: { dateRange: '30d', statusFilter: 'all', language: 'vi' },
      truncated: false,
      steps: BASE_STEPS,
      enrollments,
      deliveryByStep,
    });
    expect(viRes.uyFindings).toHaveLength(1);
    expect(viRes.uyFindings[0]!.code).toBe('healthy_funnel');
    expect(viRes.uyFindings[0]!.severity).toBe('positive');

    const enRes = computeSequenceFunnel({
      sequence: BASE_SEQUENCE,
      filters: { dateRange: '30d', statusFilter: 'all', language: 'en' },
      truncated: false,
      steps: BASE_STEPS,
      enrollments,
      deliveryByStep,
    });
    expect(enRes.uyFindings).toHaveLength(1);
    expect(enRes.uyFindings[0]!.code).toBe('healthy_funnel');
    expect(enRes.uyFindings[0]!.title).toContain('healthy');
  });

  it('roundPct1 clamps bounds and returns null for zero denominator', () => {
    expect(roundPct1(0, 0)).toBeNull();
    expect(roundPct1(1, 3)).toBe(33.3);
    expect(roundPct1(12, 10)).toBe(100);
    expect(roundPct1(-1, 10)).toBe(0);
  });
});
