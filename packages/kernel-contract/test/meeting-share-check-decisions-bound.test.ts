// SPDX-License-Identifier: AGPL-3.0-only
// The bound on the decisions the share check reads and guards (#11293): below SHARE_CHECK_DECISIONS_LIMIT the decisions are given to the guard as they are (so no result changes), from the limit on the ones past the
// bound and the last one inside it are held back and counted, and the work stays linear. A meeting result holds at most 50 decisions (the CHECK on the column), so the bound is defense in depth.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_LINES_MAX, SHARE_CHECK_SKIPPED_MAX, shareCheckBoundDecisions, shareCheckLines } from '../src/meeting-share-check.ts';

const many = (n: number, text = (i: number) => `Quyết định số ${i + 1} của cuộc họp.`): string[] => Array.from({ length: n }, (_, i) => text(i));

describe('shareCheckBoundDecisions', () => {
  it('is the bound of the action items: the lines cap, the skipped cap and a sentinel', () => {
    expect(SHARE_CHECK_DECISIONS_LIMIT).toBe(SHARE_CHECK_LINES_MAX + SHARE_CHECK_SKIPPED_MAX + 1);
  });

  it('gives the decisions as they are below the bound', () => {
    for (const n of [0, 1, 2, 50, SHARE_CHECK_LINES_MAX, SHARE_CHECK_DECISIONS_LIMIT - 2, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
      const decisions = many(n);
      const bounded = shareCheckBoundDecisions(decisions);
      expect(bounded.cut, String(n)).toBe(false);
      expect(bounded.heldBack, String(n)).toBe(0);
      expect(bounded.given, String(n)).toBe(decisions);
    }
  });

  it('holds back what is past the bound and the last decision inside it, from the bound on, and says so', () => {
    for (const n of [SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_DECISIONS_LIMIT + 1, SHARE_CHECK_DECISIONS_LIMIT + 1000, 200000]) {
      const decisions = many(n);
      const bounded = shareCheckBoundDecisions(decisions);
      expect(bounded.cut, String(n)).toBe(true);
      expect(bounded.given, String(n)).toHaveLength(SHARE_CHECK_DECISIONS_LIMIT - 2);
      expect(bounded.given, String(n)).toEqual(decisions.slice(0, SHARE_CHECK_DECISIONS_LIMIT - 2));
      expect(bounded.heldBack, String(n)).toBe(n - (SHARE_CHECK_DECISIONS_LIMIT - 2));
    }
  });

  it('changes no result below the bound: the lines, the skipped count and `more` of the guard are those of the unbounded decisions', () => {
    const contact = ['Gọi anh Nam số 0901 234 567 để chốt.', 'Gửi bản cuối tới nam@example.com.', 'Xem tại https://example.com/bao-gia.', '0901 234', '567 ngay hôm nay'];
    for (const n of [0, 1, 7, 50, 200, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
      const decisions = many(n, (i) => (i % 37 === 5 ? contact[i % contact.length]! : `Quyết định số ${i + 1} của cuộc họp.`));
      const items = ['Gửi báo giá', 'Chốt lịch họp'];
      const unbounded = shareCheckLines({ summary: 'Họp chốt kế hoạch. Giá bảo mật nội bộ.', decisions, items });
      const bounded = shareCheckBoundDecisions(decisions);
      expect(shareCheckLines({ summary: 'Họp chốt kế hoạch. Giá bảo mật nội bộ.', decisions: bounded.given, items }), String(n)).toEqual(unbounded);
    }
  });

  it('fails closed at the cut: a contact detail broken over the last decision inside the bound and the one past it reaches no line', () => {
    const decisions = many(SHARE_CHECK_DECISIONS_LIMIT + 5);
    decisions[SHARE_CHECK_DECISIONS_LIMIT - 2] = 'Gọi anh Nam số 0901 234';
    decisions[SHARE_CHECK_DECISIONS_LIMIT - 1] = '567 để chốt giá.';
    const built = shareCheckLines({ summary: '', decisions: shareCheckBoundDecisions(decisions).given, items: [] });
    for (const line of built.lines) expect(line.text).not.toMatch(/0901|567/u);
    // The decisions past the bound are never given: no line is one of them.
    const given = shareCheckBoundDecisions(decisions).given;
    expect(given).not.toContain(decisions[SHARE_CHECK_DECISIONS_LIMIT - 1]);
    expect(given).not.toContain(decisions[SHARE_CHECK_DECISIONS_LIMIT - 2]);
  });

  it('keeps the guard linear on a result of 200000 decisions: it reads the first thousand', () => {
    const decisions = many(200000);
    const started = Date.now();
    const bounded = shareCheckBoundDecisions(decisions);
    const built = shareCheckLines({ summary: 'Họp chốt kế hoạch.', decisions: bounded.given, items: ['Gửi báo giá'] });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(built.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(built.more).toBe(true);
  });
});
