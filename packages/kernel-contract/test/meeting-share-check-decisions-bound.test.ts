// SPDX-License-Identifier: AGPL-3.0-only
// The bound on the decisions the share check reads and guards (#11293): below SHARE_CHECK_DECISIONS_LIMIT (the write cap, RESULT_DECISIONS_MAX, plus one) the decisions are given to the guard as they are, so no result
// changes; from the limit on the first LIMIT - 1 are shown, the next ones are read by the guard as neighbours and never shown, the rest is not read, and what is not shown is counted when it is not blank. A meeting result
// holds at most RESULT_DECISIONS_MAX decisions (the CHECK on the column), so the bound is defense in depth. The cases that must hold are copied into invariant/meeting-share-check-bound-core.test.ts.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_LINES_MAX, SHARE_CHECK_NEIGHBOURS_READ, SHARE_CHECK_SKIPPED_MAX, shareCheckBoundDecisions, shareCheckLines } from '../src/meeting-share-check.ts';
import { RESULT_DECISIONS_MAX } from '../src/meetings.ts';

const BLANK = '\u200b';
const many = (n: number, text = (i: number) => `Quyết định số ${i + 1} của cuộc họp.`): string[] => Array.from({ length: n }, (_, i) => text(i));
// `shown` blank decisions (no line), then the given ones: the last one shown and what follows it are then the only lines that can be.
const afterBlanks = (...rest: Array<string | string[]>): string[] => Array.from({ length: SHARE_CHECK_DECISIONS_LIMIT - 2 }, () => BLANK).concat(...rest);
const linesOf = (decisions: readonly string[]): string[] => {
  const bounded = shareCheckBoundDecisions(decisions);
  return shareCheckLines({ summary: '', decisions: bounded.given, beyond: bounded.beyond, items: [] }).lines.map((line) => line.text);
};

describe('shareCheckBoundDecisions', () => {
  it('is the write cap of the decisions plus one', () => {
    expect(SHARE_CHECK_DECISIONS_LIMIT).toBe(RESULT_DECISIONS_MAX + 1);
  });

  it('gives the decisions as they are below the bound', () => {
    for (const n of [0, 1, 2, 25, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
      const decisions = many(n);
      const bounded = shareCheckBoundDecisions(decisions);
      expect(bounded.cut, String(n)).toBe(false);
      expect(bounded.heldBack, String(n)).toBe(0);
      expect(bounded.beyond, String(n)).toEqual([]);
      expect(bounded.given, String(n)).toBe(decisions);
    }
  });

  it('shows the first decisions from the bound on, reads the next ones as neighbours and counts what is not shown when it is not blank', () => {
    for (const n of [SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_DECISIONS_LIMIT + 1, SHARE_CHECK_DECISIONS_LIMIT + 7, 200000]) {
      const decisions = many(n);
      const bounded = shareCheckBoundDecisions(decisions);
      expect(bounded.cut, String(n)).toBe(true);
      expect(bounded.given, String(n)).toEqual(decisions.slice(0, SHARE_CHECK_DECISIONS_LIMIT - 1));
      expect(bounded.beyond, String(n)).toEqual(decisions.slice(SHARE_CHECK_DECISIONS_LIMIT - 1, SHARE_CHECK_DECISIONS_LIMIT - 1 + SHARE_CHECK_NEIGHBOURS_READ));
      expect(bounded.heldBack, String(n)).toBe(Math.min(n - (SHARE_CHECK_DECISIONS_LIMIT - 1), SHARE_CHECK_SKIPPED_MAX));
    }
    // A blank decision past the bound is no line, so it is not counted.
    const withBlanks = many(SHARE_CHECK_DECISIONS_LIMIT + 4);
    withBlanks[SHARE_CHECK_DECISIONS_LIMIT] = BLANK;
    withBlanks[SHARE_CHECK_DECISIONS_LIMIT + 2] = '   ';
    expect(shareCheckBoundDecisions(withBlanks).heldBack).toBe(5 - 2);
  });

  it('reads the first non-blank decisions past the bound as the neighbours: a blank one is no neighbour', () => {
    const decisions = afterBlanks('Quyết định cuối trong giới hạn.', ['Gọi 0901 234', BLANK, BLANK, '   ', '567 xong.', 'Một quyết định nữa.']);
    const bounded = shareCheckBoundDecisions(decisions);
    expect(bounded.beyond).toEqual(['Gọi 0901 234', '567 xong.']);
    expect(bounded.heldBack).toBe(3);
  });

  it('holds back the first two action items the guard left when the decisions were cut, and none when they were not', () => {
    const items = ['Gửi báo giá', 'Chốt lịch họp', 'Soạn hợp đồng'];
    const cutDecisions = shareCheckBoundDecisions(many(SHARE_CHECK_DECISIONS_LIMIT + 2));
    const cut = shareCheckLines({ summary: '', decisions: [], beyond: cutDecisions.beyond, items });
    expect(cut.lines.map((line) => line.text)).toEqual(['Soạn hợp đồng']);
    expect(cut.skipped).toBe(2);
    // An item the guard held itself does not use up the two: the next live ones are held.
    const chain = shareCheckLines({ summary: '', decisions: [], beyond: cutDecisions.beyond, items: ['mail nam@example.com', '234 567', 'Chốt lịch họp', 'Soạn hợp đồng'] });
    expect(chain.lines.map((line) => line.text)).toEqual(['Soạn hợp đồng']);
    const uncut = shareCheckLines({ summary: '', decisions: [], items });
    expect(uncut.lines.map((line) => line.text)).toEqual(items);
    expect(uncut.skipped).toBe(0);
  });

  it('changes no result below the bound: the lines, the skipped count and `more` of the guard are those of the unbounded decisions', () => {
    const contact = ['Gọi anh Nam số 0901 234 567 để chốt.', 'Gửi bản cuối tới nam@example.com.', 'Xem tại https://example.com/bao-gia.', '0901 234', '567 ngay hôm nay'];
    for (const n of [0, 1, 7, 25, SHARE_CHECK_DECISIONS_LIMIT - 1]) {
      const decisions = many(n, (i) => (i % 7 === 5 ? contact[i % contact.length]! : `Quyết định số ${i + 1} của cuộc họp.`));
      const items = ['Gửi báo giá', 'Chốt lịch họp'];
      const unbounded = shareCheckLines({ summary: 'Họp chốt kế hoạch. Giá bảo mật nội bộ.', decisions, items });
      const bounded = shareCheckBoundDecisions(decisions);
      expect(shareCheckLines({ summary: 'Họp chốt kế hoạch. Giá bảo mật nội bộ.', decisions: bounded.given, beyond: bounded.beyond, items }), String(n)).toEqual(unbounded);
    }
  });

  it('never makes a line of a decision past the bound (it would, with no bound)', () => {
    const lines = linesOf(afterBlanks(many(10, (i) => `Quyết định ngoài giới hạn số ${i + 1}.`)));
    // The 49 blanks, then the 50th shown decision is the first of the ten: it is a line, the other nine are not.
    expect(lines).toEqual(['Quyết định ngoài giới hạn số 1.']);
  });

  it('finds a contact detail broken over the last decision shown and the first one past the bound (every decision before them is blank)', () => {
    const lines = linesOf(afterBlanks('Gọi anh Nam số 0901 234', '567 để chốt giá.', many(5)));
    for (const line of lines) expect(line).not.toMatch(/0901|567/u);
  });

  it('finds a contact detail broken over three decisions at the cut', () => {
    const lines = linesOf(afterBlanks('Gọi anh Nam số 0901', '234', '567', many(5)));
    for (const line of lines) expect(line).not.toMatch(/0901|234|567/u);
  });

  it('holds back the last decision shown when the guard held a neighbour past the cut', () => {
    const decisions = afterBlanks('Chốt giá gói tiêu chuẩn.', 'Gọi anh Nam số 0901 234 567.', many(5));
    const bounded = shareCheckBoundDecisions(decisions);
    const built = shareCheckLines({ summary: '', decisions: bounded.given, beyond: bounded.beyond, items: [] });
    expect(built.lines).toEqual([]);
    expect(built.skipped).toBe(1);
  });

  it('keeps the guard linear on a result of 200000 decisions: it reads the bound and two neighbours', () => {
    const decisions = many(200000);
    const started = Date.now();
    const bounded = shareCheckBoundDecisions(decisions);
    const built = shareCheckLines({ summary: 'Họp chốt kế hoạch.', decisions: bounded.given, beyond: bounded.beyond, items: ['Gửi báo giá'] });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(built.lines.length).toBeLessThanOrEqual(SHARE_CHECK_LINES_MAX);
    expect(built.more).toBe(false);
  });
});
