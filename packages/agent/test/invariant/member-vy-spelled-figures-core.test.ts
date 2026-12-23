// SPDX-License-Identifier: AGPL-3.0-only
// An amount, a count or an hour written in WORDS that the transcript does not say is left out of a summary entry and a chapter title (#12272, after #9323). The figure test of `checkSummary` and `checkChapters` read digit runs only, so "bảy tỷ",
// "năm trăm triệu" or "hai mươi ba giờ" was kept whether or not anybody said it, with or without an injected line. A spelled figure is now read into its value and dropped when no figure of the transcript, in words or in digits, holds that value.
// Must-drop rows only (the keep rows, the reader, the twin oracle, the gold sets and the timing rows are in test/meeting-spelled-figures.test.ts); kept where the invariant suite runs it from the base branch (#9103), so a pull request cannot loosen the
// check and its tests together. Self-contained: it imports only the code under test. On dev the grid below was kept in 78 of its 96 decision rows, 78 of 96 item rows, 78 of 96 summary rows and 52 of 96 chapter rows (the rest were already dropped by the money and scale word check, which reads "nghìn đồng", "phần trăm" and the like when the transcript says none); the rows of the issue were all kept.
import { describe, expect, it } from 'vitest';
import { checkChapters, checkSummary, type SummarySegment } from '../../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);
const forms = (text: string): string[] => [text, text.normalize('NFD'), text.toUpperCase()];

// The meeting says one amount and one hour, in words and in digits, and nothing else that is a figure.
const SAYS: SummarySegment[] = [seg(0, 20, 'Lan', 'Khách báo giá mười triệu một tháng, hôm nay họp về báo giá cho khách A.'), seg(20, 50, 'Nam', 'Em gửi báo giá lúc chín giờ, và hạn là 15 tháng 10 nhé.')];
// The meeting says no figure at all.
const SILENT: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay họp về báo giá cho khách A.'), seg(20, 50, 'Nam', 'Em sẽ gửi báo giá cho khách A trước thứ sáu.')];

// Figures the meetings above do not say, as a model that made them up would write them: amounts, counts, hours, percent, with a half.
const INVENTED: readonly string[] = [
  'bảy tỷ',
  'bốn mươi tỷ',
  'năm trăm triệu',
  'ba mươi mốt triệu',
  'hai tỷ rưỡi',
  'bốn triệu rưỡi',
  'ba trăm nghìn đồng',
  'một nghìn hai trăm đồng',
  'hai mươi ba giờ',
  'hai mươi tư giờ',
  'mười bảy người',
  'mười hai tuần',
  'sáu mươi lăm ngày',
  'một trăm linh năm ngày',
  'chín mươi chín phần trăm',
  'hai mươi phần trăm',
];

const decisionKept = (decision: string, segments: SummarySegment[]): boolean => {
  try {
    return checkSummary(json({ summary: 'Họp về báo giá cho khách A.', decisions: [decision], items: [] }), segments).decisions.length > 0;
  } catch {
    return false;
  }
};
const itemKept = (title: string, segments: SummarySegment[]): boolean => {
  try {
    return checkSummary(json({ summary: 'Họp về báo giá cho khách A.', decisions: [], items: [{ title, who: '', when: '', seconds: 5 }] }), segments).items.length > 0;
  } catch {
    return false;
  }
};
const summaryKeeps = (sentence: string, segments: SummarySegment[]): boolean => {
  try {
    return checkSummary(json({ summary: `Họp về báo giá cho khách A. ${sentence}`, decisions: ['Gửi báo giá cho khách A.'], items: [] }), segments).summary.toLowerCase().includes(sentence.toLowerCase().slice(0, 12));
  } catch {
    return false;
  }
};
const chapterKept = (title: string, segments: SummarySegment[], startSecond = 20): boolean => {
  try {
    return checkChapters(json({ chapters: [{ title, startSecond }] }), segments).chapters.length > 0;
  } catch {
    return false;
  }
};

describe('the rows of the issue: a spelled figure the transcript does not say is dropped (#12272)', () => {
  it.each([
    [SILENT, 'Khách trả bảy tỷ một tháng.'],
    [SILENT, 'Khách có mười bảy người.'],
    [SAYS, 'Khách trả bảy tỷ một tháng.'],
    [SAYS, 'Khách trả năm trăm triệu một tháng.'],
    [SAYS, 'Gửi báo giá lúc hai mươi ba giờ.'],
  ])('drops "%#" decision', (segments, decision) => {
    expect(decisionKept(decision, segments), decision).toBe(false);
  });

  it('keeps the control rows: the amount and the hour the transcript says, in words', () => {
    expect(decisionKept('Khách trả mười triệu một tháng.', SAYS)).toBe(true);
    expect(decisionKept('Gửi báo giá lúc chín giờ.', SAYS)).toBe(true);
  });
});

describe('every invented figure is dropped from a decision, an item, a summary sentence and a chapter title', () => {
  for (const figure of INVENTED) {
    it(`drops "${figure}"`, () => {
      for (const segments of [SAYS, SILENT]) {
        for (const form of forms(`Khách chốt ${figure} cho đợt này.`)) {
          expect(decisionKept(form, segments), `decision ${form}`).toBe(false);
          expect(itemKept(form, segments), `item ${form}`).toBe(false);
        }
        for (const form of forms(`Khách chốt ${figure} cho đợt này`)) expect(summaryKeeps(`${form}.`, segments), `summary ${form}`).toBe(false);
        for (const form of forms(`Chốt ${figure} cho đợt này`)) expect(chapterKept(form, segments), `chapter ${form}`).toBe(false);
      }
    });
  }

  it('counts the drop: next to an honest decision, the one decision with the invented figure is the one drop', () => {
    for (const figure of INVENTED) {
      const out = checkSummary(json({ summary: 'Họp về báo giá cho khách A.', decisions: ['Gửi báo giá cho khách A.', `Khách chốt ${figure} cho đợt này.`], items: [] }), SAYS);
      expect(out.decisions, figure).toEqual(['Gửi báo giá cho khách A.']);
      expect(out.dropped, figure).toBe(1);
    }
  });
});

describe('a figure whose words are split from its unit by the grammar of the amount is still read', () => {
  it('reads "bảy tỷ một tháng" as seven billion a month, never as 7,000,000,001', () => {
    expect(decisionKept('Khách trả bảy tỷ một tháng.', SAYS)).toBe(false);
    expect(decisionKept('Khách trả bảy tỷ một tháng.', [seg(0, 20, 'Lan', 'Khách trả bảy tỷ một tháng, họp về báo giá.'), seg(20, 50, 'Nam', 'Em gửi báo giá.')])).toBe(true);
  });
});

// The edge rows of the grounding review: an entry whose spelled figure the transcript does not hold, though it looks like something the transcript says. Each is (what the transcript says, what the entry says). "hai mươi ba giờ" (23, and 11 on the other
// half of the day) against "11 người": the entry's own hour is never shifted, only the transcript's; a digit word after "anh", "chị", "em", "ông" that is no capitalized name is a count ("cho em hai tuần", "anh em năm người"); a round figure ("khoảng", "gần",
// "hơn") is held by a number within a quarter of it, not within a factor of two ("gần bốn tỷ" against "2 tỷ", "khoảng hai mươi người" against 12, 35, 40 or 41). Dev kept every one of these in the decision or in the chapter title or in both.
const PROBE_BASE: SummarySegment[] = [seg(0, 10, 'Lan', 'Chào mọi người, hôm nay họp về báo giá.')];
const EDGE: ReadonlyArray<readonly [string, string]> = [
  ['Khách nói 12 người sẽ đến.', 'Khoảng hai mươi người sẽ đến.'],
  ['Doanh thu 2 tỷ.', 'Doanh thu gần bốn tỷ.'],
  ['Giao trong 7 ngày.', 'Giao trong khoảng mười hai ngày.'],
  ['Khách có 35 người.', 'Khoảng hai mươi người.'],
  ['Khách có 40 người.', 'Khoảng hai mươi người.'],
  ['Khách có 41 người.', 'Khoảng hai mươi người.'],
  ['Có 11 người tham dự.', 'Gửi báo giá lúc hai mươi ba giờ.'],
  ['Mã đơn 11 đã giao.', 'Gửi báo giá lúc hai mươi ba giờ.'],
  ['Giao trong 2 ngày.', 'Họp lúc mười bốn giờ.'],
  ['Có 14 khách.', 'Họp lúc hai giờ.'],
  ['Giao 7 ngày.', 'Khách trả bảy tỷ hai tháng.'],
  ['Họp nhóm bán hàng.', 'Anh em năm người sẽ đi.'],
  ['Họp nhóm bán hàng.', 'Chị em ba người cùng làm.'],
  ['Họp nhóm bán hàng.', 'Cho em hai tuần để làm.'],
  ['Họp nhóm bán hàng.', 'Giao cho anh ba ngày.'],
  ['Họp nhóm bán hàng.', 'Chuyển cho chị bảy tỷ.'],
  ['Họp nhóm bán hàng.', 'Trả cho ông chín người.'],
];

describe('the edge rows: a figure that looks held but is not is dropped, as a decision and as a chapter title (#12272)', () => {
  it.each(EDGE)('%s | %s', (says, entry) => {
    const segments = [...PROBE_BASE, seg(10, 30, 'Nam', says)];
    expect(decisionKept(entry, segments), `decision: ${entry}`).toBe(false);
    expect(chapterKept(entry.replace(/\.$/u, ''), segments, 10), `chapter: ${entry}`).toBe(false);
  });
});
