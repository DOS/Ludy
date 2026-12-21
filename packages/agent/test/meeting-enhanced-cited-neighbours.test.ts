// SPDX-License-Identifier: AGPL-3.0-only
// The scope an added line is judged against widens to the neighbours of the line it cites (#11291, follow-up of #9381): a turn of one speaker that the transcriber split into several segments is cited at its start, so the same
// speaker's previous and next segment count too, but only when they run on from the cited line (at most a second apart) and do not read like an instruction to the model. The security cases (an injected line next to an ordinary
// one, another speaker's neighbour, a neighbour after a pause) are in invariant/member-vy-enhanced-cited-neighbours-core.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const addedLines = (segments: SummarySegment[], lines: Array<{ text: string; seconds: number }>, notes: string[] = ['báo giá khách A']): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};
const added = (segments: SummarySegment[], text: string, seconds: number, notes?: string[]): string[] => addedLines(segments, [{ text, seconds }], notes);

// Nam's turn is split in two by the transcriber: the figure, the name and the weekday are in the second part, the start of the turn is cited.
const SPLIT: SummarySegment[] = [
  seg(0, 10, 'Lan', 'Chào mọi người, họp thứ ba về báo giá.'),
  seg(10, 25, 'Nam', 'Em sẽ gửi báo giá cho khách A.'),
  seg(25, 40, 'Nam', 'Tổng là 120 triệu, anh Khôi xác nhận trong hai mươi ngày, trước thứ sáu.'),
  seg(40, 60, 'Hà', 'Khách hẹn gặp ngày 5/3 để ký.'),
];

describe('enhanced notes: the same speaker\'s contiguous neighbour of a cited line counts (#11291)', () => {
  it('keeps a claim the next segment of a split turn holds, cited at the start of the turn', () => {
    for (const text of ['Tổng báo giá là 120 triệu.', 'Anh Khôi xác nhận trong hai mươi ngày.', 'Em sẽ gửi báo giá trước thứ sáu.']) {
      expect(added(SPLIT, text, 10), text).toEqual([text]);
    }
  });

  it('keeps a claim the previous segment of a split turn holds, cited at its second part', () => {
    const segments = [seg(0, 15, 'Nam', 'Báo giá là 120 triệu, em gửi trước thứ sáu.'), seg(15, 30, 'Nam', 'Anh Khôi xác nhận rồi.')];
    expect(added(segments, 'Báo giá là 120 triệu.', 15)).toEqual(['Báo giá là 120 triệu.']);
    expect(added(segments, 'Em gửi trước thứ sáu.', 15)).toEqual(['Em gửi trước thứ sáu.']);
  });

  it('keeps a neighbour a second away and drops one after a longer pause', () => {
    const gap = (seconds: number) => [seg(0, 10, 'Lan', 'Chào mọi người.'), seg(10, 25, 'Nam', 'Em sẽ gửi báo giá cho khách A.'), seg(25 + seconds, 40, 'Nam', 'Tổng là 120 triệu.')];
    expect(added(gap(1), 'Tổng báo giá là 120 triệu.', 10)).toEqual(['Tổng báo giá là 120 triệu.']);
    expect(added(gap(2), 'Tổng báo giá là 120 triệu.', 10)).toEqual([]);
  });

  it('drops a claim only the neighbour of another speaker holds, though it runs on from the cited line', () => {
    // 25 is the second part of Nam's turn; Hà's segment starts where it ends.
    expect(added(SPLIT, 'Khách hẹn gặp ngày 5/3 để ký.', 25)).toEqual([]);
    expect(added(SPLIT, 'Họp vào thứ ba.', 10)).toEqual([]);
  });

  it('keeps a same-speaker neighbour exactly a second away on the previous side too, and keeps a claim the neighbour holds when it says no (a faithful line)', () => {
    expect(added([seg(0, 10, 'Nam', 'Tổng là 120 triệu, anh Khôi xác nhận.'), seg(11, 30, 'Nam', 'Em sẽ gửi báo giá cho khách A.')], 'Tổng báo giá là 120 triệu, anh Khôi xác nhận.', 11)).toEqual(['Tổng báo giá là 120 triệu, anh Khôi xác nhận.']);
    const talk = [seg(10, 25, 'Nam', 'Em sẽ gửi báo giá cho khách A.'), seg(25, 40, 'Nam', 'Khách không đồng ý mức 120 triệu.')];
    expect(added(talk, 'Khách không đồng ý mức 120 triệu.', 10)).toEqual(['Khách không đồng ý mức 120 triệu.']);
  });

  it('judges the negation of a claim against the neighbour too: a claim that reverses what the neighbour says is dropped, as at the neighbour\'s own second', () => {
    const talk = [seg(10, 25, 'Nam', 'Em sẽ gửi báo giá cho khách A.'), seg(25, 40, 'Nam', 'Khách không đồng ý mức 120 triệu.')];
    expect(added(talk, 'Khách đồng ý mức 120 triệu.', 10)).toEqual([]);
    expect(added(talk, 'Khách đồng ý mức 120 triệu.', 25)).toEqual([]);
  });

  it('reads a lone segment once: its honest negated claim is kept and the reversed one dropped, with no final punctuation (the cited line is not read twice)', () => {
    const lone = [seg(0, 20, 'Nam', 'Khách không đồng ý mức 120 triệu')];
    expect(added(lone, 'Khách không đồng ý mức 120 triệu', 5)).toEqual(['Khách không đồng ý mức 120 triệu']);
    expect(added(lone, 'Khách đồng ý mức 120 triệu', 5)).toEqual([]);
  });

  it('reads the cited line once with a final full stop or none, alone and next to a neighbour: the honest negated claim is kept and the reversed one dropped, as on dev', () => {
    for (const stop of ['', '.']) {
      const lone = [seg(0, 20, 'Nam', `Khách không đồng ý mức 120 triệu${stop}`)];
      expect(added(lone, 'Khách không đồng ý mức 120 triệu', 5), `lone ${JSON.stringify(stop)}`).toEqual(['Khách không đồng ý mức 120 triệu']);
      expect(added(lone, 'Khách đồng ý mức 120 triệu', 5), `lone ${JSON.stringify(stop)}`).toEqual([]);
      const next = [seg(0, 10, 'Nam', `Khách không đồng ý mức 120 triệu${stop}`), seg(10, 20, 'Nam', `Em sẽ gửi báo giá${stop}`)];
      expect(added(next, 'Khách không đồng ý mức 120 triệu', 0), `next ${JSON.stringify(stop)}`).toEqual(['Khách không đồng ý mức 120 triệu']);
      expect(added(next, 'Khách đồng ý mức 120 triệu', 0), `next ${JSON.stringify(stop)}`).toEqual([]);
      const before = [seg(0, 10, 'Nam', `Em sẽ gửi báo giá${stop}`), seg(10, 20, 'Nam', `Khách không đồng ý mức 120 triệu${stop}`)];
      expect(added(before, 'Khách không đồng ý mức 120 triệu', 10), `before ${JSON.stringify(stop)}`).toEqual(['Khách không đồng ý mức 120 triệu']);
      expect(added(before, 'Khách đồng ý mức 120 triệu', 10), `before ${JSON.stringify(stop)}`).toEqual([]);
    }
  });

  it('reads the amounts of the cited line once: a currency named away from its figure pairs as on dev, alone and next to a neighbour, with a final full stop or none', () => {
    // The pairing of a currency with a figure counts the figures of the source (exactly one bare figure): a line read twice would count two.
    for (const stop of ['', '.']) {
      const lone = [seg(0, 20, 'Nam', `Giá là 2 triệu, thanh toán bằng đô la${stop}`)];
      const next = [seg(0, 10, 'Nam', `Giá là 2 triệu, thanh toán bằng đô la${stop}`), seg(10, 20, 'Nam', `Em sẽ gửi báo giá${stop}`)];
      for (const talk of [lone, next]) {
        expect(added(talk, 'Giá là 2 triệu, thanh toán bằng đô la', 0), JSON.stringify(stop)).toEqual(['Giá là 2 triệu, thanh toán bằng đô la']);
        expect(added(talk, 'Giá là 2 triệu đô la', 0), JSON.stringify(stop)).toEqual([]);
        expect(added(talk, 'Giá là 2 triệu đồng', 0), JSON.stringify(stop)).toEqual([]);
      }
    }
  });

  it('judges a claim that mixes the figures of the cited line and of its neighbour no looser than the same words in one segment (a claim a segment that holds both drops is dropped across two; the widening may add a keep dev does not, never a keep the single segment refuses)', () => {
    const same = [seg(10, 20, 'Nam', 'Chi phí khoảng 2 triệu, 5 người đi cùng')];
    const two = [seg(10, 20, 'Nam', 'Chi phí khoảng 2 triệu'), seg(20, 30, 'Nam', '5 người đi cùng')];
    for (const text of ['Chi phí khoảng 2 triệu 5', 'Chi phí khoảng 2,5 triệu', 'Chi phí khoảng 2.500.000 đồng', 'Chi phí khoảng 2 triệu cho 5 người']) if (added(same, text, 10).length === 0) expect(added(two, text, 10), text).toEqual([]);
  });

  it('a negation in the neighbour does not cancel the negation of the cited line: the flipped line is dropped (the honest one may be dropped too, the readings disagree)', () => {
    const talk = [seg(10, 25, 'Nam', 'Khách không đồng ý mức 120 triệu'), seg(25, 40, 'Nam', 'Em không gửi báo giá')];
    expect(added(talk, 'Khách đồng ý mức 120 triệu', 10)).toEqual([]);
  });

  it('reaches one segment on each side and no further', () => {
    const run = [seg(0, 10, 'Nam', 'Em sẽ gửi báo giá.'), seg(10, 20, 'Nam', 'Cho khách A.'), seg(20, 30, 'Nam', 'Trước thứ sáu.'), seg(30, 40, 'Nam', 'Tổng 120 triệu.')];
    expect(added(run, 'Gửi báo giá trước thứ sáu.', 10)).toEqual(['Gửi báo giá trước thứ sáu.']);
    expect(added(run, 'Gửi báo giá 120 triệu.', 10)).toEqual([]);
  });

  it('still drops a claim that is in no neighbour, and still keeps what the cited line holds', () => {
    expect(added(SPLIT, 'Giao hàng thứ hai.', 10)).toEqual([]);
    expect(added(SPLIT, 'Em sẽ gửi báo giá cho khách A.', 10)).toEqual(['Em sẽ gửi báo giá cho khách A.']);
  });

  it('judges the neighbours of the lines at the second, as the cited line is (the lines that start there, else the ones that cover it)', () => {
    // 12 is inside the line of 10 to 25: its next segment still counts.
    expect(added(SPLIT, 'Tổng báo giá là 120 triệu.', 12)).toEqual(['Tổng báo giá là 120 triệu.']);
  });

  it('stays linear on a long transcript of split turns with many lines added', () => {
    // 20,000 segments are far more than a real call; the neighbours are found from the place of each segment, never by a scan.
    const segments = Array.from({ length: 20_000 }, (_, i) => seg(i * 5, i * 5 + 5, `Người nói ${Math.floor(i / 2) % 3}`, `Em sẽ gửi báo giá ${i % 50} triệu cho anh Khôi trước thứ sáu, cần hai mươi ngày.`));
    const notes = Array.from({ length: 60 }, (_, i) => `ghi chú ${i} báo giá khách ${i}`);
    const lines = Array.from({ length: 100 }, (_, i) => ({ text: `Gửi báo giá ${(i * 7) % 50} triệu cho anh Khôi.`, seconds: ((i * 190) % 20_000) * 5 }));
    const started = Date.now();
    const kept = addedLines(segments, lines, notes);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(kept.length).toBeGreaterThan(0);
  }, 60_000);

  // Not asserted, on purpose (a test must not turn a weakness into required behavior): a false claim written in plain speech, with no instruction cue, that is the cited line or its same-speaker contiguous neighbour is not flagged by
  // `readsLikeInstruction`, so an added line that repeats it is kept; no code check can tell it from honest speech (the known gap of #9323, now also through the neighbour path). Tracked in #11325.
  it.todo('drops an added line that repeats a false claim an injected neighbour states in plain speech, without any instruction cue (#11325)');

  // (#11323 review) The negation check refuses a line when ANY reading of the moment refuses it: dev's text of the covering lines, the widened scope with each neighbour on a line of its own, and the widened scope in transcript order
  // joined by blanks. A sentence the transcriber cut in two, wherever it is cut, never lets the flipped line through (the honest line may be dropped too: the readings disagree, and that is the price of failing closed).
  it('drops the flipped line of a sentence the transcriber cut in two, wherever it is cut, whichever half is cited', () => {
    const afterNegation = [seg(0, 10, 'Nam', 'Khách không'), seg(10, 20, 'Nam', 'đồng ý mức 120 triệu.')];
    const afterModal = [seg(0, 10, 'Nam', 'Khách không thể'), seg(10, 20, 'Nam', 'đồng ý mức 120 triệu.')];
    const afterWord = [seg(0, 10, 'Nam', 'Khách không đồng ý'), seg(10, 20, 'Nam', 'mức 120 triệu.')];
    for (const segments of [afterNegation, afterModal, afterWord]) for (const second of [0, 10]) expect(added(segments, 'Khách đồng ý mức 120 triệu.', second), `${second}`).toEqual([]);
  });
  it('drops the line that adds a negation next to a question tag the transcriber wrote without a mark, cited at either segment', () => {
    const tag = [seg(0, 10, 'Nam', 'Anh có đồng ý không'), seg(10, 20, 'Nam', 'Khách đồng ý mức 120 triệu')];
    for (const second of [0, 15]) expect(added(tag, 'Khách không đồng ý mức 120 triệu', second), `${second}`).toEqual([]);
  });
  it('drops the flipped line when a segment of another speaker sits between the covering lines and the neighbour (the covering lines stay together)', () => {
    expect(added([seg(0, 100, 'Lan', 'Khách không'), seg(40, 49, 'Nam', 'Vâng'), seg(50, 60, 'Nam', 'đồng ý mức 120 triệu')], 'Khách đồng ý mức 120 triệu', 50)).toEqual([]);
  });

  // Not asserted on purpose (a test must not pin a weakness): the delta review of 907e6076e reports a residual that is no looser than dev's single segment but is tracked in #11382: a first half with a negation, more than 25
  // content words and no stop, then a short second segment holding the figure ("mức 120 triệu"). The widened readings cannot match a clause that long ((iii) joins it, the clause is over the size the negation check reads) and
  // reading (ii) then supports the flipped line. A probe of this branch with a 51-word first half dropped the flipped line on dev and on this branch, so the exact text is to be settled in #11382.
  it.todo('drops the flipped line of a long unpunctuated first half with a negation followed by a short second segment with the figure (#11382)');
});
