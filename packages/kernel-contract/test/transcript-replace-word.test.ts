// SPDX-License-Identifier: AGPL-3.0-only
// The contract of "Sửa ở mọi dòng" (#6190, slice 1): a plain word, at most 500 chosen lines per call, a version token per line, and an optional idempotency key that the runtime keeps.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_REPLACE_MAX, TRANSCRIPT_WORD_MAX, zTranscriptReplaceWord, zTranscriptReplaceWordCall, zTranscriptWordMatches, zTranscriptWordMatchesInput } from '../src/meetings.ts';

const segment = () => ({ segmentId: randomUUID(), version: '2026-12-03T02:00:00.123456Z' });
const BODY = () => ({ meetingId: randomUUID(), from: 'Crôp', to: 'Crove', segments: [segment()] });

describe('transcript replace word contract (#6190)', () => {
  it('takes one plain word to another and one to 500 chosen lines', () => {
    expect(zTranscriptReplaceWord.safeParse(BODY()).success).toBe(true);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: [] }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: Array.from({ length: TRANSCRIPT_REPLACE_MAX }, segment) }).success).toBe(true);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: Array.from({ length: TRANSCRIPT_REPLACE_MAX + 1 }, segment) }).success).toBe(false);
  });

  it('refuses an empty or too long word and any field it does not know', () => {
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), from: '  ' }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), to: 'x'.repeat(TRANSCRIPT_WORD_MAX + 1) }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), regex: true }).success).toBe(false);
    expect(zTranscriptWordMatchesInput.safeParse({ meetingId: randomUUID(), from: '' }).success).toBe(false);
  });

  it('keeps the idempotency key out of the command input', () => {
    expect(zTranscriptReplaceWordCall.safeParse({ ...BODY(), idempotencyKey: randomUUID() }).success).toBe(true);
    expect(zTranscriptReplaceWordCall.safeParse({ ...BODY(), idempotencyKey: 'abc' }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), idempotencyKey: randomUUID() }).success).toBe(false);
  });

  it('lists at most 500 matches', () => {
    const match = () => ({ ...segment(), occurrences: 1 });
    expect(zTranscriptWordMatches.safeParse({ matches: [match()], capped: false }).success).toBe(true);
    expect(zTranscriptWordMatches.safeParse({ matches: Array.from({ length: TRANSCRIPT_REPLACE_MAX + 1 }, match), capped: true }).success).toBe(false);
  });
});
