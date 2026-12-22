// SPDX-License-Identifier: AGPL-3.0-only
// The written amounts of the lines Vy adds to typed notes (#11460): an amount the cited lines say is kept, in digits or in words, and from a neighbour of the cited line. The security side (an amount the scope does not say is dropped) is in invariant/member-vy-enhanced-amounts-core.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../src/member-vy/meeting-summary.ts';
import { amountsIn } from '../src/member-vy/money-amounts.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const kept = (segments: SummarySegment[], text: string, seconds = 5): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, { text, seconds }] }] }), segments, ['báo giá khách A']);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};

describe('amountsIn', () => {
  it('reads each figure with the scale word after it, and nothing else', () => {
    expect(amountsIn('Tổng là 120 triệu đồng.')).toEqual(['120 triệu']);
    expect(amountsIn('Tổng là hai mươi triệu một năm.')).toEqual(['hai mươi triệu']);
    expect(amountsIn('một triệu hai trăm nghìn đồng')).toEqual(['một triệu', 'hai trăm nghìn']);
    expect(amountsIn('1,5 Tỉ và 3 ngàn')).toEqual(['1.5 tỷ', '3 nghìn']);
    // "năm" as the year is no digit of the amount after it, but only right after a word that says "every" or "in", or after "một": "mỗi năm hai triệu" is two million a year.
    expect(amountsIn('Chi phí mỗi năm hai triệu đồng.')).toEqual(['hai triệu']);
    expect(amountsIn('hằng năm ba trăm triệu, cả năm hai triệu, một năm hai triệu, trong năm mười triệu, hàng năm hai triệu, mọi năm tám triệu')).toEqual(['ba trăm triệu', 'hai triệu', 'hai triệu', 'mười triệu', 'hai triệu', 'tám triệu']);
    // A range and a colloquial number stay one figure, read the same on both sides: the upper part of one is no amount of its own.
    expect(amountsIn('ba bốn triệu, một hai triệu, năm sáu triệu, hai mốt triệu, ba lăm triệu')).toEqual(['ba bốn triệu', 'một hai triệu', 'năm sáu triệu', 'hai mốt triệu', 'ba lăm triệu']);
    expect(amountsIn('hai mươi lăm triệu, mười lăm nghìn, năm mươi triệu, hai trăm năm mươi nghìn, mỗi năm mươi triệu')).toEqual(['hai mươi lăm triệu', 'mười lăm nghìn', 'năm mươi triệu', 'hai trăm năm mươi nghìn', 'năm mươi triệu']);
    // Fail closed: a year word that is not told by its neighbour stays in the figure.
    expect(amountsIn('hai năm hai triệu')).toEqual(['hai năm hai triệu']);
    expect(amountsIn('Có 12 người, tỷ lệ cao, triệu phú, hai bên')).toEqual([]);
    expect(amountsIn('12triệu, 12-triệu, １２ triệu, 12 triệu\u034F, 12\uFE0F triệu, 12 trie\u0302\u0323u')).toEqual(['12 triệu', '12 triệu', '12 triệu', '12 triệu', '12 triệu', '12 triệu']);
    // A comma, a full stop or a spaced hyphen between the figure and a scale word is no joining: "Tháng 12, triệu người dùng", "Năm 2025, triệu khách hàng", "Thứ hai, triệu phú", "Trong năm, triệu người", "12 - triệu".
    expect(amountsIn('Tháng 12, triệu người dùng. Năm 2025, triệu khách hàng. Thứ hai, triệu phú. Trong năm, triệu người. 12 - triệu')).toEqual([]);
    // A word that only shares the letters of a scale word is no scale word.
    expect(amountsIn('12 tí, 12 tỉnh, 12 ti vi, 12 tri')).toEqual([]);
    expect(amountsIn('12 ngần, 12 ngằn')).toEqual([]);
    expect(amountsIn('12 ngàn, 12 nghìn\u0331, 12 triệu\u0307')).toEqual(['12 nghìn', '12 nghìn', '12 triệu']);
    // Every dash that touches both the figure and the scale word joins them.
    expect(amountsIn('12-triệu, 12\u2010triệu, 12\u2011triệu, 12\u2012triệu, 12–triệu, 12—triệu, 12\u2212triệu')).toEqual(Array.from({ length: 7 }, () => '12 triệu'));
    // A filler that draws as a blank is a space.
    for (const f of ['\u115F', '\u1160', '\u3164', '\uFFA0']) {
      expect(amountsIn(`12 triệu${f}đồng`)).toEqual(['12 triệu']);
      expect(amountsIn(`1${f}2 triệu`)).toEqual(['2 triệu']);
    }
    expect(amountsIn('constructor 12 constructor, hasOwnProperty 3 toString')).toEqual([]);
    expect(amountsIn('hai '.repeat(20_000))).toEqual([]);
  });
});

describe('an added line that repeats an amount of the cited lines is kept', () => {
  it('keeps an amount in digits and in words, as the cited line says it', () => {
    expect(kept([seg(0, 20, 'Lan', 'Tổng là 120 triệu đồng.')], 'Tổng là 120 triệu đồng.')).toEqual(['Tổng là 120 triệu đồng.']);
    expect(kept([seg(0, 20, 'Lan', 'Tổng là hai mươi triệu đồng.')], 'Tổng là hai mươi triệu đồng.')).toEqual(['Tổng là hai mươi triệu đồng.']);
  });

  it('keeps an amount that the cited line writes after the word for a year', () => {
    expect(kept([seg(0, 20, 'Lan', 'Chi phí mỗi năm hai triệu đồng.')], 'Chi phí là hai triệu đồng.')).toEqual(['Chi phí là hai triệu đồng.']);
  });

  it('keeps an amount that a split turn of the same speaker says across the cut, also in a run of three lines', () => {
    const three = [seg(0, 5, 'Lan', 'Tổng là hai'), seg(5, 10, 'Lan', 'mươi'), seg(10, 20, 'Lan', 'triệu đồng.')];
    expect(kept(three, 'Tổng là hai mươi triệu đồng.', 7)).toEqual(['Tổng là hai mươi triệu đồng.']);
    const talk = [seg(0, 10, 'Lan', 'Tổng là 120'), seg(10, 20, 'Lan', 'triệu đồng.')];
    expect(kept(talk, 'Tổng là 120 triệu đồng.')).toEqual(['Tổng là 120 triệu đồng.']);
    // The cut is no way to say another figure: the neighbour's own amounts are read as before.
    expect(kept(talk, 'Tổng là 12 triệu đồng.')).toEqual([]);
  });

  it('keeps an amount that the same speaker\'s neighbour of the cited line says', () => {
    const talk = [seg(0, 10, 'Nam', 'Em gửi báo giá cho khách A.'), seg(10, 20, 'Nam', 'Tổng là 120 triệu đồng, trong hai mươi ngày.')];
    expect(kept(talk, 'Tổng là 120 triệu đồng.', 5)).toEqual(['Tổng là 120 triệu đồng.']);
  });
});
