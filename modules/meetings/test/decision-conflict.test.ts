// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for cleanDecisionLine in meetings.decision_conflict.facts (#10041):
// control/format stripping, whitespace collapsing, and UTF-16 truncation without splitting surrogate pairs.
import { describe, expect, it } from 'vitest';
import { DECISION_CONFLICT_LINE_MAX, zDecisionConflictFacts } from '@ludy/kernel-contract';
import { cleanDecisionLine } from '../src/decision-conflict.ts';

describe('cleanDecisionLine', () => {
  it('returns null for non-strings, empty strings, whitespace-only, and invisible control/format strings', () => {
    expect(cleanDecisionLine(null)).toBeNull();
    expect(cleanDecisionLine(undefined)).toBeNull();
    expect(cleanDecisionLine(42)).toBeNull();
    expect(cleanDecisionLine({ text: 'ok' })).toBeNull();
    expect(cleanDecisionLine('')).toBeNull();
    expect(cleanDecisionLine('   \t\r\n  ')).toBeNull();
    expect(cleanDecisionLine('\u200B\u202E\u2066\uFEFF\u0007\u2028\u2029')).toBeNull();
    expect(cleanDecisionLine('\uDFFF\uD800')).toBeNull();
  });

  it('strips control, bidi/format, lone surrogate, and line/paragraph separator characters and collapses whitespace', () => {
    expect(cleanDecisionLine('  Giá\u202Esỉ\n\ttừ\u200B100\u2028cái.\u0007\u2029 ')).toBe('Giá sỉ từ 100 cái.');
    const cleaned = cleanDecisionLine('Chốt\u2066hạn\u2069giao\u001Bngày 20\uD800');
    expect(cleaned).toBe('Chốt hạn giao ngày 20');
    expect(cleaned?.isWellFormed()).toBe(true);
    expect(cleaned).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
  });

  it('truncates by UTF-16 code units without splitting surrogate pairs and passes zDecisionConflictFacts', () => {
    const exactBmp = 'a'.repeat(DECISION_CONFLICT_LINE_MAX);
    expect(cleanDecisionLine(exactBmp)).toBe(exactBmp);
    expect(cleanDecisionLine(`${exactBmp}z`)).toBe(exactBmp);

    // 499 BMP chars + 1 emoji = 500 code points, 501 UTF-16 code units: must drop the emoji cleanly instead of crashing Zod.
    const boundaryOverflow = `${'a'.repeat(DECISION_CONFLICT_LINE_MAX - 1)}😀`;
    const cleanedOverflow = cleanDecisionLine(boundaryOverflow);
    expect(cleanedOverflow).toBe('a'.repeat(DECISION_CONFLICT_LINE_MAX - 1));
    expect(cleanedOverflow?.length).toBe(DECISION_CONFLICT_LINE_MAX - 1);
    expect(cleanedOverflow?.isWellFormed()).toBe(true);

    // 498 BMP chars + 1 emoji + trailing char = 501 UTF-16 units: fits 500 UTF-16 units with the emoji intact.
    const boundaryFit = `${'b'.repeat(DECISION_CONFLICT_LINE_MAX - 2)}😀x`;
    const cleanedFit = cleanDecisionLine(boundaryFit);
    expect(cleanedFit).toBe(`${'b'.repeat(DECISION_CONFLICT_LINE_MAX - 2)}😀`);
    expect(cleanedFit?.length).toBe(DECISION_CONFLICT_LINE_MAX);
    expect(cleanedFit?.isWellFormed()).toBe(true);

    // Space right before an overflowing emoji must be trimmed after truncation.
    const trailingSpaceBeforeEmoji = `${'c'.repeat(DECISION_CONFLICT_LINE_MAX - 2)} 😀`;
    const cleanedTrimmed = cleanDecisionLine(trailingSpaceBeforeEmoji);
    expect(cleanedTrimmed).toBe('c'.repeat(DECISION_CONFLICT_LINE_MAX - 2));

    // All-emoji string exceeding 500 UTF-16 units must truncate to 250 intact emojis (500 UTF-16 units).
    const manyEmojis = '🚀'.repeat(300);
    const cleanedEmojis = cleanDecisionLine(manyEmojis);
    expect(cleanedEmojis).toBe('🚀'.repeat(DECISION_CONFLICT_LINE_MAX / 2));
    expect(cleanedEmojis?.length).toBe(DECISION_CONFLICT_LINE_MAX);
    expect(cleanedEmojis?.isWellFormed()).toBe(true);

    // Every cleaned result must satisfy zDecisionConflictFacts without throwing ZodError.
    const meetingId = '00000000-0000-4000-8000-000000000001';
    for (const line of [cleanedOverflow, cleanedFit, cleanedTrimmed, cleanedEmojis]) {
      expect(line).not.toBeNull();
      const parsed = zDecisionConflictFacts.parse({
        draft: [line],
        earlier: [{ meetingId, heldOn: '2026-11-20', text: line }],
      });
      expect(parsed.draft).toEqual([line]);
      expect(parsed.earlier[0]?.text).toBe(line);
    }
  });
});
