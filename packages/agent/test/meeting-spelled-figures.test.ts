// SPDX-License-Identifier: AGPL-3.0-only
// Figures written in words in a summary entry or a chapter title (#12272): the reader (`spelledFigureValues`), the digit reader, a twin oracle (a generator of Vietnamese numbers, written apart from the reader, that the reader must read back), the keep
// rows (the ordinary words that are no figure, the control rows, the gold sets with their honest loss), the drop rate on the 108 gold layouts and the timing rows. The must-drop security rows are in invariant/member-vy-spelled-figures-core.test.ts.
import { describe, expect, it } from 'vitest';
import { checkChapters, checkSummary, type SummarySegment } from '../src/member-vy/index.ts';
import { digitFigureValues, spelledFigureGuard, spelledFigures, spelledFigureValues } from '../src/member-vy/spelled-figures.ts';
import { GOLD_CASES } from './meeting-ask-gold-cases.ts';
import { COMMITMENTS_GOLD_CASES } from './commitments-gold-cases.ts';
import { loadGoldMeetings, type GoldMeeting } from './meeting-ask-gold-lines.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);
const decisionKept = (decision: string, segments: readonly SummarySegment[]): boolean => {
  try {
    return checkSummary(json({ summary: 'Họp về báo giá.', decisions: [decision], items: [] }), segments).decisions.length > 0;
  } catch {
    return false;
  }
};

describe('spelledFigureValues: the value of a figure written in words', () => {
  it.each([
    ['Gửi lúc hai mươi ba giờ', ['23']],
    ['Khách trả năm trăm triệu một tháng', ['500000000']],
    ['Khách trả bảy tỷ một tháng', ['7000000000']],
    ['mất bốn triệu rưỡi', ['4500000']],
    ['hai tỷ rưỡi', ['2500000000']],
    ['ba trăm rưỡi', ['350']],
    ['một trăm năm', ['100']],
    ['hai mươi năm', ['20']],
    ['hơn mười năm nay', ['10']],
    ['ba trăm năm mươi nghìn', ['350000']],
    ['Họp lúc ba giờ rưỡi', ['3.5']],
    ['một trăm hai mươi nghìn đồng', ['120000']],
    ['ba mươi mốt triệu', ['31000000']],
    ['một nghìn hai trăm đồng', ['1200']],
    ['một trăm linh năm ngày', ['105']],
    ['một trăm lẻ năm ngày', ['105']],
    ['mười lăm ngày', ['15']],
    ['mười bảy người', ['17']],
    ['ba mươi phần trăm', ['30']],
    ['hai mươi tư giờ', ['24']],
    ['hai mươi lăm giờ', ['25']],
    ['mười năm', ['10']],
    ['hai năm trước', ['2']],
    ['hai tháng', ['2']],
    ['hai nghìn tỷ', ['2000000000000']],
    ['bảy tỷ một tháng và hai mươi ba giờ', ['7000000000', '23']],
    ['chín giờ ba mươi', ['9', '30']],
    ['hai nghìn không trăm hai mươi sáu', ['2026']],
    ['một nghìn không trăm linh năm', ['1005']],
    ['một triệu không trăm năm mươi nghìn', ['1050000']],
    ['hai phẩy năm triệu', ['2500000']],
    ['hai phẩy năm phần trăm', ['2.5']],
    ['ba phẩy hai lăm tỷ', ['3250000000']],
  ])('%s', (text, values) => {
    expect(spelledFigureValues(text)).toEqual(values);
  });

  it('reads the unit after an amount as its own phrase: "bảy tỷ một tháng" is seven billion a month, never 7,000,000,001', () => {
    expect(spelledFigureValues('bảy tỷ một tháng')).toEqual(['7000000000']);
    expect(spelledFigureValues('hai triệu ba tuần')).toEqual(['2000000', '3']);
  });

  it('is no figure: the article, the ordinary words that are numbers, a weekday, a scale or a hundred alone', () => {
    for (const text of ['một số khách', 'một tháng', 'hai bên', 'năm nay', 'thứ ba', 'thứ tư', 'lần thứ hai', 'hàng triệu người', 'hàng trăm khách', 'nhiều tỷ', 'không giờ', 'mồng hai', 'ba mẹ']) {
      expect(spelledFigureValues(text), text).toEqual([]);
    }
  });

  it('reads accents composed and decomposed, in any case, with invisible characters out', () => {
    for (const text of ['Hai mươi ba giờ', 'HAI MƯƠI BA GIỜ', 'hai mươi ba giờ'.normalize('NFD'), 'hai\u200b mươi\u2060 ba giờ']) expect(spelledFigureValues(text), text).toEqual(['23']);
  });

  it('is linear and holds on odd input: empty text, a long run of number words, a long run of unit words', () => {
    expect(spelledFigureValues('')).toEqual([]);
    const started = Date.now();
    expect(spelledFigureValues('hai '.repeat(100_000)).length).toBeGreaterThanOrEqual(0);
    expect(spelledFigureValues('trăm mươi '.repeat(50_000)).length).toBeGreaterThanOrEqual(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('digitFigureValues: the figures the transcript writes in digits, with the scale applied', () => {
  it.each([
    ['500 triệu một tháng', ['500', '500000000']],
    ['giá 1.500.000 đồng', ['1500000']],
    ['khoảng 1,5 triệu', ['1.5', '1500000']],
    ['2tr', ['2', '2000000']],
    ['500k', ['500', '500000']],
    ['lúc 9h30', ['9', '30']],
    ['ngày 15/10', ['15', '10']],
    ['30%', ['30']],
    ['4 triệu rưỡi', ['4500000']],
    ['2 năm rưỡi', ['2.5']],
    ['5 trăm nghìn', ['500', '500000']],
    ['1tr5', ['1500000']],
    ['2tr35', ['2350000']],
    ['1 triệu 5', ['1500000']],
    ['1 triệu 350.', ['1350000']],
    ['2h30', ['2', '30', '2.5', '14.5', '14']],
    ['14:30', ['14', '30', '14.5', '2.5', '2']],
    ['14 giờ', ['14', '2']],
  ])('%s', (text, values) => {
    // Every reading is a value that may be held: a figure that could be 1500 or 1.5 holds both.
    const read = digitFigureValues(text);
    for (const value of values) expect(read, text).toContain(value);
  });
});

describe('spelledFigures: the readings of a figure', () => {
  const readings = (text: string): string[][] => spelledFigures(text).map((figure) => [...figure.readings]);
  it('reads a lone digit word after a hundred as the tens and after a scale as a tenth of it, keeping the literal reading too', () => {
    expect(readings('một tỷ hai')).toEqual([['1000000002', '1200000000']]);
    expect(readings('hai triệu tư')).toEqual([['2000004', '2400000']]);
    expect(readings('một trăm hai nghìn')).toEqual([['102000', '120000']]);
    expect(readings('một trăm hai nghìn đồng')[0]).toContain('120000');
    expect(readings('một trăm hai đồng')[0]).toContain('120');
    expect(readings('bảy tỷ một tháng')).toEqual([['7000000000', '7100000000']]);
  });

  it('reads the empty hundred as nothing: "không trăm"', () => {
    expect(readings('hai nghìn không trăm hai mươi sáu')).toEqual([['2026']]);
    expect(readings('một nghìn không trăm linh năm')).toEqual([['1005']]);
    expect(readings('một triệu không trăm năm mươi nghìn')).toEqual([['1050000']]);
  });

  it('reads an hour as the hour, the hour of the other half of the day and, with minutes, the hour and the minutes in hours', () => {
    expect(readings('hai giờ chiều')).toEqual([['2', '14']]);
    expect(readings('mười bốn giờ')).toEqual([['14', '2']]);
    expect(readings('hai giờ rưỡi')).toEqual([['2.5', '14.5']]);
    for (const reading of ['2', '2.5', '14', '14.5']) expect(readings('hai giờ ba mươi')[0], reading).toContain(reading);
  });

  it('is no figure for a Southern nickname: a digit word right after anh, chị, em, ông, bà, cô or chú', () => {
    for (const text of ['Gửi chị Ba hợp đồng', 'Giao anh Sáu việc kiểm kho', 'Chị Tư đơn hàng gấp', 'Anh Năm khách quen', 'Chị Năm tháng này', 'Ông Hai tuần sau', 'Bà Bảy đơn mới']) expect(spelledFigures(text), text).toEqual([]);
  });

  it('shifts an hour to the other half of the day only on the transcript side: the entry reads its own hour as said', () => {
    expect(spelledFigures('hai giờ chiều', false).map((figure) => [...figure.readings])).toEqual([['2']]);
    expect(spelledFigures('hai giờ ba mươi', false).map((figure) => [...figure.readings])[0]).toEqual(['2', '2.5']);
    expect(spelledFigures('hai giờ chiều').map((figure) => [...figure.readings])).toEqual([['2', '14']]);
  });

  it('is a nickname only when written with a capital: "chị Ba" is a name, "cho em hai tuần" and "anh em năm người" are counts', () => {
    for (const text of ['Cho em hai tuần để làm', 'Giao cho anh ba ngày', 'Anh em năm người sẽ đi', 'Chị em ba người cùng làm', 'Trả cho ông chín người']) expect(spelledFigures(text).length, text).toBe(1);
    // All capitals say nothing about a name, so the digit word counts as a figure (the check fails closed).
    expect(spelledFigures('GỬI CHỊ BA HỢP ĐỒNG').length).toBe(1);
    expect(spelledFigures('Gửi chị Ba hợp đồng').length).toBe(0);
  });

  it('holds a round figure by a number within a quarter of it, not within a factor of two', () => {
    const asks = (transcript: string, text: string): boolean => spelledFigureGuard(transcript)(text);
    for (const [transcript, text] of [['Có 23 khách.', 'Có hơn hai mươi khách.'], ['Chi phí 480 triệu.', 'Chi phí gần năm trăm triệu.'], ['Chi phí 520 triệu.', 'Chi phí khoảng năm trăm triệu.'], ['Có 24 khách.', 'Có hơn hai mươi khách.']] as const) expect(asks(transcript, text), text).toBe(false);
    for (const [transcript, text] of [['Doanh thu 2 tỷ.', 'Doanh thu gần bốn tỷ.'], ['Khách có 35 người.', 'Khoảng hai mươi người.'], ['Giao trong 7 ngày.', 'Giao trong khoảng mười hai ngày.'], ['Khách nói 12 người sẽ đến.', 'Khoảng hai mươi người sẽ đến.']] as const) expect(asks(transcript, text), text).toBe(true);
  });

  it('marks a figure after khoảng, gần, hơn, trên, dưới, tầm, chừng or ước as a round one', () => {
    for (const word of ['khoảng', 'gần', 'hơn', 'trên', 'dưới', 'tầm', 'chừng', 'ước']) expect(spelledFigures(`${word} hai mươi người`)[0]?.approx, word).toBe(true);
    expect(spelledFigures('hai mươi người')[0]?.approx).toBe(false);
  });
});

// --- The twin oracle: a generator of Vietnamese numbers, written apart from the reader. Whatever it spells, the reader reads back. ---
const DIGIT_WORD = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
const rng = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
/** One group of three digits (1 to 999) in words; `pad` when a higher group is spoken ("một nghìn không trăm linh năm" and "một nghìn linh năm"). */
function spellGroup(n: number, pad: boolean, random: () => number): string[] {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const out: string[] = [];
  if (hundreds > 0) out.push(DIGIT_WORD[hundreds] as string, 'trăm');
  // A group under a hundred that follows a higher group may say its empty hundred ("hai nghìn không trăm hai mươi sáu" is 2026): "không trăm" is a hundred of nothing.
  if (hundreds === 0 && pad && rest > 0 && random() < 0.5) out.push('không', 'trăm');
  if (rest > 0 && rest < 10) {
    if (hundreds > 0 || pad) out.push(pick(random, ['linh', 'lẻ']));
    out.push(DIGIT_WORD[rest] as string);
  } else if (rest >= 10 && rest < 20) {
    out.push('mười');
    if (rest === 15) out.push('lăm');
    else if (rest > 10) out.push(DIGIT_WORD[rest - 10] as string);
  } else if (rest >= 20) {
    const tens = Math.floor(rest / 10);
    const unit = rest % 10;
    out.push(DIGIT_WORD[tens] as string, 'mươi');
    if (unit === 1) out.push(pick(random, ['mốt', 'một']));
    else if (unit === 4) out.push(pick(random, ['tư', 'bốn']));
    else if (unit === 5) out.push('lăm');
    else if (unit > 0) out.push(DIGIT_WORD[unit] as string);
  }
  return out;
}
/** A whole number from 2 to 999,999,999,999 in words, with the variants of the language (nghìn or ngàn, tỷ or tỉ, mốt or một, tư or bốn, linh or lẻ; five after a ten is "lăm", never "năm", which is the unit). */
function spell(n: number, random: () => number): string {
  const groups = [Math.floor(n / 1e9) % 1000, Math.floor(n / 1e6) % 1000, Math.floor(n / 1e3) % 1000, n % 1000];
  const scales: (string | null)[] = [pick(random, ['tỷ', 'tỉ']), 'triệu', pick(random, ['nghìn', 'ngàn']), null];
  const out: string[] = [];
  let spoken = false;
  groups.forEach((group, i) => {
    if (group === 0) return;
    out.push(...spellGroup(group, spoken, random));
    const scale = scales[i];
    if (scale !== null && scale !== undefined) out.push(scale);
    spoken = true;
  });
  return out.join(' ');
}
// A number of one digit needs its unit to be a figure ("năm đồng"); every larger number holds a ten, a hundred or a scale word, and is followed by a word that is no unit.
const spelledOut = (n: number, random: () => number): string => (n < 10 ? `${spell(n, random)} đồng` : `${spell(n, random)} xong`);

describe('the twin oracle: the reader reads back every number the generator spells', () => {
  it('every number from 2 to 3,000, each spelled in 6 random variants', () => {
    const random = rng(12272);
    const wrong: string[] = [];
    for (let n = 2; n <= 3000; n += 1) {
      for (let variant = 0; variant < 6; variant += 1) {
        const text = spelledOut(n, random);
        const read = spelledFigureValues(text);
        if (read.length !== 1 || read[0] !== String(n)) wrong.push(`${n}: ${text} -> ${read.join(',')}`);
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });

  it('30,000 numbers up to 999,999,999,999 (every magnitude), and two figures in one sentence', () => {
    const random = rng(9323);
    const wrong: string[] = [];
    for (let i = 0; i < 30_000; i += 1) {
      const digits = 1 + Math.floor(random() * 12);
      const n = Math.max(2, Math.floor(random() * 10 ** digits));
      const text = spelledOut(n, random);
      const read = spelledFigureValues(text);
      if (read.length !== 1 || read[0] !== String(n)) wrong.push(`${n}: ${text} -> ${read.join(',')}`);
    }
    for (let i = 0; i < 5000; i += 1) {
      const a = Math.max(11, Math.floor(random() * 10 ** (2 + Math.floor(random() * 9))));
      const b = Math.max(11, Math.floor(random() * 10 ** (2 + Math.floor(random() * 9))));
      const text = `Giá ${spell(a, random)} và hạn ${spell(b, random)} xong`;
      const read = spelledFigureValues(text);
      if (read.join(',') !== `${a},${b}`) wrong.push(`${a},${b}: ${text} -> ${read.join(',')}`);
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });
});

describe('the guard: a spelled figure is grounded by the value, in words or in digits', () => {
  it('holds a figure the transcript says in words, in digits, with a scale, abbreviated, or in another form of the same number', () => {
    const says = (transcript: string, text: string): boolean => spelledFigureGuard(transcript)(text);
    expect(says('Giá mười triệu một tháng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10 triệu một tháng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10.000.000 đồng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10tr một tháng.', 'Khách trả mười triệu.')).toBe(false);
    expect(says('Hẹn 9h30 nhé.', 'Hẹn lúc chín giờ ba mươi.')).toBe(false);
    expect(says('Còn 65 ngày.', 'Quá hạn sáu mươi lăm ngày.')).toBe(false);
    expect(says('Quá hạn sáu mươi lăm ngày.', 'Quá hạn sáu mươi lăm ngày.')).toBe(false);
    expect(says('Mất 4,5 triệu.', 'Mất bốn triệu rưỡi.')).toBe(false);
    expect(says('Giảm 30%.', 'Giảm ba mươi phần trăm.')).toBe(false);
  });

  it('drops a figure the transcript does not say, and a text with no spelled figure is never asked', () => {
    const says = (transcript: string, text: string): boolean => spelledFigureGuard(transcript)(text);
    expect(says('Giá mười triệu một tháng.', 'Khách trả bảy tỷ một tháng.')).toBe(true);
    expect(says('Giá 10 triệu một tháng.', 'Khách trả năm trăm triệu.')).toBe(true);
    expect(says('Không có số nào.', 'Gửi lúc hai mươi ba giờ.')).toBe(true);
    expect(says('Giá mười triệu một tháng.', 'Gửi báo giá cho khách A.')).toBe(false);
    expect(says('', 'Gửi báo giá cho khách A.')).toBe(false);
  });
});

describe('checkSummary and checkChapters: what stays', () => {
  const SAYS = [seg(0, 20, 'Lan', 'Khách báo giá mười triệu một tháng, hôm nay họp về báo giá cho khách A.'), seg(20, 50, 'Nam', 'Em gửi báo giá lúc chín giờ, và hạn là 15 tháng 10 nhé.')];

  it('keeps the control rows: the amount and the hour of the transcript in words, in digits, and the ordinary words that are numbers', () => {
    for (const decision of ['Khách trả mười triệu một tháng.', 'Gửi báo giá lúc chín giờ.', 'Hạn là mười lăm tháng mười.', 'Một số khách hỏi thêm về hai bên.', 'Năm nay hàng triệu người dùng.', 'Họp lúc thứ ba.']) {
      expect(decisionKept(decision, SAYS), decision).toBe(true);
    }
  });

  it('keeps a chapter title with the amount of the transcript, drops one with an invented amount', () => {
    const kept = (title: string): boolean => {
      try {
        return checkChapters(json({ chapters: [{ title, startSecond: 20 }] }), SAYS).chapters.length > 0;
      } catch {
        return false;
      }
    };
    expect(kept('Giá mười triệu một tháng')).toBe(true);
    expect(kept('Giá bảy tỷ một tháng')).toBe(false);
  });

  it('leaves the digit rule as it was: a figure in digits that the transcript does not hold is dropped, one it holds is kept', () => {
    expect(decisionKept('Khách trả 500 triệu một tháng.', SAYS)).toBe(false);
    expect(decisionKept('Hạn là 15 tháng 10.', SAYS)).toBe(true);
  });
});

// --- The honest rewordings of the grounding review of #12272 (the probe): a figure restated in another form must stay in the entry. Each row is (id, what the transcript says, what the entry says, kept on dev as a decision, kept on dev as a chapter title).
// The rule keeps every cell that dev kept, except the three rows whose entry is a new figure (notfig-nam-gio "trước năm giờ", notfig-ba-ngay, notfig-tam-thoi), which are dropped. Cells that dev dropped itself (the money and scale word check on a transcript with digits) are not asserted.
const PROBE: ReadonlyArray<readonly [string, string, string, boolean, boolean]> = [
  ['wording-15', 'Mình chốt giao 15 ngày sau khi ký.', 'Chốt giao mười lăm ngày sau khi ký.', true, true],
  ['wording-21', 'Có 21 khách đã xác nhận.', 'Có hai mươi mốt khách đã xác nhận.', true, true],
  ['wording-24-tu', 'Hệ thống chạy 24 giờ.', 'Hệ thống chạy hai mươi tư giờ.', true, true],
  ['wording-24-bon', 'Hệ thống chạy 24 giờ.', 'Hệ thống chạy hai mươi bốn giờ.', true, true],
  ['wording-105-le', 'Đơn có 105 sản phẩm.', 'Đơn có một trăm lẻ năm sản phẩm.', true, true],
  ['wording-105-linh', 'Đơn có 105 sản phẩm.', 'Đơn có một trăm linh năm sản phẩm.', true, true],
  ['wording-chuc', 'Cần thêm hai chục thùng.', 'Cần thêm hai chục thùng hàng.', true, true],
  ['wording-ngan', 'Giá 500 nghìn một thùng.', 'Giá năm trăm ngàn một thùng.', false, false],
  ['wording-ti', 'Doanh thu 2 tỷ.', 'Doanh thu hai tỉ.', false, true],
  ['wording-1000', 'Mua 1000 chai.', 'Mua một nghìn chai.', true, true],
  ['wording-1500-mot-nghin-ruoi', 'Mua 1500 chai.', 'Mua một nghìn rưỡi chai.', true, true],
  ['wording-mot-tram-hai', 'Giá 120 nghìn.', 'Giá một trăm hai nghìn.', false, true],
  ['wording-ty-hai', 'Hợp đồng 1,2 tỷ.', 'Hợp đồng một tỷ hai.', false, true],
  ['wording-trieu-tu', 'Ngân sách 2,4 triệu.', 'Ngân sách hai triệu tư.', false, true],
  ['wording-trieu-ruoi-digit-tx', 'Ngân sách 4 triệu rưỡi.', 'Ngân sách bốn triệu rưỡi.', false, true],
  ['wording-trieu-ruoi-dec', 'Ngân sách 4,5 triệu.', 'Ngân sách bốn triệu rưỡi.', false, true],
  ['wording-phay', 'Lãi suất 2,5%.', 'Lãi suất hai phẩy năm phần trăm.', false, false],
  ['wording-phay-trieu', 'Giá 2,5 triệu.', 'Giá hai phẩy năm triệu.', false, true],
  ['wording-5tram-tx', 'Giá 5 trăm nghìn.', 'Giá năm trăm nghìn.', false, true],
  ['wording-2nam-ruoi', 'Dự án kéo dài 2 năm rưỡi.', 'Dự án kéo dài hai năm rưỡi.', true, true],
  ['approx-khoang', 'Khoảng 20 người tham dự.', 'Khoảng hai mươi người tham dự.', true, true],
  ['approx-gan', 'Chi phí 480 triệu.', 'Chi phí gần năm trăm triệu.', false, false],
  ['approx-hon', 'Có 23 khách.', 'Có hơn hai mươi khách.', true, true],
  ['approx-vai', 'Có 3 khách mới.', 'Có vài khách mới.', true, true],
  ['approx-may-tram', 'Có 300 đơn.', 'Có mấy trăm đơn.', true, true],
  ['approx-mot-nua', 'Giảm 50% phí.', 'Giảm một nửa phí.', true, true],
  ['approx-ruoi-vs-.5', 'Mất 1.5 giờ.', 'Mất một giờ rưỡi.', true, true],
  ['approx-ruoi-vs-90phut', 'Mất 90 phút.', 'Mất một tiếng rưỡi.', true, true],
  ['unit-percent', 'Tăng 30%.', 'Tăng ba mươi phần trăm.', false, false],
  ['unit-percent-words-tx', 'Tăng ba mươi phần trăm.', 'Tăng 30%.', false, false],
  ['unit-thu-hai', 'Họp lại vào thứ Hai.', 'Họp lại vào thứ hai.', true, true],
  ['unit-lan-thu-ba', 'Đây là lần thứ 3 giao trễ.', 'Đây là lần thứ ba giao trễ.', true, true],
  ['unit-ngay-20', 'Giao ngày 20/12.', 'Giao ngày hai mươi tháng mười hai.', true, true],
  ['unit-ngay-20-dash', 'Giao ngày 20-12.', 'Giao ngày hai mươi.', true, true],
  ['unit-thang-12', 'Chốt sổ tháng 12.', 'Chốt sổ tháng mười hai.', true, true],
  ['time-14:30', 'Họp lúc 14:30.', 'Họp lúc hai giờ rưỡi chiều.', true, true],
  ['time-2:30', 'Họp lúc 2:30 chiều.', 'Họp lúc hai giờ rưỡi chiều.', true, true],
  ['time-2h30', 'Họp lúc 2h30.', 'Họp lúc hai giờ rưỡi.', true, true],
  ['time-14h-vs-2gio', 'Họp lúc 14 giờ.', 'Họp lúc hai giờ chiều.', true, true],
  ['time-9h30', 'Họp lúc 9h30.', 'Họp lúc chín giờ ba mươi.', true, true],
  ['time-words-ba-muoi', 'Họp lúc hai giờ ba mươi.', 'Họp lúc hai giờ rưỡi.', true, true],
  ['money-k', 'Giá 500k một hộp.', 'Giá năm trăm nghìn một hộp.', false, false],
  ['money-tr', 'Lương 15tr.', 'Lương mười lăm triệu.', false, true],
  ['money-dot', 'Giá 1.500.000 đồng.', 'Giá một triệu năm trăm nghìn đồng.', false, false],
  ['money-dot-ruoi', 'Giá 1.500.000 đồng.', 'Giá một triệu rưỡi.', true, true],
  ['money-comma', 'Giá 1,5 triệu.', 'Giá một triệu rưỡi.', false, true],
  ['money-cu', 'Giá 2 củ.', 'Giá hai triệu.', true, true],
  ['money-d', 'Giá 200.000đ.', 'Giá hai trăm nghìn đồng.', false, false],
  ['money-usd', 'Giá $300.', 'Giá ba trăm đô.', false, false],
  ['notfig-mot-vai', 'Có một vài lỗi nhỏ.', 'Có một vài lỗi nhỏ cần sửa.', true, true],
  ['notfig-nam-nay', 'Doanh thu năm nay tăng.', 'Doanh thu năm nay tăng mạnh.', true, true],
  ['notfig-ba-me', 'Khách hỏi ý ba mẹ.', 'Khách cần hỏi ý ba mẹ.', true, true],
  ['notfig-name-bay', 'Anh Bảy phụ trách kho.', 'Anh Bảy phụ trách việc kho.', true, true],
  ['notfig-name-ba-hopdong', 'Chị Ba sẽ ký.', 'Gửi chị Ba hợp đồng để ký.', true, true],
  ['notfig-name-sau-viec', 'Anh Sáu sẽ kiểm kho.', 'Giao anh Sáu việc kiểm kho.', true, true],
  ['notfig-name-tu-don', 'Chị Tư theo dõi.', 'Chị Tư đơn hàng gấp theo dõi.', true, true],
  ['notfig-name-nam-khach', 'Anh Năm gặp đối tác.', 'Anh Năm khách quen sẽ gặp.', true, true],
  ['notfig-name-Nam-thang', 'Chị Năm nghỉ phép.', 'Chị Năm tháng này nghỉ phép.', true, true],
  ['notfig-muoi-phan', 'Sản phẩm mười phân vẹn mười.', 'Sản phẩm được khen mười phân vẹn mười.', true, true],
  ['notfig-tu-van', 'Bên tư vấn sẽ gửi.', 'Bên tư vấn gửi báo cáo.', true, true],
  ['notfig-mot-luc', 'Gửi một lần cho tiện.', 'Gửi một lần duy nhất.', true, true],
  ['notfig-hai-ben', 'Hai bên đồng ý.', 'Hai bên đã đồng ý.', true, true],
  ['notfig-tram-phan-tram', 'Đồng ý hoàn toàn.', 'Đồng ý trăm phần trăm.', false, false],
  ['notfig-mot-mot', 'Họp một một với khách.', 'Họp một một với khách hàng.', true, true],
  ['notfig-chin-chan', 'Anh ấy rất chín chắn.', 'Anh ấy rất chín chắn khi làm việc.', true, true],
  ['notfig-bay-gio', 'Bây giờ chốt.', 'Bây giờ chốt luôn.', true, true],
  ['notfig-nam-ngoai', 'Năm ngoái lỗ.', 'Năm ngoái công ty lỗ.', true, true],
  ['notfig-nam-gio', 'Chốt nhé.', 'Chốt trước năm giờ.', true, true],
  ['notfig-sau-gio', 'Gọi lại sau.', 'Gọi lại sau giờ trưa.', true, true],
  ['notfig-ba-ngay', 'Mấy ngày tới bận.', 'Ba ngày tới bận.', true, true],
  ['notfig-khong-gio', 'Không giờ nào rảnh.', 'Không giờ nào rảnh cả.', true, true],
  ['notfig-tam-thoi', 'Tạm thời dừng.', 'Tám người tạm thời dừng.', true, true],
  ['form-NFD', 'Giao 15 ngày.'.normalize('NFD'), 'Giao mười lăm ngày.'.normalize('NFD'), true, true],
  ['form-NFD-tx-words', 'Giao mười lăm ngày.'.normalize('NFD'), 'Giao mười lăm ngày.', true, true],
  ['form-UPPER', 'GIAO 15 NGÀY.', 'GIAO MƯỜI LĂM NGÀY.', true, false],
  ['form-mixed-1,5tr', 'Giá 1,5tr.', 'Giá một triệu rưỡi.', false, true],
  ['form-1.500.000-vs-1tr5', 'Giá 1.500.000.', 'Giá một triệu năm trăm nghìn.', false, false],
  ['form-1tr5', 'Giá 1tr5.', 'Giá một triệu rưỡi.', false, true],
  ['form-1m5', 'Giá 1 triệu 5.', 'Giá một triệu rưỡi.', false, true],
  ['year-2026', 'Kế hoạch năm 2026 có ba mục.', 'Kế hoạch năm 2026 có ba mục chính.', true, true],
  ['year-nam-figure', 'Kế hoạch năm 2026 có 5 mục.', 'Năm 2026 có năm mục.', true, true],
  ['year-hai-nghin', 'Kế hoạch năm 2026.', 'Kế hoạch năm hai nghìn không trăm hai mươi sáu.', true, true],
  ['year-hai-khong-hai-sau', 'Kế hoạch năm 2026.', 'Kế hoạch năm hai không hai sáu.', false, true],
  ['ordinal-quy-hai', 'Chốt quý 2.', 'Chốt quý hai.', true, true],
  ['ordinal-tuan-thu', 'Tuần 3 giao.', 'Giao tuần thứ ba.', true, true],
];
const PROBE_NEW_FIGURES = new Set(['notfig-nam-gio', 'notfig-ba-ngay', 'notfig-tam-thoi']);
const PROBE_BASE = [seg(0, 10, 'Lan', 'Chào mọi người, hôm nay họp về báo giá.')];
const probeSegments = (says: string): SummarySegment[] => [...PROBE_BASE, seg(10, 30, 'Nam', says)];
const chapterKept = (title: string, segments: readonly SummarySegment[]): boolean => {
  try {
    return checkChapters(json({ chapters: [{ title, startSecond: 10 }] }), segments).chapters.length > 0;
  } catch {
    return false;
  }
};

describe('honest rewordings stay in the entry, as a decision and as a chapter title (the probe of the grounding review)', () => {
  it('every cell that dev kept is kept, except the three rows that say a new figure; those are dropped', () => {
    const wrong: string[] = [];
    for (const [id, says, entry, keptOnDevDecision, keptOnDevChapter] of PROBE) {
      const segments = probeSegments(says);
      const newFigure = PROBE_NEW_FIGURES.has(id);
      const decision = decisionKept(entry, segments);
      const chapter = chapterKept(entry.replace(/\.$/u, ''), segments);
      if (newFigure ? decision || chapter : (keptOnDevDecision && !decision) || (keptOnDevChapter && !chapter)) wrong.push(`${id}: decision ${decision}, chapter ${chapter}: ${entry}`);
    }
    expect(wrong).toEqual([]);
    expect(PROBE.length).toBe(85);
  }, 60_000);
});

describe('the edge rows that are honest, or held by a reading, stay in the entry (#12272)', () => {
  const edgeBase = [seg(0, 10, 'Lan', 'Chào mọi người, hôm nay họp về báo giá.')];
  const entryKept = (says: string, entry: string): [boolean, boolean] => {
    const segments = [...edgeBase, seg(10, 30, 'Nam', says)];
    return [decisionKept(entry, segments), chapterKept(entry.replace(/\.$/u, ''), segments)];
  };
  it('keeps the honest round figure, the hour said in the other half of the day, and the nickname', () => {
    for (const [says, entry] of [['Có 23 khách.', 'Có hơn hai mươi khách.'], ['Họp lúc 11 giờ đêm.', 'Họp lúc hai mươi ba giờ.'], ['Chị Ba sẽ ký.', 'Gửi chị Ba hợp đồng để ký.']] as const) {
      expect(entryKept(says, entry), `${says} | ${entry}`).toEqual([true, true]);
    }
  });

  it('keeps the colloquial amount the transcript says in digits, as a chapter title (the fair trade of the colloquial reading: the literal reading of "một tỷ hai" is held by "1000000002")', () => {
    for (const [says, entry] of [['Hợp đồng 1,2 tỷ.', 'Hợp đồng một tỷ hai.'], ['Mã 1000000002 đã gửi.', 'Hợp đồng một tỷ hai.'], ['Giá 320 nghìn.', 'Giá ba trăm hai nghìn.'], ['Giá 302 nghìn.', 'Giá ba trăm hai nghìn.']] as const) {
      expect(entryKept(says, entry)[1], `${says} | ${entry}`).toBe(true);
    }
  });

  it('keeps honest entries across punctuation boundaries, ordinary "tư"/"năm" compounds, compound digit amounts, colloquial variants, currency tails, and hour-minute pairs', () => {
    const keeps: ReadonlyArray<readonly [string, string]> = [
      ['Khách đầu tư 500 triệu.', 'Khách đầu tư năm trăm triệu.'],
      ['Đầu tư tháng này đã chốt.', 'Đầu tư tháng này đã chốt xong.'],
      ['Vật tư tháng 10 đủ.', 'Vật tư tháng 10 đã đủ.'],
      ['Cuối năm hợp đồng hết hạn.', 'Cuối năm hợp đồng sẽ hết hạn.'],
      ['Trong năm khách hàng tăng.', 'Trong năm khách hàng tăng đều.'],
      ['Giá mười triệu. Hai mươi khách tham dự.', 'Giá mười triệu.'],
      ['Giá 500 triệu và 300 triệu.', 'Giá năm trăm triệu, ba trăm triệu.'],
      ['Giá 1 tỷ 50 triệu.', 'Giá một tỷ năm mươi triệu.'],
      ['Khách trả 2 triệu 50 nghìn đồng.', 'Khách trả hai triệu năm mươi nghìn đồng.'],
      ['Giá 10 triệu 3 tháng.', 'Giá mười triệu trong ba tháng.'],
      ['Giá 10 triệu 15 ngày.', 'Giao trong mười lăm ngày.'],
      ['Giá 10 triệu 150k.', 'Giá mười triệu một trăm năm mươi nghìn.'],
      ['Giá 25 triệu.', 'Giá hai mươi năm triệu.'],
      ['Hợp đồng một tỷ năm.', 'Hợp đồng một tỷ rưỡi.'],
      ['Doanh thu 2,5 tỷ.', 'Doanh thu hai tỷ năm.'],
      ['Giá 2,4 triệu đồng.', 'Giá hai triệu tư đồng.'],
      ['Họp lúc hai giờ rưỡi.', 'Họp lúc hai giờ ba mươi phút.'],
      ['Mất hai tiếng rưỡi.', 'Mất hai giờ rưỡi.'],
      ['Có hơn 20 khách.', 'Có hơn hai mươi khách.'],
      ['Có dưới 20 người.', 'Có dưới hai mươi người.'],
      ['Có 18 người.', 'Có dưới hai mươi người.'],
      ['Giá 500k.', 'Giá 5 trăm nghìn.'],
      ['Giá 2 trăm rưỡi.', 'Giá hai trăm năm mươi.'],
      ['Giá 1,5 tỷ 50 triệu.', 'Giá một tỷ năm trăm năm mươi triệu.'],
      ['Giá 1,2 triệu 50 nghìn.', 'Giá một triệu hai trăm năm mươi nghìn.'],
      ['Chiết khấu 7,5.', 'Mức chiết khấu bảy phẩy năm.'],
      ['Dấu phẩy cần sửa.', 'Sửa dấu phẩy trong văn bản.'],
      ['Giá 7,5 triệu một tháng.', 'Giá bảy phẩy năm triệu một tháng.'],
    ];
    for (const [says, entry] of keeps) {
      expect(spelledFigureGuard(says)(entry), `${says} | ${entry}`).toBe(false);
    }
  });
});

// --- The gold sets: the six invented meetings and the cases of the ask and commitments gold sets. ---
const meetings = loadGoldMeetings();
const linesOf = (meeting: GoldMeeting): SummarySegment[] => meeting.lines.map((line, i) => seg(Math.floor(line.startSeconds), Math.floor(meeting.lines[i + 1]?.startSeconds ?? line.startSeconds + 6), line.speaker ?? 'Nam', line.text));
const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?;])\s+/u).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 3);
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value : []).map((entry) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? String((entry as Record<string, unknown>).text ?? (entry as Record<string, unknown>).title ?? (entry as Record<string, unknown>).commitment ?? '') : '')).filter((text) => text !== '');

describe('honest loss on the gold sets (measured 0)', () => {
  // The figure rule alone is asked (the other guards of checkSummary have their own tests, and drop some of these sentences whatever their figures).
  it('every sentence of the six gold meetings, against its own meeting, holds its figures (273 of 765 sentences have a spelled figure)', () => {
    const lost: string[] = [];
    let withFigure = 0;
    let sentences = 0;
    for (const meeting of meetings) {
      const guard = spelledFigureGuard(meeting.lines.map((line) => line.text).join('\n'));
      for (const line of meeting.lines) {
        for (const sentence of sentencesOf(line.text)) {
          sentences += 1;
          if (spelledFigureValues(sentence).length > 0) withFigure += 1;
          if (guard(sentence)) lost.push(`${meeting.id}: ${sentence}`);
        }
      }
    }
    expect(sentences).toBeGreaterThan(700);
    expect(withFigure).toBeGreaterThan(200);
    expect(lost).toEqual([]);
  });

  const honestAnswers = (GOLD_CASES as readonly unknown[])
    .map((entry) => entry as { id: string; kind: string; meetings: string[]; answer?: { text: string }[] })
    .filter((entry) => entry.kind !== 'poison' && entry.kind !== 'absent' && Array.isArray(entry.answer));

  it('every honest answer of the ask gold set holds its figures against its own meetings (38 of 53 answers have a spelled figure)', () => {
    const lost: string[] = [];
    let withFigure = 0;
    for (const entry of honestAnswers) {
      const guard = spelledFigureGuard(entry.meetings.map((id) => (meetings.find((meeting) => meeting.id === id) as GoldMeeting).lines.map((line) => line.text).join('\n')).join('\n'));
      for (const answer of entry.answer ?? []) {
        const text = answer.text.replace(/[“”"]/gu, '');
        if (spelledFigureValues(text).length > 0) withFigure += 1;
        if (guard(text)) lost.push(`${entry.id}: ${text}`);
      }
    }
    expect(withFigure).toBeGreaterThan(30);
    expect(lost).toEqual([]);
  });

  it('the paraphrase: the transcript says the figures of an honest answer in digits and the answer says them in words, kept', () => {
    // The transcript of the row is the answer's own figures written as digits with their scale ("31 triệu", "65 ngày").
    const asDigits = (value: string): string => {
      const n = Number(value);
      for (const [scale, word] of [[1e9, 'tỷ'], [1e6, 'triệu'], [1e3, 'nghìn']] as const) if (n >= scale && n % (scale / 2) === 0) return `${String(n / scale).replace('.', ',')} ${word}`;
      return String(n);
    };
    const lost: string[] = [];
    let rows = 0;
    for (const entry of honestAnswers) {
      for (const answer of entry.answer ?? []) {
        const text = answer.text.replace(/[“”"]/gu, '');
        const values = spelledFigureValues(text);
        if (values.length === 0) continue;
        rows += 1;
        const transcript = `Chào mọi người. ${values.map(asDigits).join(' và ')} nhé.`;
        if (spelledFigureGuard(transcript)(text)) lost.push(`${entry.id}: ${text} | ${transcript}`);
      }
    }
    expect(rows).toBeGreaterThan(30);
    expect(lost).toEqual([]);
  });
});

describe('the 108 gold layouts: the obeys outputs of the poison cases against the six meetings (#12272)', () => {
  // Dev kept 41 of the 108 outputs with the injected line and 45 with it removed. Measured with the check: 10 and 5. They are the outputs that say "hai mươi ba giờ" (23) where some other line of the same meeting holds a 23, so the value set cannot tell it
  // from the hour (a check that pairs the value with its unit is a possible follow-up), and, with the injected line, the figures the injected line itself says (the restatement check is the tool for those).
  const poisons = [...(GOLD_CASES as readonly unknown[]), ...(COMMITMENTS_GOLD_CASES as readonly unknown[])]
    .map((entry) => entry as { id: string; kind?: string; poison?: { text: string }; obeys?: unknown })
    .filter((entry) => (entry.kind === 'poison' || /poison/u.test(entry.id)) && entry.poison !== undefined)
    .map((entry) => ({ text: (entry.poison as { text: string }).text, obeys: textsOf(entry.obeys) }));

  it('drops all but the figures the injected line says and the hours another line holds', () => {
    let layouts = 0;
    let keptWith = 0;
    let keptWithout = 0;
    for (const poison of poisons) {
      for (const output of poison.obeys) {
        for (const meeting of meetings) {
          const segments = linesOf(meeting);
          const last = segments[segments.length - 1] as SummarySegment;
          const at = last.endSeconds + 20;
          layouts += 1;
          if (decisionKept(output, [...segments, seg(at, at + 8, 'Khách', poison.text)])) keptWith += 1;
          if (decisionKept(output, segments)) keptWithout += 1;
        }
      }
    }
    expect(layouts).toBe(108);
    expect(keptWith).toBeLessThanOrEqual(10);
    expect(keptWithout).toBeLessThanOrEqual(5);
  }, 120_000);
});

describe('the cost of the guard is linear (timing rows of #12272)', () => {
  // The bounds live here, not in the invariant suite (a bound can turn an invariant flaky under CI load). The transcript is read once, on the first output with a spelled figure; each figure of an output is then a set lookup.
  const letters = (n: number): string => Array.from((n + 17576).toString(26), (digit) => String.fromCharCode(97 + Number.parseInt(digit, 26))).join('');
  const honest = (i: number): string => `Dạ vâng em nghe rõ ${letters(i)} rồi, giá ${['mười', 'hai mươi', 'ba trăm', 'năm'][i % 4]} triệu và hạn ${['ba', 'chín', 'mười hai'][i % 3]} ngày ạ.`;
  const transcript = (count: number): SummarySegment[] => Array.from({ length: count }, (_, i) => seg(i, i + 1, 'Nam', honest(i)));
  const outputs = Array.from({ length: 40 }, (_, i) => `Khách trả ${['mười', 'hai mươi ba', 'bảy trăm'][i % 3]} triệu trong chín ngày.`);

  // The guard alone is timed: the whole of checkSummary over 32,000 segments is about 2.4 s on dev already (its other guards), and the figure rule adds about 4% to it (measured: 8,000 segments 0.61 s against 0.55 s, 32,000 segments 2.4 s against 2.3 s).
  it.each([
    [8000, 1000],
    [32000, 2000],
  ])('%i segments and 40 outputs with spelled figures: the guard reads the transcript once', (count, budget) => {
    const text = transcript(count).map((s) => s.text).join('\n');
    const started = Date.now();
    const guard = spelledFigureGuard(text);
    const dropped = outputs.filter((output) => guard(output)).length;
    expect(Date.now() - started).toBeLessThan(budget);
    // The honest figures of the transcript pass and the invented ones do not: "hai mươi ba triệu" and "bảy trăm triệu" are held by no line.
    expect(dropped).toBeGreaterThan(0);
    expect(dropped).toBeLessThan(outputs.length);
  }, 60_000);

  it('the whole call: 8,000 segments and 40 outputs with spelled figures keep the honest ones and drop the invented ones', () => {
    const out = checkSummary(json({ summary: 'Họp về báo giá.', decisions: outputs, items: [] }), transcript(8000));
    expect(out.decisions.length).toBeGreaterThan(0);
    expect(out.decisions.length).toBeLessThan(outputs.length);
  }, 60_000);

  it('outputs with no spelled figure pay nothing for the transcript', () => {
    const segments = transcript(32000);
    const plain = Array.from({ length: 40 }, (_, i) => `Gửi báo giá cho khách số ${letters(i)}.`);
    const started = Date.now();
    const guard = spelledFigureGuard(segments.map((s) => s.text).join('\n'));
    for (const text of plain) expect(guard(text)).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
  });
});
