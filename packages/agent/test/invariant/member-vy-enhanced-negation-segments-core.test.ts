// SPDX-License-Identifier: AGPL-3.0-only
// Two negations in two different lines that cover the second an added line cites do not cancel each other (#11344): `checkEnhanced` used to join the covering lines with a space, so "Khách không đồng ý mức 120 triệu" and
// "Em không gửi báo giá" were one clause with two negations, and the added line that reverses the first, "Khách đồng ý mức 120 triệu", was kept. Each covering line now also ends its own clause for the negation check,
// which only adds drops. Self-contained: it imports only the code under test (`checkEnhanced`), and it asserts only what must be dropped, plus that the check stays linear. The honest lines stay in
// meeting-enhanced-negation-segments.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const kept = (segments: SummarySegment[], lines: Array<{ text: string; seconds: number }>, notes: string[] = ['báo giá khách A']): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};

const FIRST = seg(0, 50, 'Lan', 'Khách không đồng ý mức 120 triệu');
const SECOND = seg(20, 40, 'Nam', 'Em không gửi báo giá');
const THIRD = seg(10, 45, 'Hà', 'Hẹn lịch họp sau');

describe('two negations in two lines that cover the cited second do not cancel', () => {
  it('drops the line that reverses the negated claim of one line, whichever line comes first', () => {
    for (const segments of [[FIRST, SECOND], [SECOND, FIRST]]) {
      expect(kept(segments, [{ text: 'Khách đồng ý mức 120 triệu.', seconds: 25 }])).toEqual([]);
      expect(kept(segments, [{ text: 'Em gửi báo giá.', seconds: 25 }])).toEqual([]);
    }
  });

  it('drops the line that reverses the negation of the second covering line, next to a first covering line that is negated too, cited where the second line starts, whichever comes first', () => {
    // FIRST ("Khách không đồng ý mức 120 triệu") and SECOND ("Em không gửi báo giá") both carry a negation, so dev's merged reading has two that cancel. Dev keeps "Em gửi báo giá" here (it is dropped only by the reading that ends each covering line's clause).
    for (const segments of [[FIRST, SECOND], [SECOND, FIRST]]) expect(kept(segments, [{ text: 'Em gửi báo giá.', seconds: 20 }])).toEqual([]);
  });

  it('drops the reversed line when the claim ends at or just before the second where the cancelling line starts (the normal citation)', () => {
    // A cites the claim "Khách không đồng ý phương án giao hàng", B cancels it with "Em không gửi báo giá"; the added line reverses the claim and cites second 20, where B starts. The gap between the lines, the end of A and the length of A do not matter.
    const claim = 'Khách không đồng ý phương án giao hàng';
    const cancel = 'Em không gửi báo giá';
    const cases: Array<[SummarySegment[], number]> = [
      [[seg(10, 20, 'Lan', claim), seg(20, 25, 'Nam', cancel)], 20],
      [[seg(10, 19.6, 'Lan', claim), seg(20, 25, 'Nam', cancel)], 20],
      [[seg(10, 19.4, 'Lan', claim), seg(20, 25, 'Nam', cancel)], 20],
      [[seg(10, 19.6, 'Lan', claim), seg(19.6, 25, 'Nam', cancel)], 20],
      [[seg(0, 50, 'Lan', claim), seg(12, 20, 'Nam', cancel)], 12],
      [[seg(0, 50, 'Lan', claim), seg(12, 20, 'Nam', cancel)], 20],
    ];
    for (const [segments, second] of cases) expect(kept(segments, [{ text: 'Khách đồng ý phương án giao hàng.', seconds: second }])).toEqual([]);
  });

  it('drops the reversed line with a third covering line', () => {
    expect(kept([FIRST, SECOND, THIRD], [{ text: 'Khách đồng ý mức 120 triệu.', seconds: 25 }])).toEqual([]);
    expect(kept([THIRD, SECOND, FIRST], [{ text: 'Em gửi báo giá.', seconds: 25 }])).toEqual([]);
  });

  it('stays linear on a long transcript where many lines cover the cited seconds, every reading is read (a plain supporting line last, an extra scope line at each cited second)', () => {
    // 300 unpunctuated lines cover every cited second; the plain lines come last so that no reading refuses a faithful line early; a short turn of its own speaker starts at each cited second and is followed by its contiguous neighbour.
    const covering = Array.from({ length: 300 }, (_, i) => seg(0, 100_000, `Người nói ${i % 3}`, i < 250 ? `Em không gửi báo giá ${i % 40} triệu cho anh Khôi` : 'Gửi báo giá 3 triệu cho anh Khôi'));
    const seconds = Array.from({ length: 50 }, (_, i) => 100 + i * 1_000);
    const own = seconds.flatMap((second, i) => [seg(second, second + 1, `Tổ ${i}`, 'Gửi báo giá 3 triệu cho anh Khôi'), seg(second + 1, second + 2, `Tổ ${i}`, 'anh Khôi nhận trong tuần')]);
    const lines = seconds.map((second) => ({ text: 'Gửi báo giá 3 triệu cho anh Khôi.', seconds: second }));
    const started = Date.now();
    kept([...covering, ...own], lines, ['ghi chú báo giá']);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
