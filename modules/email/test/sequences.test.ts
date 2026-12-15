// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Email drip sequence content hashing and contract validation (#8770).
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EMAIL_SEQUENCE_MAX_DELAY_HOURS,
  EMAIL_SEQUENCE_MAX_STEPS,
  zEmailSequenceCreateCall,
  zEmailSequenceDecideCall,
  zEmailSequenceStepInput,
} from '@ludy/kernel-contract';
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
});
