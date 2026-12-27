// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Email drip sequence content hashing and contract validation (#8770).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_SEQUENCE_MAX_DELAY_HOURS,
  EMAIL_SEQUENCE_MAX_STEPS,
  EMAIL_SEQUENCE_TRIGGER_KINDS,
  normalizeEmailSequenceTriggerConfig,
  vietnamDayBounds,
  vietnamToday,
  zEmailSequenceCreateCall,
  zEmailSequenceDecideCall,
  zEmailSequenceStepInput,
} from '@ludy/kernel-contract';
import {
  DEFER_CAP_JITTER_MIN_MS,
  DEFER_CAP_JITTER_SPAN_MS,
  DEFER_GUARD_PAUSED_MS,
  capDeferBaseWakeAt,
  computeCapDeferWakeAt,
} from '../src/cap-defer.ts';
import { computeSequenceContentHash, computeSequenceStepContentHash } from '../src/sequences.ts';

describe('Email drip sequence hashing and contracts (#8770)', () => {
  it('computes deterministic step and sequence content hashes that change on any material edit', () => {
    const topicId = randomUUID();
    const step1 = {
      stepOrder: 1,
      delayHours: 0,
      locale: 'vi' as const,
      subject: 'Chào mừng bạn',
      preheader: 'Bước 1',
      blocks: [{ type: 'text' as const, text: 'Xin chào {{recipient_name}}' }],
    };
    const step2 = {
      stepOrder: 2,
      delayHours: 72,
      locale: 'vi' as const,
      subject: 'Hướng dẫn nhanh',
      preheader: null,
      blocks: [{ type: 'text' as const, text: 'Mẹo sử dụng từ {{org_name}}' }],
    };

    const h1 = computeSequenceStepContentHash(step1);
    const h2 = computeSequenceStepContentHash(step2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h2).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toBe(h2);

    const seqHashA = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        { ...step2, contentHash: h2 },
        { ...step1, contentHash: h1 },
      ],
    });
    const seqHashB = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        { ...step1, contentHash: h1 },
        { ...step2, contentHash: h2 },
      ],
    });
    expect(seqHashA).toBe(seqHashB);

    const seqHashEditedStep = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [
        { ...step1, subject: 'Chào mừng đã sửa', contentHash: computeSequenceStepContentHash({ ...step1, subject: 'Chào mừng đã sửa' }) },
        { ...step2, contentHash: h2 },
      ],
    });
    expect(seqHashEditedStep).not.toBe(seqHashA);

    const seqHashStopToggle = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      stopOnReply: false,
      stopOnUnsubscribe: true,
      steps: [
        { ...step1, contentHash: h1 },
        { ...step2, contentHash: h2 },
      ],
    });
    expect(seqHashStopToggle).not.toBe(seqHashA);
  });

  it('validates step bounds, delay bounds, control chars, and R2 content hash contracts', () => {
    const validStep = {
      stepOrder: 1,
      delayHours: 0,
      locale: 'vi',
      subject: 'Chào mừng',
      blocks: [{ type: 'text', text: 'Nội dung' }],
    };
    expect(zEmailSequenceStepInput.safeParse(validStep).success).toBe(true);
    expect(zEmailSequenceStepInput.safeParse({ ...validStep, stepOrder: 0 }).success).toBe(false);
    expect(zEmailSequenceStepInput.safeParse({ ...validStep, stepOrder: EMAIL_SEQUENCE_MAX_STEPS + 1 }).success).toBe(false);
    expect(zEmailSequenceStepInput.safeParse({ ...validStep, delayHours: -1 }).success).toBe(false);
    expect(zEmailSequenceStepInput.safeParse({ ...validStep, delayHours: EMAIL_SEQUENCE_MAX_DELAY_HOURS + 1 }).success).toBe(false);
    expect(zEmailSequenceStepInput.safeParse({ ...validStep, subject: 'Bad\nHeader' }).success).toBe(false);

    expect(
      zEmailSequenceCreateCall.safeParse({
        name: 'Chuỗi chào mừng',
        topicId: randomUUID(),
        steps: [validStep],
        idempotencyKey: randomUUID(),
      }).success,
    ).toBe(true);
    expect(
      zEmailSequenceCreateCall.safeParse({
        name: 'Chuỗi rỗng',
        topicId: randomUUID(),
        steps: [],
        idempotencyKey: randomUUID(),
      }).success,
    ).toBe(false);

    expect(
      zEmailSequenceDecideCall.safeParse({
        id: randomUUID(),
        decision: 'approve',
        expectedContentHash: 'a'.repeat(64),
        idempotencyKey: randomUUID(),
      }).success,
    ).toBe(true);
    expect(
      zEmailSequenceDecideCall.safeParse({
        id: randomUUID(),
        decision: 'approve',
        expectedContentHash: 'not-a-sha256',
        idempotencyKey: randomUUID(),
      }).success,
    ).toBe(false);
  });

  it('validates all 5 CRM trigger kinds, triggerConfig bounds, and backward-compatible content hashing (#11817)', () => {
    expect(EMAIL_SEQUENCE_TRIGGER_KINDS).toEqual([
      'topic_subscribed',
      'tag_added',
      'deal_won',
      'deal_lost',
      'manual_api',
    ]);

    const stageId = randomUUID();
    expect(normalizeEmailSequenceTriggerConfig('topic_subscribed', null)).toEqual({ ok: true, value: null });
    expect(normalizeEmailSequenceTriggerConfig('topic_subscribed', undefined)).toEqual({ ok: true, value: null });
    expect(normalizeEmailSequenceTriggerConfig('topic_subscribed', { tag: 'VIP' }).ok).toBe(false);
    expect(normalizeEmailSequenceTriggerConfig('manual_api', null)).toEqual({ ok: true, value: null });
    expect(normalizeEmailSequenceTriggerConfig('manual_api', { stageId }).ok).toBe(false);

    expect(normalizeEmailSequenceTriggerConfig('tag_added', { tag: '  VIP   Client  ' })).toEqual({
      ok: true,
      value: { tag: 'VIP Client' },
    });
    expect(normalizeEmailSequenceTriggerConfig('tag_added', null).ok).toBe(false);
    expect(normalizeEmailSequenceTriggerConfig('tag_added', { tag: '   ' }).ok).toBe(false);
    expect(normalizeEmailSequenceTriggerConfig('tag_added', { tag: 'a'.repeat(51) }).ok).toBe(false);
    expect(normalizeEmailSequenceTriggerConfig('tag_added', { tag: 'VIP', stageId }).ok).toBe(false);

    expect(normalizeEmailSequenceTriggerConfig('deal_won', null)).toEqual({ ok: true, value: null });
    expect(normalizeEmailSequenceTriggerConfig('deal_won', { stageId })).toEqual({ ok: true, value: { stageId } });
    expect(normalizeEmailSequenceTriggerConfig('deal_lost', { stageId })).toEqual({ ok: true, value: { stageId } });
    expect(normalizeEmailSequenceTriggerConfig('deal_won', { tag: 'VIP' }).ok).toBe(false);

    // Content hash keeps 100% backward compatibility when triggerConfig is null/undefined,
    // and changes when triggerKind or triggerConfig changes.
    const topicId = randomUUID();
    const step = {
      stepOrder: 1,
      delayHours: 0,
      locale: 'vi' as const,
      subject: 'Chào mừng',
      preheader: null,
      blocks: [{ type: 'text' as const, text: 'Nội dung' }],
    };
    const stepHash = computeSequenceStepContentHash(step);
    const legacyHash = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [{ ...step, contentHash: stepHash }],
    });
    const nullConfigHash = computeSequenceContentHash({
      topicId,
      triggerKind: 'topic_subscribed',
      triggerConfig: null,
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [{ ...step, contentHash: stepHash }],
    });
    expect(nullConfigHash).toBe(legacyHash);

    const tagVipHash = computeSequenceContentHash({
      topicId,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'VIP' },
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [{ ...step, contentHash: stepHash }],
    });
    const tagTrialHash = computeSequenceContentHash({
      topicId,
      triggerKind: 'tag_added',
      triggerConfig: { tag: 'Trial' },
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [{ ...step, contentHash: stepHash }],
    });
    expect(tagVipHash).not.toBe(legacyHash);
    expect(tagVipHash).not.toBe(tagTrialHash);
  });

  it('computes guard-pause and next-Vietnam-day cap deferrals with deterministic 1..10 min jitter (#13305)', () => {
    const now = new Date('2026-12-27T05:30:00.000Z'); // 12:30 Asia/Ho_Chi_Minh
    const enrollmentId = '01950000-0000-7000-8000-000000000001';
    const expectedVnNextDay = vietnamDayBounds(vietnamToday(now)).end;

    expect(capDeferBaseWakeAt(now, 'guard_paused').getTime()).toBe(now.getTime() + DEFER_GUARD_PAUSED_MS);
    expect(capDeferBaseWakeAt(now, 'daily_cap').getTime()).toBe(expectedVnNextDay.getTime());
    expect(capDeferBaseWakeAt(now, 'monthly_cap').getTime()).toBe(expectedVnNextDay.getTime());

    const guardWakeA = computeCapDeferWakeAt(now, 'guard_paused', enrollmentId);
    const guardWakeB = computeCapDeferWakeAt(now, 'guard_paused', enrollmentId);
    expect(guardWakeA.getTime()).toBe(guardWakeB.getTime());
    expect(guardWakeA.getTime()).toBeGreaterThanOrEqual(now.getTime() + DEFER_GUARD_PAUSED_MS + DEFER_CAP_JITTER_MIN_MS);
    expect(guardWakeA.getTime()).toBeLessThanOrEqual(
      now.getTime() + DEFER_GUARD_PAUSED_MS + DEFER_CAP_JITTER_MIN_MS + DEFER_CAP_JITTER_SPAN_MS,
    );

    const dailyWake = computeCapDeferWakeAt(now, 'daily_cap', enrollmentId);
    const monthlyWake = computeCapDeferWakeAt(now, 'monthly_cap', enrollmentId);
    expect(dailyWake.getTime()).toBe(monthlyWake.getTime());
    expect(dailyWake.getTime()).toBeGreaterThanOrEqual(expectedVnNextDay.getTime() + DEFER_CAP_JITTER_MIN_MS);
    expect(dailyWake.getTime()).toBeLessThanOrEqual(
      expectedVnNextDay.getTime() + DEFER_CAP_JITTER_MIN_MS + DEFER_CAP_JITTER_SPAN_MS,
    );
  });
});
