// SPDX-License-Identifier: AGPL-3.0-only
// The cost of long notes when many lines Vy adds cite different seconds (#11460, item 3): the words, dates and weekdays of the recorder's notes are read once for all the cited seconds, not again for each of them. Without it 300
// notes of about a kilobyte with 300 added lines at 300 distinct seconds took about 15 s on a developer machine (the first row below is sized to take over 30 s there) (a denial of service of the summary: the notes are typed by a person, the lines are the model's). Self-contained: it
// imports only the code under test (`checkEnhanced`) and asserts the cost; the second row also pins what is kept and dropped when the notes leave room under the size cap (more of the same judgments are in meeting-enhanced-notes-cost.test.ts).
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });

describe('long notes are read once for all the cited seconds', () => {
  const segments = Array.from({ length: 2_000 }, (_, i) => seg(i * 5, i * 5 + 5, `Người nói ${i % 3}`, `Em sẽ gửi báo giá ${i % 50} cho anh Khôi, nói "đã gửi ${i}" trước thứ sáu.`));
  const textAt = (at: number): string => (segments[at] as SummarySegment).text;
  const keptOf = (out: ReturnType<typeof checkEnhanced>): string[] => (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);

  it('judges 700 added lines at 700 distinct seconds against 300 long notes in a few seconds', () => {
    const notes = Array.from({ length: 300 }, (_, i) => `ghi chú ${i} về báo giá khách ${i}, ${'anh Khôi nhận báo giá và hẹn lại vào thứ sáu tuần sau, '.repeat(20)}`);
    // every line repeats the cited segment: 700 lines, 700 distinct cited seconds (about 37 s before the notes were read once, about 2.6 s after, on a developer machine)
    const lines = Array.from({ length: 700 }, (_, i) => {
      const at = (i * 19) % 2_000;
      return { text: textAt(at), seconds: at * 5 };
    });
    const started = Date.now();
    try {
      checkEnhanced(JSON.stringify({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    } catch (error) {
      // Notes this long leave no room under the size cap for a line Vy adds: the feature then says SUMMARY_EMPTY, after it judged every line. The row after this one pins the output.
      if ((error as { code?: string }).code !== 'SUMMARY_EMPTY') throw error;
    }
    // 15 s leaves headroom for slower GitHub Actions runners (which measure ~6.0-6.4 s) while still reliably failing against the > 30 s (~37 s on a developer machine) unfixed per-second re-read (#12432).
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 120_000);

  it('keeps the honest lines and drops a swapped date and an unknown name when the notes leave room under the size cap', () => {
    // about 4 KB of notes: room for 30 lines of about 70 characters under the cap, and the per-second part still runs for every cited second
    const notes = Array.from({ length: 40 }, (_, i) => `ghi chú ${i}: anh Khôi hẹn lại vào thứ sáu, báo giá ngày 20/3 ${'.'.repeat(60)}`);
    const honest = Array.from({ length: 30 }, (_, i) => {
      const at = (i * 61) % 2_000;
      return { text: textAt(at), seconds: at * 5 };
    });
    const swapped = { text: 'Anh Khôi hẹn gửi báo giá ngày 3/20.', seconds: 5 };
    const stranger = { text: 'Em sẽ gửi báo giá cho anh Thạc trước thứ sáu.', seconds: 10 };
    const started = Date.now();
    const out = checkEnhanced(JSON.stringify({ sections: [{ key: 'all', lines: [{ note: 1 }, ...honest, swapped, stranger] }] }), segments, notes);
    expect(Date.now() - started).toBeLessThan(5_000);
    const kept = keptOf(out);
    expect(kept).toEqual(honest.map((l) => l.text));
    expect(kept).not.toContain(swapped.text);
    expect(kept).not.toContain(stranger.text);
  }, 120_000);
});
