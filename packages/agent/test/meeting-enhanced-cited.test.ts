// SPDX-License-Identifier: AGPL-3.0-only
// The lines Vy adds to typed notes are grounded per line (#9381, known gap 6 of #9323): the figures, the numbers written in words, the weekdays and relative dates, the swapped dates and the names of an added line are judged against
// the lines it cites (the ones that start at its second, else the ones that cover it) and the recorder's own notes, not against the whole transcript. The security cases (an echo of an injected line whose citation points at an ordinary
// second) are in invariant/member-vy-enhanced-cited-core.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);
const TALK: SummarySegment[] = [
  seg(0, 20, 'Lan', 'Hôm nay họp về báo giá, tổng là 120 triệu, anh Khôi bên kế toán xác nhận trong hai mươi ngày, giao hàng thứ hai.'),
  seg(20, 50, 'Nam', 'Em sẽ gửi báo giá cho khách A trước thứ sáu.'),
  seg(50, 80, 'Hà', 'Khách hẹn gặp ngày 5/3 để ký.'),
];

const added = (segments: SummarySegment[], lines: Array<{ text: string; seconds: number }>, notes: string[] = ['báo giá khách A'], glossary: string[] = []): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes, undefined, glossary);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};

describe('enhanced notes: an added line is grounded in the lines it cites', () => {
  it('keeps a line whose figures, number words, days and names the cited line holds', () => {
    expect(added(TALK, [{ text: 'Tổng báo giá là 120 triệu.', seconds: 5 }])).toEqual(['Tổng báo giá là 120 triệu.']);
    expect(added(TALK, [{ text: 'Anh Khôi xác nhận trong hai mươi ngày.', seconds: 5 }])).toEqual(['Anh Khôi xác nhận trong hai mươi ngày.']);
    expect(added(TALK, [{ text: 'Giao hàng thứ hai.', seconds: 5 }])).toEqual(['Giao hàng thứ hai.']);
  });

  it('drops a line whose figure, number word, weekday or name another line of the transcript holds but the cited line does not', () => {
    for (const text of ['Tổng báo giá là 120 triệu.', 'Xác nhận trong hai mươi ngày.', 'Giao hàng thứ hai.', 'Em sẽ gửi báo giá cho anh Khôi.']) {
      expect(added(TALK, [{ text, seconds: 25 }]), text).toEqual([]);
    }
  });

  it('counts the recorder\'s notes as a second source', () => {
    expect(added(TALK, [{ text: 'Em sẽ gửi báo giá cho anh Khôi.', seconds: 25 }], ['báo giá khách A, anh Khôi'])).toEqual(['Em sẽ gửi báo giá cho anh Khôi.']);
    expect(added(TALK, [{ text: 'Em sẽ gửi 120 triệu trước thứ hai.', seconds: 25 }], ['báo giá 120 triệu thứ hai'])).toEqual(['Em sẽ gửi 120 triệu trước thứ hai.']);
  });

  it('keeps the name of a speaker of the meeting and a word of the glossary, as before', () => {
    expect(added(TALK, [{ text: 'Em sẽ gửi báo giá cho khách A, Hà biết.', seconds: 25 }])).toEqual(['Em sẽ gửi báo giá cho khách A, Hà biết.']);
    expect(added(TALK, [{ text: 'Em sẽ gửi báo giá cho khách A theo mẫu Orion.', seconds: 25 }], ['báo giá khách A'], ['Orion'])).toEqual(['Em sẽ gửi báo giá cho khách A theo mẫu Orion.']);
  });

  it('judges the lines that start at the cited second first, else the ones that cover it', () => {
    // 35 is inside the line of 20 to 50, which holds "thứ sáu"; the line of 0 to 20 and its "thứ hai" do not count.
    expect(added(TALK, [{ text: 'Gửi báo giá trước thứ sáu.', seconds: 35 }])).toEqual(['Gửi báo giá trước thứ sáu.']);
    expect(added(TALK, [{ text: 'Gửi báo giá trước thứ hai.', seconds: 35 }])).toEqual([]);
  });

  it('drops a line that rests on a second no line covers, as before', () => {
    expect(added(TALK, [{ text: 'Em sẽ gửi báo giá.', seconds: 500 }])).toEqual([]);
  });

  // Not checked yet (#9406): a phrase in quotation marks, a link-like word and a scale or money word of an added line are still compared with the whole transcript; the quotation check cannot be imported into this module without a cycle.
  it.todo('drops an added line that puts in quotation marks a phrase that only another line of the transcript holds (#9406)');

  it('stays linear on a long transcript with many lines added (the whole-transcript scans of the checks are read once, not for every line)', () => {
    // 20,000 segments are far more than a real call (the feature caps the transcript at 60 KB); the whole-transcript scale and money scan used to run for every added line (7.6 s here, 0.75 s since it is read once).
    const segments = Array.from({ length: 20_000 }, (_, i) => seg(i * 5, i * 5 + 5, `Người nói ${i % 3}`, `Em sẽ gửi báo giá ${i % 50} triệu cho anh Khôi trước thứ sáu, cần hai mươi ngày.`));
    const notes = Array.from({ length: 60 }, (_, i) => `ghi chú ${i} báo giá khách ${i}`);
    const lines = Array.from({ length: 100 }, (_, i) => ({ text: `Gửi báo giá ${(i * 7) % 50} triệu cho anh Khôi.`, seconds: ((i * 190) % 20_000) * 5 }));
    const started = Date.now();
    const kept = added(segments, lines, notes);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(kept.length).toBeGreaterThan(0);
  }, 60_000);
});
