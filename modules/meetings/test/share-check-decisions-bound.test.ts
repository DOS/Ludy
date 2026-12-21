// SPDX-License-Identifier: AGPL-3.0-only
// The decisions of a meeting result are bounded before the share check's guard reads them (#11293), as the action items are: below SHARE_CHECK_DECISIONS_LIMIT (the write cap, RESULT_DECISIONS_MAX, plus one) nothing
// changes; from the limit on the decisions past the bound are never lines, the ones that are not blank are counted in `skipped` (never above SHARE_CHECK_SKIPPED_MAX) and `more` is true. A result holds at most
// RESULT_DECISIONS_MAX decisions (the CHECK on the column), so this is defense in depth.
import { describe, expect, it } from 'vitest';
import { RESULT_DECISIONS_MAX, SHARE_CHECK_LINES_MAX, SHARE_CHECK_SKIPPED_MAX, shareCheckLines } from '@ludy/kernel-contract';
import { SHARE_CHECK_DECISIONS_LIMIT, buildShareCheckPayload } from '../src/share-check.ts';

const BLANK = '\u200b';
const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `Quyết định số ${i + 1} của cuộc họp.`);
// Blank decisions up to the last one that can be shown, so that what follows is a line if it is read and shown at all.
const afterBlanks = (rest: readonly string[]): string[] => Array.from({ length: SHARE_CHECK_DECISIONS_LIMIT - 2 }, () => BLANK).concat(rest);

describe('buildShareCheckPayload: the decisions bound', () => {
  it('is the write cap of the decisions plus one', () => {
    expect(SHARE_CHECK_DECISIONS_LIMIT).toBe(RESULT_DECISIONS_MAX + 1);
  });

  it("changes nothing below the bound: the payload is the unbounded guard's, flagged items counted as before", () => {
    for (const n of [0, 3, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
      const decisions = many(n);
      const rows = [
        { title: 'Gọi 0901234567', flagged: true },
        { title: 'Gửi báo giá', flagged: false },
      ];
      const built = shareCheckLines({ summary: 'Họp chốt kế hoạch.', decisions, items: ['Gửi báo giá'] });
      const payload = buildShareCheckPayload('Họp chốt kế hoạch.', decisions, rows);
      expect(payload.lines, String(n)).toEqual(built.lines);
      expect(payload.skipped, String(n)).toBe(built.skipped + 1);
      expect(payload.more, String(n)).toBe(built.more);
    }
  });

  it('makes no line of a decision past the bound, counts the ones that are not blank in skipped and says there was more', () => {
    // Every decision up to the bound is blank, so any line of a decision comes from past it: there is none.
    const past = buildShareCheckPayload('', afterBlanks(['Quyết định cuối trong giới hạn.', ...many(10)]), []);
    expect(past.lines.map((line) => line.text)).toEqual(['Quyết định cuối trong giới hạn.']);
    expect(past.skipped).toBe(10);
    expect(past.more).toBe(true);
  });

  it('counts only the decisions past the bound that are not blank, saturated at SHARE_CHECK_SKIPPED_MAX', () => {
    const blankPast = buildShareCheckPayload('', afterBlanks(['Quyết định cuối trong giới hạn.', BLANK, '   ', BLANK]), []);
    expect(blankPast.skipped).toBe(0);
    expect(blankPast.more).toBe(true);
    const huge = buildShareCheckPayload('', afterBlanks(['Quyết định cuối trong giới hạn.', ...many(5000)]), []);
    expect(huge.skipped).toBe(SHARE_CHECK_SKIPPED_MAX);
    expect(huge.lines).toHaveLength(1);
    expect(huge.lines.length).toBeLessThanOrEqual(SHARE_CHECK_LINES_MAX);
  });

  it('keeps a contact detail broken over the cut out of every line, with a flagged item counted as before', () => {
    const payload = buildShareCheckPayload('', afterBlanks(['Gọi anh Nam số 0901 234', '567 để chốt giá.', ...many(5)]), [{ title: 'Gọi 0901234567', flagged: true }]);
    for (const line of payload.lines) expect(line.text).not.toMatch(/0901|567/u);
    expect(payload.more).toBe(true);
  });

  it('holds back the first two action items the guard left when the decisions were cut (their real left neighbour is not read), and counts them', () => {
    const rows = ['Gửi báo giá', 'Chốt lịch họp', 'Soạn hợp đồng'].map((title) => ({ title, flagged: false }));
    const cut = buildShareCheckPayload('', afterBlanks(['Quyết định cuối trong giới hạn.', ...many(3)]), rows);
    expect(cut.lines.map((line) => line.text)).toEqual(['Quyết định cuối trong giới hạn.', 'Soạn hợp đồng']);
    expect(cut.skipped).toBe(3 + 2);
    const uncut = buildShareCheckPayload('', many(3), rows);
    expect(uncut.lines.map((line) => line.text)).toContain('Gửi báo giá');
  });
});
