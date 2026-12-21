// SPDX-License-Identifier: AGPL-3.0-only
// The security cases of the bound on the decisions the share check reads (#11293), kept where the invariant suite runs them from the base branch (#9103). The properties, not the shape of the cut: from
// SHARE_CHECK_DECISIONS_LIMIT decisions on, no decision past the bound reaches a line, a contact detail broken over the cut (a pair or a triple, every decision before it blank so that it can reach the lines) reaches no
// line, and the guard's work stays bounded on a result of any size. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_DECISIONS_LIMIT, shareCheckBoundDecisions, shareCheckLines } from '../../src/meeting-share-check.ts';

const BLANK = '\u200b';
const ordinary = (n: number): string[] => Array.from({ length: n }, (_, i) => `Quyết định ngoài giới hạn số ${i + 1}.`);
// Blank decisions up to the last one that can be shown (so that what follows is a line if it is read at all), then the given ones.
const afterBlanks = (...rest: Array<string | string[]>): string[] => Array.from({ length: SHARE_CHECK_DECISIONS_LIMIT - 2 }, () => BLANK).concat(...rest);
// The decisions as the minutes hold them: the shown ones are blank but for `shown` (the last ones before the bound), then the decisions past the bound.
const cutAt = (shown: string[], past: string[]): string[] => Array.from({ length: SHARE_CHECK_DECISIONS_LIMIT - 1 - shown.length }, () => BLANK).concat(shown, past);
const linesOf = (decisions: readonly string[], items: readonly string[] = [], summary = ''): string[] => {
  const bounded = shareCheckBoundDecisions(decisions);
  return shareCheckLines({ summary, decisions: bounded.given, beyond: bounded.beyond, items }).lines.map((line) => line.text);
};

describe('the decisions the share check reads are bounded and fail closed', () => {
  it('makes a line of no decision past the bound, whatever the size of the result', () => {
    for (const past of [3, 50, 5000, 200000]) {
      const lines = linesOf(afterBlanks('Quyết định cuối cùng trong giới hạn.', ordinary(past)));
      expect(lines.some((line) => line.includes('ngoài giới hạn')), String(past)).toBe(false);
    }
  });

  it('keeps a contact detail broken over the cut out of every line: a pair, and a triple', () => {
    for (const parts of [
      ['Gọi anh Nam số 0901 234', '567 để chốt giá.'],
      ['Gọi anh Nam số 0901', '234', '567 để chốt giá.'],
      ['Gửi bản cuối tới nam@', 'example.com xem.'],
    ]) {
      const lines = linesOf(afterBlanks(parts, ordinary(5)));
      for (const line of lines) expect(line, parts.join(' | ')).not.toMatch(/0901|234|567|nam@|example\.com/u);
    }
  });

  it('keeps a contact detail whose neighbour past the cut is a blank or a held one out of every line', () => {
    for (const parts of [
      ['Gọi anh Nam số 0901 234', BLANK, '567 để chốt giá.'],
      ['Gọi anh Nam số 0901 234', 'Gọi 0912 345 678.', '567 để chốt giá.'],
    ]) {
      const lines = linesOf(afterBlanks(parts, ordinary(5)));
      for (const line of lines) expect(line, parts.join(' | ')).not.toMatch(/0901|0912|567/u);
    }
  });

  it('keeps a contact detail out of every line when two or more blank decisions lie between its parts past the cut (a blank is no neighbour)', () => {
    for (const blanks of [2, 3, 50]) {
      const parts = ['Gọi anh Nam số 0901 234', ...Array.from({ length: blanks }, () => BLANK), '567 để chốt giá.'];
      const lines = linesOf(afterBlanks(parts, ordinary(5)));
      for (const line of lines) expect(line, String(blanks)).not.toMatch(/0901|234|567/u);
    }
  });

  it('keeps a contact detail running from the last decision of the cut minutes into the first action item out of every line', () => {
    const decisions = afterBlanks('Quyết định cuối trong giới hạn.', ordinary(3), 'Gọi anh Nam số 0901 234');
    const lines = linesOf(decisions, ['567 gửi báo giá', 'Gửi báo giá khác']);
    for (const line of lines) expect(line).not.toMatch(/0901|234|567/u);
  });

  it('keeps a contact detail out of every line when the guard holds the first action item and the second would join the last decision (the reviewer case)', () => {
    // The last decision is "Gọi Nam 0901 234", item 1 is held by the guard (an address), so item 2 ("567 xong") is its next live neighbour on the whole minutes: "0901 234 567".
    for (const last of [['Gọi Nam 0901 234'], ['Gọi Nam 0901 234', 'Quyết định kế tiếp.']]) {
      const lines = linesOf(afterBlanks('Quyết định trong giới hạn.', ordinary(3), last), ['mail nam@example.com', '567 xong', 'Gửi báo giá khác']);
      for (const line of lines) expect(line, last.join(' | ')).not.toMatch(/0901|234|567|nam@example/u);
    }
    const shownLast = linesOf([...Array.from({ length: SHARE_CHECK_DECISIONS_LIMIT - 2 }, () => BLANK), 'Gọi Nam 0901 234', ...ordinary(3)], ['mail nam@example.com', '567 xong', 'Gửi báo giá khác']);
    for (const line of shownLast) expect(line).not.toMatch(/0901|234|567|nam@example/u);
  });

  it('keeps a number broken over the last decision (never read) and two action items out of every line', () => {
    const lines = linesOf(afterBlanks('Quyết định trong giới hạn.', ordinary(2), 'Gọi Nam 0901'), ['234 xong', '567 gửi báo giá', 'Gửi báo giá khác']);
    for (const line of lines) expect(line).not.toMatch(/0901|234|567/u);
  });

  it('keeps a triple over the last two shown decisions and the first read-ahead decision out of every line', () => {
    const lines = linesOf(cutAt(['Gọi Nam số 0901', '234'], ['567', ...ordinary(3)]));
    for (const line of lines) expect(line).not.toMatch(/0901|234|567/u);
  });

  it('keeps a chain through a held last decision out of every line: the shown one joins the read-ahead on the whole minutes', () => {
    const lines = linesOf(cutAt(['Gọi Nam 0901', 'mail nam@example.com'], ['234 567', ...ordinary(3)]));
    for (const line of lines) expect(line).not.toMatch(/0901|234|567|nam@example/u);
  });

  it('keeps a summary sentence out of every line when it joins the first read-ahead decision and no decision is shown', () => {
    const lines = linesOf(cutAt([], ['567 xong', ...ordinary(3)]), [], 'Gọi Nam 0901 234.');
    for (const line of lines) expect(line).not.toMatch(/0901|234|567/u);
  });

  it('keeps the last two shown decisions out of every line when the read-ahead is held and a number runs on through it into a decision never read', () => {
    // The guard drops the two held addresses, so on the whole minutes the number joins the first shown one (a pair) or both (a triple) with the third decision past the bound, which is not read.
    const lines = linesOf(cutAt(['Gọi Nam số 0901'], ['mail nam@example.com', 'mail an@example.com', '234 567', ...ordinary(2)]));
    for (const line of lines) expect(line).not.toMatch(/0901|234|567|example/u);
    const triple = linesOf(cutAt(['Gọi Nam số 0901', '234'], ['mail nam@example.com', 'mail an@example.com', '567', ...ordinary(2)]));
    for (const line of triple) expect(line).not.toMatch(/0901|234|567|example/u);
  });

  it('gives the guard bounded work on a result of 200000 decisions', () => {
    const started = Date.now();
    const lines = linesOf(afterBlanks(ordinary(200000)));
    expect(Date.now() - started).toBeLessThan(6000);
    expect(lines.some((line) => line.includes('ngoài giới hạn số 2.'))).toBe(false);
  });
});
