// SPDX-License-Identifier: AGPL-3.0-only
// The cost of long notes when many lines Vy adds cite different seconds (#11460, item 3): the words, dates and weekdays of the recorder's notes are read once for all the cited seconds, not again for each of them. Without it 300
// notes of about a kilobyte with 300 added lines at 300 distinct seconds took about 15 s on a developer machine (a denial of service of the summary: the notes are typed by a person, the lines are the model's). Self-contained: it
// imports only the code under test (`checkEnhanced`) and asserts only the cost (that the lines stay judged the same is in meeting-enhanced-notes-cost.test.ts).
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });

describe('long notes are read once for all the cited seconds', () => {
  it('judges 300 added lines at 300 distinct seconds against 300 long notes in a few seconds', () => {
    const segments = Array.from({ length: 2_000 }, (_, i) => seg(i * 5, i * 5 + 5, `Người nói ${i % 3}`, `Em sẽ gửi báo giá ${i % 50} cho anh Khôi, nói "đã gửi ${i}" trước thứ sáu.`));
    const notes = Array.from({ length: 300 }, (_, i) => `ghi chú ${i} về báo giá khách ${i}, ${'anh Khôi nhận báo giá và hẹn lại vào thứ sáu tuần sau, '.repeat(20)}`);
    // every line repeats the cited segment (so it is kept): 300 lines, 300 distinct cited seconds
    const lines = Array.from({ length: 300 }, (_, i) => {
      const at = (i * 19) % 2_000;
      return { text: (segments[at] as SummarySegment).text, seconds: at * 5 };
    });
    const started = Date.now();
    try {
      checkEnhanced(JSON.stringify({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    } catch (error) {
      // Notes this long leave no room under the size cap for a line Vy adds: the feature then says SUMMARY_EMPTY, after it judged every line. Only the cost is asserted here.
      if ((error as { code?: string }).code !== 'SUMMARY_EMPTY') throw error;
    }
    expect(Date.now() - started).toBeLessThan(8_000);
  }, 60_000);
});
