// SPDX-License-Identifier: AGPL-3.0-only
// A name the model added (#7138): the check the translation wrote first (NAME_ADDED) is one shared helper now, and the summary and the enhanced notes use it. The cases are Vietnamese names
// with tone marks and several syllables against the transcript, the attendees and the glossary, and the removal of a line (or an item's "who") that names someone nobody said.
import { describe, expect, it } from 'vitest';
import { addsName, nameGuard } from '../src/member-vy/added-names.ts';
import { checkEnhanced, checkSummary, type SummarySegment } from '../src/member-vy/meeting-summary.ts';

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
    expect(addsName('Hùng', ['Chốt giá.'], { prose: true, firstWordCounts: true })).toBe(true);
    expect(addsName('Hằng', ['Chị Nguyễn Thị Hằng gửi.'], { prose: true, firstWordCounts: true })).toBe(false);
  });

  it('a multi-syllable Vietnamese name in the source covers each of its syllables, case aside', () => {
    const sources = ['Chị Nguyễn Thị Hằng sẽ gửi báo giá.'];
    expect(addsName('Báo giá do chị Hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị Nguyễn Thị Hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị nguyễn thị hằng gửi.', sources)).toBe(false);
    expect(addsName('Báo giá do chị Trần Thị Hằng gửi.', sources)).toBe(true);
  });

  it('accepts a spelling that differs only in tone marks when asked to fold them, and one of the two has none', () => {
    const sources = ['Chị Nguyễn Thị Hằng sẽ gửi báo giá.'];
    // The model dropped the marks.
    expect(addsName('Báo giá do chị Hang gửi.', sources)).toBe(true);
    expect(addsName('Báo giá do chị Hang gửi.', sources, { foldMarks: true })).toBe(false);
    // The source has none (a transcript or notes typed without marks) and the model put them back.
    expect(addsName('Báo giá do chị Hằng gửi.', ['Chi Hang se gui bao gia.'], { foldMarks: true })).toBe(false);
    expect(addsName('Họp với anh Đại hôm nay.', ['Anh Dai se hop hom nay.'], { foldMarks: true })).toBe(false);
    // Another name is still another name.
    expect(addsName('Họp với anh Đạt hôm nay.', ['Anh Dai se hop hom nay.'], { foldMarks: true })).toBe(true);
    // A source with marks elsewhere is not a source without marks: an unmarked word in it is matched exactly.
    expect(addsName('Họp với anh Đại hôm nay.', ['Anh Dai sẽ họp hôm nay.'], { foldMarks: true })).toBe(true);
  });

  it('does not let a name with marks ride on an unrelated word with other marks', () => {
    // "Hằng" is not covered by "hàng" (goods), "Thủ" not by "thử" (try), "Quản" not by "quân": both spellings carry marks, so they must match exactly.
    const transcript = ['Khách hàng muốn thử gói mới, thư ký gửi hạng mục cho tư vấn. Quân đội hay quan hệ đối tác.'];
    expect(addsName('Gửi cho chị Hằng.', transcript, { foldMarks: true })).toBe(true);
    expect(addsName('Gửi cho anh Thủ.', transcript, { foldMarks: true })).toBe(true);
    expect(addsName('Gửi cho chị Quản.', transcript, { foldMarks: true })).toBe(true);
  });

  it('a guard built once answers line by line', () => {
    const guard = nameGuard(['Anh Khôi và chị Hằng họp.'], { prose: true, foldMarks: true });
    expect(guard('Chị Hằng gửi báo giá cho anh Khôi.')).toBe(false);
    expect(guard('Chị Hằng gửi báo giá cho anh Long.')).toBe(true);
  });
});

describe('prose: what is never read as an added name (#7138)', () => {
  const source = ['Hôm nay họp về báo giá và kế hoạch quý.'];
  const added = (text: string) => addsName(text, source, { prose: true, foldMarks: true });

  it.each(['CRM', 'Q3', 'KPI', 'API', '2FA', 'B2B', 'H2'])('an acronym or a code with a digit (%s)', (code) => {
    expect(added(`Dùng ${code} để theo dõi báo giá.`)).toBe(false);
  });

  it('the names of the app and its assistant', () => {
    expect(added('Hỏi Ludy về báo giá.')).toBe(false);
    expect(added('Nhờ Vy soạn lại biên bản.')).toBe(false);
    expect(added('Hỏi ludy và vy về báo giá.')).toBe(false);
  });

  it('a capitalised word right after a colon', () => {
    expect(added('Quyết định: Thống nhất giá mới.')).toBe(false);
    expect(added('Mục tiêu: Tăng doanh số quý.')).toBe(false);
    expect(added('Phụ trách; Triển khai ngay.')).toBe(false);
  });

  it.each([
    ['dash', '- Thống nhất giá mới.'],
    ['bullet', '• Triển khai chiến dịch.'],
    ['star', '* Đề xuất giảm giá.'],
    ['en dash', '– Chốt lịch họp.'],
    ['number and dot', '1. Thống nhất giá mới.'],
    ['number and bracket', '2) Triển khai chiến dịch.'],
    ['bracketed letter', '(a) Gửi báo giá ngay.'],
    ['markdown bold', '**Quyết định:** Thống nhất giá mới.'],
    ['markdown heading', '## Kết luận'],
    ['a new line', 'Họp xong báo giá\nThống nhất giá mới.'],
    ['a list of lines', '- Thống nhất giá mới.\n- Triển khai chiến dịch.\n3. Đề xuất giảm giá.'],
    ['a task box', '- [ ] Thống nhất giá mới.'],
    ['a ticked task box', '- [x] Thống nhất giá mới.'],
    ['a plus', '+ Thống nhất giá mới.'],
    ['an arrow', '→ Thống nhất giá mới.'],
    ['a check mark', '✅ Thống nhất giá mới.'],
    ['a roman number', 'iv) Thống nhất giá mới.'],
    ['a slash number', '1/ Thống nhất giá mới.'],
    ['a table bar', '| Thống nhất giá mới. | Triển khai.'],
  ])('the first word after a marker or a line break (%s)', (_label, text) => {
    expect(added(text)).toBe(false);
  });

  it('the first word after a closing quote', () => {
    expect(added('Nam nói "Chốt giá." Thống nhất ngay.')).toBe(false);
    expect(added('Nam nói “Chốt giá.” Thống nhất ngay.')).toBe(false);
    expect(added('Nam nói «Chốt giá.» Thống nhất ngay.')).toBe(false);
    expect(added('Nam hỏi “Chốt giá?” Thống nhất ngay.')).toBe(false);
  });

  it('the first word inside an opening quote', () => {
    expect(added('Nam nói “Chốt giá ngay” rồi họp.')).toBe(false);
  });

  it('reads a name in a one-word quote, and an item mark that is not at the start of a line', () => {
    expect(added('Gửi báo giá cho "Hùng" ngay.')).toBe(true);
    expect(added('Gửi cho khách hàng “Hùng” ngay.')).toBe(true);
    expect(addsName('"Hùng"', source, { prose: true, firstWordCounts: true })).toBe(true);
    expect(added('Ta gặp (1) Hùng ở đó.')).toBe(true);
    expect(added('Nói (b) Hùng gửi.')).toBe(true);
    expect(added('Có một vấn đề (a) Long gửi.')).toBe(true);
  });

  it('still reads a name behind a marker, a quote or a colon', () => {
    expect(added('- Gửi báo giá cho Hùng.')).toBe(true);
    expect(added('Quyết định: Gửi cho anh Hùng Long.')).toBe(true);
    expect(added('Họp xong\nGửi báo giá cho Hùng.')).toBe(true);
    expect(added('Nam nói “Chốt giá.” Gửi cho Hùng.')).toBe(true);
    expect(added('Nam nói “Phạm Văn Long duyệt giá”.')).toBe(true);
  });

  it('keeps reading a plain mid-sentence name the way the translation does', () => {
    expect(addsName('Quyết định: Gửi cho anh Hùng.', source)).toBe(true);
    // Without prose a marker is a word and the line start is not known, as before.
    expect(addsName('- Thống nhất giá mới.', source)).toBe(true);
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
