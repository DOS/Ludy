// SPDX-License-Identifier: AGPL-3.0-only
// What was read once for all the cited seconds (#11460, item 3) decides as it did when it was read for each: the words of the notes, the speaker labels and the glossary (`nameBaseOf`), and the dates and weekdays of the notes
// (`heldDatesOf`). The cost is in invariant/member-vy-enhanced-notes-cost-core.test.ts.
import { describe, expect, it } from 'vitest';
import { nameBaseOf, nameGuard } from '../src/added-names.ts';
import { heldDatesOf, swappedDateGuard, swappedDateGuardOver } from '../src/meeting-translation-dates.ts';
import { checkEnhanced, type SummarySegment } from '../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });

describe('a name base answers as the sources joined', () => {
  const options = { prose: true, foldMarks: true } as const;
  const base = ['Lan', 'Hằng gửi báo giá cho khách Phương', 'chi Hang se gui'];
  const own = ['Anh Khôi nhận báo giá', 'Khách hẹn gặp chị Mai'];
  const lines = ['Anh Khôi gửi cho chị Hang.', 'Chị Hằng nhận báo giá của Khách Phương.', 'Em gặp anh Quân ở Hà Nội.', 'Chi Hang se gui bao gia cho Khoi.', 'Anh Nam nhận hàng.', 'Hang gui Khoi.'];
  it('flags the same lines with the base as with every source in one guard', () => {
    const joined = nameGuard([...own, ...base], options);
    const split = nameGuard(own, options, nameBaseOf(base, options));
    for (const line of lines) expect(split(line), line).toBe(joined(line));
    expect(lines.some((line) => joined(line))).toBe(true);
    expect(lines.some((line) => !joined(line))).toBe(true);
  });
  it('refuses a base with gatedKnown', () => {
    expect(() => nameGuard(own, { ...options, gatedKnown: true }, nameBaseOf(base, options))).toThrow();
  });
});

describe('the dates of two sources are held as the dates of both', () => {
  const lines = ['Hẹn ngày 3/20.', 'Hẹn ngày 20/3.', 'Hẹn ngày 5/3 và 3/5.', 'Hẹn thứ sáu.', 'Hẹn thứ hai.', 'Gặp chủ nhật.', 'Họp ngày 15 tháng 4.', 'Họp ngày 4 tháng 15.'];
  it('flags the same lines as one guard over both texts', () => {
    const a = 'Họp ngày 20/3 và thứ sáu.';
    const b = 'Chốt 5/3, gặp chủ nhật.';
    const joined = swappedDateGuard(`${a}\n${b}`);
    const over = swappedDateGuardOver(heldDatesOf(a), heldDatesOf(b));
    for (const line of lines) expect(over(line), line).toBe(joined(line));
    for (const line of lines) expect(over(line, true), line).toBe(joined(line, true));
  });
  it('reads a weekday split by a line break between two sources as the joined text does', () => {
    // "thứ" ends one source and "sáu" starts the next: the reading of a weekday does not cross the break, joined or not
    const joined = swappedDateGuard('Hẹn vào thứ\nsáu tuần sau');
    const over = swappedDateGuardOver(heldDatesOf('Hẹn vào thứ'), heldDatesOf('sáu tuần sau'));
    for (const line of ['Hẹn thứ hai.', 'Hẹn thứ sáu.', 'Hẹn 3/20.']) expect(over(line), line).toBe(joined(line));
  });
});

describe('checkEnhanced keeps and drops the same lines as before the notes were read once', () => {
  it('keeps an honest line and drops a swapped date and an unknown name next to long notes', () => {
    const talk = [seg(0, 20, 'Lan', 'Anh Khôi hẹn gửi báo giá ngày 20/3.')];
    const notes = ['báo giá khách A', 'Hẹn 5/3'];
    const run = (text: string): string[] => {
      try {
        const out = checkEnhanced(JSON.stringify({ sections: [{ key: 'all', lines: [{ note: 1 }, { text, seconds: 5 }] }] }), talk, notes);
        return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
      } catch (error) {
        if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
        throw error;
      }
    };
    expect(run('Anh Khôi hẹn gửi báo giá ngày 20/3.')).toEqual(['Anh Khôi hẹn gửi báo giá ngày 20/3.']);
    expect(run('Anh Khôi hẹn gửi báo giá ngày 3/20.')).toEqual([]);
    expect(run('Anh Quân hẹn gửi báo giá ngày 20/3.')).toEqual([]);
  });
});
