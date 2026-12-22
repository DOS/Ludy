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

  // The same per-line reading for what an added line quotes, a link-like word it repeats and a scale or money word it says (#9406): the lines it cites and the recorder's notes (and the glossary for a link) must hold them, not any
  // line of the transcript. The security cases (an injected line that holds the quotation, the link or the money phrase) are in invariant/member-vy-enhanced-quotes-core.test.ts; honest lines stay here.
  const QUOTED: SummarySegment[] = [
    seg(0, 20, 'Lan', 'Khách nói "giá này là cuối cùng" và em ghi lại, chiết khấu cỡ triệu để sau, xem tại forms.gle/bao-gia.'),
    seg(20, 50, 'Nam', 'Anh Khôi bảo "chốt luôn trong tuần", giảm triệu đồng cho khách quen, link mẫu là goo.gl/mau-khac.'),
    seg(50, 80, 'Hà', 'Hẹn họp lại sau.'),
  ];

  it('keeps a quotation the cited line holds, and one the recorder\'s notes hold, and drops one that only another line holds', () => {
    expect(added(QUOTED, [{ text: 'Khách nói "giá này là cuối cùng".', seconds: 5 }])).toEqual(['Khách nói "giá này là cuối cùng".']);
    expect(added(QUOTED, [{ text: 'Khách nói "Giá  này là CUỐI cùng".', seconds: 5 }])).toEqual(['Khách nói "Giá này là CUỐI cùng".']);
    expect(added(QUOTED, [{ text: 'Khách nói "chốt luôn trong tuần".', seconds: 5 }])).toEqual([]);
    expect(added(QUOTED, [{ text: 'Khách nói "chốt luôn trong tuần".', seconds: 5 }], ['ghi chú: "chốt luôn trong tuần"'])).toEqual(['Khách nói "chốt luôn trong tuần".']);
    expect(added(QUOTED, [{ text: 'Anh Khôi bảo "chốt luôn trong tuần".', seconds: 25 }])).toEqual(['Anh Khôi bảo "chốt luôn trong tuần".']);
  });

  it('keeps a link-like word the cited line, the notes or the glossary hold, and drops one that only another line holds', () => {
    expect(added(QUOTED, [{ text: 'Xem báo giá tại forms.gle/bao-gia.', seconds: 5 }])).toEqual(['Xem báo giá tại forms.gle/bao-gia.']);
    expect(added(QUOTED, [{ text: 'Xem báo giá tại goo.gl/mau-khac.', seconds: 5 }])).toEqual([]);
    expect(added(QUOTED, [{ text: 'Xem báo giá tại goo.gl/mau-khac.', seconds: 5 }], ['mẫu ở goo.gl/mau-khac'])).toEqual(['Xem báo giá tại goo.gl/mau-khac.']);
    expect(added(QUOTED, [{ text: 'Xem báo giá tại goo.gl/mau-khac.', seconds: 5 }], ['báo giá khách A'], ['goo.gl/mau-khac'])).toEqual(['Xem báo giá tại goo.gl/mau-khac.']);
  });

  it('keeps a scale or money word the cited line or the notes say, and drops one that only another line says', () => {
    expect(added(QUOTED, [{ text: 'Chiết khấu cỡ triệu để sau.', seconds: 5 }])).toEqual(['Chiết khấu cỡ triệu để sau.']);
    expect(added(QUOTED, [{ text: 'Giảm triệu đồng cho khách quen.', seconds: 5 }])).toEqual([]);
    expect(added(QUOTED, [{ text: 'Giảm triệu đồng cho khách quen.', seconds: 5 }], ['khách quen giảm triệu đồng'])).toEqual(['Giảm triệu đồng cho khách quen.']);
    expect(added(QUOTED, [{ text: 'Giảm triệu đồng cho khách quen.', seconds: 25 }])).toEqual(['Giảm triệu đồng cho khách quen.']);
  });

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
