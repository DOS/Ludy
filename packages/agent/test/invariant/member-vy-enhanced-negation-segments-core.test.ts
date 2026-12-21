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

  it('drops the reversed line with a third covering line, and when the second only starts there', () => {
    expect(kept([FIRST, SECOND, THIRD], [{ text: 'Khách đồng ý mức 120 triệu.', seconds: 25 }])).toEqual([]);
    expect(kept([THIRD, SECOND, FIRST], [{ text: 'Em gửi báo giá.', seconds: 25 }])).toEqual([]);
    expect(kept([FIRST, SECOND], [{ text: 'Khách đồng ý mức 120 triệu.', seconds: 20 }])).toEqual([]);
  });

  it('stays linear on a long transcript where many lines cover the cited seconds', () => {
    const segments = Array.from({ length: 2_000 }, (_, i) => seg(0, 10_000, `Người nói ${i % 3}`, i % 2 === 0 ? `Em không gửi báo giá ${i % 50} triệu cho anh Khôi.` : `Khách đồng ý mức ${i % 50} triệu.`));
    const lines = Array.from({ length: 100 }, (_, i) => ({ text: `Em gửi báo giá ${(i * 7) % 50} triệu cho anh Khôi.`, seconds: (i * 90) % 10_000 }));
    const started = Date.now();
    kept(segments, lines, ['ghi chú báo giá']);
    expect(Date.now() - started).toBeLessThan(6000);
  });
});
