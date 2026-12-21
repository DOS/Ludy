// SPDX-License-Identifier: AGPL-3.0-only
// The decisions of a meeting result are bounded before the share check's guard reads them (#11293), as the action items are: below SHARE_CHECK_DECISIONS_LIMIT nothing changes, from the limit on the decisions past the
// bound and the last one inside it are held back, counted in `skipped` (never above SHARE_CHECK_SKIPPED_MAX) and `more` is true. A result holds at most 50 decisions (the CHECK on the column), so this is defense in depth.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_SKIPPED_MAX, shareCheckLines } from '@ludy/kernel-contract';
import { SHARE_CHECK_DECISIONS_LIMIT, buildShareCheckPayload } from '../src/share-check.ts';

const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `Quyết định số ${i + 1} của cuộc họp.`);

describe('buildShareCheckPayload: the decisions bound', () => {
  it('is the same bound as the action items', () => {
    expect(SHARE_CHECK_DECISIONS_LIMIT).toBe(SHARE_CHECK_LINES_MAX + SHARE_CHECK_SKIPPED_MAX + 1);
  });

  it('changes nothing below the bound: the payload is the unbounded guard\'s, flagged items counted as before', () => {
    for (const n of [0, 3, 50, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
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

  it('holds back the decisions from the bound on, counts them in skipped (saturated) and says there was more', () => {
    const atBound = buildShareCheckPayload('', many(SHARE_CHECK_DECISIONS_LIMIT), []);
    expect(atBound.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(atBound.skipped).toBe(2);
    expect(atBound.more).toBe(true);

    const huge = buildShareCheckPayload('', many(5000), []);
    expect(huge.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(huge.skipped).toBe(SHARE_CHECK_SKIPPED_MAX);
    expect(huge.more).toBe(true);
  });

  it('never gives a decision past the bound as a line, and a held-back one is not counted twice with a flagged item', () => {
    const decisions = many(SHARE_CHECK_DECISIONS_LIMIT + 10);
    decisions[0] = 'Chốt giá gói tiêu chuẩn.';
    decisions[SHARE_CHECK_DECISIONS_LIMIT + 5] = 'Quyết định cuối cùng ngoài giới hạn.';
    const payload = buildShareCheckPayload('', decisions, [{ title: 'Gọi 0901234567', flagged: true }]);
    expect(payload.lines.some((line) => line.text.includes('ngoài giới hạn'))).toBe(false);
    expect(payload.skipped).toBe(Math.min(SHARE_CHECK_DECISIONS_LIMIT + 10 - (SHARE_CHECK_DECISIONS_LIMIT - 2) + 1, SHARE_CHECK_SKIPPED_MAX));
    expect(payload.more).toBe(true);
  });
});
