// SPDX-License-Identifier: AGPL-3.0-only
// A name the model added (#7138): the check the translation wrote first (NAME_ADDED) is one shared helper now, and the summary and the enhanced notes use it. The cases are Vietnamese names
// with tone marks and several syllables against the transcript, the attendees and the glossary, and the removal of a line (or an item's "who") that names someone nobody said.
import { describe, expect, it } from 'vitest';
import { addsName, nameGuard } from '../src/member-vy/added-names.ts';
import { checkEnhanced, checkSummary, type SummarySegment } from '../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TALK: SummarySegment[] = [
  seg(0, 20, 'Người nói 1', 'Chào mọi người, hôm nay họp báo giá. Chị Nguyễn Thị Hằng sẽ gửi báo giá cho khách trước thứ sáu.'),
  seg(20, 50, 'Người nói 2', 'Em đã hỏi anh Khôi bên kế toán, tổng là 120 triệu.'),
];
const body = (value: unknown) => JSON.stringify(value);

describe('addsName', () => {
  it('flags a capitalised word in the middle of a sentence that the sources do not hold', () => {
    expect(addsName('Chốt giá với Hùng hôm nay.', ['Chốt giá hôm nay.'])).toBe(true);
    expect(addsName('Chốt giá hôm nay.', ['Chốt giá hôm nay.'])).toBe(false);
  });

  it('skips the first word of a sentence, an acronym and a day or country the fixed list knows', () => {
    expect(addsName('Hùng chốt giá.', ['Chốt giá.'])).toBe(false);
    expect(addsName('Chốt giá với VAT hôm Thứ Sáu ở Việt Nam.', ['Chốt giá hôm nay.'])).toBe(false);
  });

  it('counts the first word when the text is a name by itself', () => {
    expect(addsName('Hùng', ['Chốt giá.'], { firstWordCounts: true })).toBe(true);
    expect(addsName('Hằng', ['Chị Nguyễn Thị Hằng gửi.'], { firstWordCounts: true })).toBe(false);
  });

  it('a multi-syllable Vietnamese name in the source covers each of its syllables, case aside', () => {
    const sources = ['Chị Nguyễn Thị Hằng sẽ gửi báo giá.'];
    expect(addsName('Báo giá do chị Hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị Nguyễn Thị Hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị nguyễn thị hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị Trần Thị Hằng gửi.', sources)).toBe(true);
  });

  it('accepts a spelling without tone marks only when asked to fold them', () => {
    const sources = ['Chị Nguyễn Thị Hằng sẽ gửi báo giá.'];
    expect(addsName('Báo giá do chị Hang gửi.', sources)).toBe(true);
    expect(addsName('Báo giá do chị Hang gửi.', sources, { foldMarks: true })).toBe(false);
    expect(addsName('Họp với anh Đức hôm nay.', ['Anh Duc sẽ họp hôm nay.'], { foldMarks: true })).toBe(false);
    expect(addsName('Họp với anh Đạt hôm nay.', ['Anh Duc sẽ họp hôm nay.'], { foldMarks: true })).toBe(true);
  });

  it('a guard built once answers line by line', () => {
    const guard = nameGuard(['Anh Khôi và chị Hằng họp.'], { foldMarks: true });
    expect(guard('Chị Hằng gửi báo giá cho anh Khôi.')).toBe(false);
    expect(guard('Chị Hằng gửi báo giá cho anh Long.')).toBe(true);
  });
});

describe('checkSummary: a name nobody said', () => {
  it('removes a line that names a person the transcript never mentions, and counts it', () => {
    const out = checkSummary(body({ summary: 'Họp báo giá. Anh Hùng chốt giá cho khách.', decisions: ['Chị Hằng gửi báo giá', 'Anh Hùng duyệt giá'], items: [] }), TALK);
    expect(out.summary).toBe('Họp báo giá.');
    expect(out.decisions).toEqual(['Chị Hằng gửi báo giá']);
    expect(out.dropped).toBe(2);
  });

  it('keeps a Vietnamese name with tone marks the transcript spells the same, in short or long form', () => {
    const out = checkSummary(body({ summary: 'Chị Hằng gửi báo giá. Báo giá do chị Nguyễn Thị Hằng gửi.', decisions: [], items: [] }), TALK);
    expect(out.summary).toBe('Chị Hằng gửi báo giá. Báo giá do chị Nguyễn Thị Hằng gửi.');
    expect(out.dropped).toBe(0);
  });

  it('keeps a name written without its tone marks when the transcript has them', () => {
    const out = checkSummary(body({ summary: 'Chị Hang gửi báo giá cho anh Khoi.', decisions: [], items: [] }), TALK);
    expect(out.summary).toBe('Chị Hang gửi báo giá cho anh Khoi.');
  });

  it('keeps a name the attendee list or the glossary holds', () => {
    const out = checkSummary(body({ summary: 'Anh Trần Minh Quân duyệt giá. Họp về Zalo Ads.', decisions: [], items: [] }), TALK, undefined, ['Trần Minh Quân'], ['Zalo Ads']);
    expect(out.summary).toBe('Anh Trần Minh Quân duyệt giá. Họp về Zalo Ads.');
    expect(out.dropped).toBe(0);
  });

  it('keeps a name a speaker label holds', () => {
    const labelled = [seg(0, 20, 'Phạm Văn Long', 'Chào mọi người, hôm nay họp báo giá.')];
    const out = checkSummary(body({ summary: 'Họp báo giá do anh Phạm Văn Long chủ trì.', decisions: [], items: [] }), labelled);
    expect(out.summary).toBe('Họp báo giá do anh Phạm Văn Long chủ trì.');
  });

  it('drops an item whose title names someone nobody said, and blanks an item\'s "who" that does', () => {
    const out = checkSummary(
      body({
        summary: 'Họp báo giá.',
        decisions: [],
        items: [
          { title: 'Gửi báo giá cho anh Hùng', who: 'Hằng', when: 'trước thứ sáu', seconds: 5 },
          { title: 'Gửi báo giá cho khách', who: 'Hùng', when: 'trước thứ sáu', seconds: 5 },
          { title: 'Gửi báo giá cho khách', who: 'Hằng', when: '', seconds: 5 },
        ],
      }),
      TALK,
    );
    expect(out.items.map((i) => [i.title, i.who])).toEqual([
      ['Gửi báo giá cho khách', ''],
      ['Gửi báo giá cho khách', 'Hằng'],
    ]);
    expect(out.dropped).toBe(2);
  });
});

describe('checkEnhanced: a name nobody said', () => {
  const NOTES = ['báo giá cho khách Hằng gửi'];
  const answer = (lines: unknown[]) => body({ sections: [{ key: 'all', lines }] });

  it('drops an added line that names someone the transcript and the notes never mention', () => {
    const out = checkEnhanced(answer([{ note: 1 }, { text: 'Anh Hùng đã chốt giá.', seconds: 25 }, { text: 'Em đã hỏi anh Khôi bên kế toán.', seconds: 25 }]), TALK, NOTES);
    const lines = (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines;
    expect(lines.map((l) => l.text)).toEqual(['báo giá cho khách Hằng gửi', 'Em đã hỏi anh Khôi bên kế toán.']);
    expect(out.dropped).toBe(1);
  });

  it('keeps a name the recorder typed in their own notes', () => {
    const out = checkEnhanced(answer([{ note: 1 }, { text: 'Sẽ gửi báo giá cho anh Tuấn.', seconds: 25 }]), TALK, ['Hỏi anh Tuấn về báo giá']);
    const lines = (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines;
    expect(lines.map((l) => l.text)).toContain('Sẽ gửi báo giá cho anh Tuấn.');
    expect(out.dropped).toBe(0);
  });
});
