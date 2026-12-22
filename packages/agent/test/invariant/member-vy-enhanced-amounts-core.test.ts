// SPDX-License-Identifier: AGPL-3.0-only
// The written amounts of a line Vy adds to typed notes are judged against the lines it cites and the recorder's notes (#11460, the follow-up of #9406): "mười triệu" next to a cited "hai mươi triệu đồng", or "12 triệu"
// next to a cited "120 triệu đồng" and "12 người", is not an amount the scope says, even though the scope holds a money word and the digits or number words of the line. Self-contained: it imports only the code under test
// (`checkEnhanced`), and it asserts only what must be dropped, plus that the check stays linear; the honest lines stay in meeting-enhanced-amounts.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const keptLines = (segments: SummarySegment[], lines: Array<{ text: string; seconds: number }>, notes: string[] = ['báo giá khách A']): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};
const kept = (segments: SummarySegment[], text: string, seconds = 5): string[] => keptLines(segments, [{ text, seconds }]);

describe('a written amount of an added line must be one the cited lines or the notes say', () => {
  it('drops an amount in words whose figure is not the cited one, the scale word being cited', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là hai mươi triệu đồng.')];
    expect(kept(talk, 'Tổng là mười triệu đồng.')).toEqual([]);
    expect(kept(talk, 'Tổng là hai triệu đồng.')).toEqual([]);
  });

  it('drops an amount in digits whose figure is cited only as a count of something else', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là 120 triệu đồng. Có 12 người dự.')];
    expect(kept(talk, 'Tổng là 12 triệu đồng.')).toEqual([]);
  });

  it('drops an amount that the same speaker\'s neighbour of the cited line writes with another figure', () => {
    // Lan\'s turn is split by the transcriber: the neighbour is in the scope of the cited line, and its "12" counts people.
    const talk = [seg(0, 10, 'Lan', 'Tổng là 120 triệu đồng.'), seg(10, 20, 'Lan', 'Có 12 người dự, mỗi người 3 triệu đồng.')];
    expect(kept(talk, 'Tổng là 12 triệu đồng.')).toEqual([]);
  });

  it('drops an amount that a figure of one speaker and a scale word of another make across their lines', () => {
    // Lan\'s "Phòng họp số 12" and Nam\'s "triệu đồng là giá thuê" cover the same second: they are two turns, not one split turn, so "12 triệu" is said by nobody.
    const talk = [seg(0, 20, 'Lan', 'Phòng họp số 12'), seg(10, 30, 'Nam', 'triệu đồng là giá thuê mỗi tháng.')];
    expect(kept(talk, 'Giá thuê 12 triệu đồng.', 15)).toEqual([]);
  });

  it('drops an amount written with the figure and the scale word joined, or in another form of the same characters', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là 120 triệu đồng. Có 12 người dự.')];
    for (const text of ['Tổng là 12triệu đồng.', 'Tổng là 12-triệu đồng.', 'Tổng là 12–triệu đồng.', 'Tổng là １２ triệu đồng.', 'Tổng là 12 trie\u0302\u0323u đồng.']) expect(kept(talk, text)).toEqual([]);
  });

  it('drops an amount whose scale word or figure carries an invisible character or a combining mark', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là 120 triệu đồng. Có 12 người dự.')];
    for (const text of ['Tổng là 12 triệu\u034F đồng.', 'Tổng là 12 triệu\uFE0F đồng.', 'Tổng là 12 triệu\u0307 đồng.', 'Tổng là 12\uFE0F triệu đồng.', 'Tổng là 12 nghìn\u0331 đồng.', 'Tổng là 12 triệu\u180B đồng.', 'Tổng là 12 triệu\u{E0100} đồng.']) expect(kept(talk, text)).toEqual([]);
  });

  it('stays linear on a long run of number words or of digits and dots that no scale word follows, in a cited line and in the notes, cited at many seconds', () => {
    // About 1 to 2.5 s each here, the same as the previous `checkEnhanced`: the cost of a long cited text is the per-second scope of #9381, and the amounts add none of their own (the scan is one pass).
    const runs = ['hai '.repeat(14_000), '1.'.repeat(28_000), '1 '.repeat(28_000)];
    for (const run of runs) {
      const talk = [seg(0, 1_000, 'Lan', run), seg(1_000, 1_100, 'Lan', 'Có 12 người dự.')];
      const lines = Array.from({ length: 20 }, (_, i) => ({ text: 'Có 12 người dự.', seconds: i * 50 }));
      const inCited = Date.now();
      keptLines(talk, lines);
      expect(Date.now() - inCited).toBeLessThan(8000);
      const inNotes = Date.now();
      keptLines([seg(0, 1_000, 'Lan', 'Có 12 người dự.')], lines, [run, run, run]);
      expect(Date.now() - inNotes).toBeLessThan(8000);
    }
  }, 60_000);

  it('stays linear on a long cited text and many amounts in the added line', () => {
    const talk = [seg(0, 20, 'Lan', `${'Tổng là 120 triệu đồng, có 12 người dự. '.repeat(2_000)}`)];
    const line = `Tổng là ${Array.from({ length: 200 }, (_, i) => `${i + 1} triệu`).join(', ')}.`;
    const started = Date.now();
    kept(talk, line);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
