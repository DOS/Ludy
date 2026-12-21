// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for client note-transcript-import utilities (#11025):
// C1/NFC Unicode hygiene, surrogate-safe clipping, <v ...> voice speaker scrubbing,
// case-insensitive and numeric HTML entity decoding, U+0130 index-safe tag stripping,
// grounded due-date extraction validation, filename/Markdown sanitization,
// MAX_UTTERANCES truncation/speaker gating, U+FFFD/invisible-only rejection, and singleton TextEncoder.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  NOTE_TRANSCRIPT_MAX_CHARS,
  NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX,
} from '@ludy/kernel-contract';
import {
  TranscriptFileValidationError,
  buildClientTranscriptProposalPreview,
  decodeTranscriptFileBytes,
  extractGroundedDueDate,
  formatTranscriptNoteMarkdown,
  measureUtf8Bytes,
  parseTranscriptLinearClient,
  suggestTranscriptTitleFromFilename,
} from '../src/lib/note-transcript-import.ts';

const APP_ROOT = join(import.meta.dirname, '..');

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasDisallowedControlOrBidi(value: string, allowNewline = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewline && code === 0x0a) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x200b || code === 0x2014 || code === 0x2028 || code === 0x2029 || code === 0x202e) return true;
  }
  return false;
}

describe('note-transcript-import hardening (#11025): C1/NFC hygiene and surrogate-safe clipping', () => {
  it('strips C1 control characters and normalizes macOS NFD Vietnamese speakers and action prefixes to NFC', () => {
    const nfdSpeaker = 'Nguyễn An'.normalize('NFD');
    const nfcSpeaker = 'Nguyễn An'.normalize('NFC');
    const nfdPrefix = 'Việc cần làm'.normalize('NFD');
    const nfdPronoun = 'Tôi sẽ'.normalize('NFD');

    const transcript = [
      `${nfdSpeaker}\u0080: ${nfdPrefix}: Gửi báo\u0085cáo Q4 trước 2026-12-20.`,
      `${nfcSpeaker}\u009b: ${nfdPronoun} rà soát hợp đồng\u009fngày mai.`,
    ].join('\n');

    const parsed = parseTranscriptLinearClient(transcript, 'txt');
    expect(parsed.speakers).toEqual([nfcSpeaker]);
    expect(parsed.speakers[0]).toBe(nfcSpeaker);
    expect(parsed.plainText).not.toMatch(/[\u0080-\u009f]/);

    const preview = buildClientTranscriptProposalPreview({
      transcript,
      titleHint: `${'Họp triển khai'.normalize('NFD')}\u0085\u2014Q4`,
      today: '2026-12-15',
      language: 'vi',
    });
    expect(preview.title).toBe('Họp triển khai Q4'.normalize('NFC'));
    expect(preview.speakers).toEqual([nfcSpeaker]);
    expect(preview.actionItems).toEqual([
      {
        title: 'Gửi báo cáo Q4 trước 2026-12-20.',
        speaker: nfcSpeaker,
        dueOn: '2026-12-20',
      },
      {
        title: 'Rà soát hợp đồng ngày mai.',
        speaker: nfcSpeaker,
        dueOn: '2026-12-16',
      },
    ]);
  });

  it('never splits UTF-16 surrogate pairs when clipping filenames, speakers, transcripts, or Markdown bodies', () => {
    const titlePrefix = 'a'.repeat(NOTE_TITLE_MAX - 1);
    const clippedTitle = suggestTranscriptTitleFromFilename(`${titlePrefix}\u{1F680}extra.vtt`);
    expect(clippedTitle.length).toBeLessThanOrEqual(NOTE_TITLE_MAX);
    expect(hasLoneSurrogate(clippedTitle)).toBe(false);

    const speakerPrefix = 'S'.repeat(NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX - 1);
    const parsedSpeaker = parseTranscriptLinearClient(
      `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<v ${speakerPrefix}\u{1F680}tail>Cần gửi báo cáo.</v>`,
      'vtt',
    );
    expect(parsedSpeaker.speakers[0]?.length ?? 0).toBeLessThanOrEqual(NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX);
    expect(hasLoneSurrogate(parsedSpeaker.speakers[0] ?? '')).toBe(false);

    const longTranscript = `${'a'.repeat(NOTE_TRANSCRIPT_MAX_CHARS - 1)}\u{1F680}tail`;
    const parsedLong = parseTranscriptLinearClient(longTranscript, 'txt');
    expect(parsedLong.truncated).toBe(true);
    expect(hasLoneSurrogate(parsedLong.plainText)).toBe(false);

    const probe = formatTranscriptNoteMarkdown({
      summary: '',
      bullets: ['x'],
      decisions: [],
      actionItems: [],
      speakers: [],
      detectedFormat: 'txt',
      language: 'en',
    });
    const prefixLen = probe.length - 1;
    const fillerLen = NOTE_BODY_MAX - 3 - prefixLen - 1;
    const md = formatTranscriptNoteMarkdown({
      summary: '',
      bullets: [`${'b'.repeat(fillerLen)}\u{1F680}overflow-tail`],
      decisions: [],
      actionItems: [],
      speakers: [],
      detectedFormat: 'txt',
      language: 'en',
    });
    expect(md.length).toBeLessThanOrEqual(NOTE_BODY_MAX);
    expect(md.endsWith('...')).toBe(true);
    expect(hasLoneSurrogate(md)).toBe(false);
  });
});

describe('note-transcript-import hardening (#11025): <v ...> scrubbing, entities, and U+0130 tag stripping', () => {
  it('scrubs HTML tags and case-insensitive or numeric entities inside <v ...> voice speaker names', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:04.000',
      '<v Lan&lt;script&gt;alert(1)&lt;/script&gt;>Gửi tài liệu trước 2026-12-20.</v>',
      '',
      '00:00:05.000 --> 00:00:08.000',
      '<v &LT;IFRAME src="evil"&GT;leak&LT;/IFRAME&GT;>Không để lọt tên giả.</v>',
      '',
      '00:00:09.000 --> 00:00:12.000',
      '<v.loud Minh&#60;script&#62;steal()&#60;/script&#62;>Hoàn tất báo giá.</v>',
      '',
      '00:00:13.000 --> 00:00:16.000',
      '<v &#x3c;svg onload=alert(1)&#x3e;boom&#x3c;/svg&#x3e;Hà>Kiểm tra tiến độ.</v>',
    ].join('\n');

    const parsed = parseTranscriptLinearClient(vtt, 'vtt');
    expect(parsed.speakers).toEqual(['Lan', 'Minh', 'Hà']);
    expect(parsed.utterances).toEqual([
      { speaker: 'Lan', text: 'Gửi tài liệu trước 2026-12-20.' },
      { speaker: null, text: 'Không để lọt tên giả.' },
      { speaker: 'Minh', text: 'Hoàn tất báo giá.' },
      { speaker: 'Hà', text: 'Kiểm tra tiến độ.' },
    ]);
    expect(parsed.plainText).not.toContain('alert');
    expect(parsed.plainText).not.toContain('steal');
    expect(parsed.plainText).not.toContain('IFRAME');
    expect(parsed.plainText).not.toContain('boom');
  });

  it('preserves exact UTF-16 offsets when U+0130 precedes dangerous tags and decodes case-insensitive/numeric entities', () => {
    const dottedI = '\u0130'.repeat(12);
    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:04.000',
      `<v Lan>${dottedI}<SCRIPT>alert("u0130")</SCRIPT>Nội dung sạch.</v>`,
      '',
      '00:00:05.000 --> 00:00:08.000',
      `<v Lan>${dottedI}&LT;SCRIPT&GT;alert("upper-entity")&LT;/SCRIPT&GT; &#60;iframe src=x&#62;bad&#60;/iframe&#62; &#x3C;style&#x3E;body{}&#x3c;/style&#x3e;An toàn.</v>`,
      '',
      '00:00:09.000 --> 00:00:12.000',
      '<v Lan><script>const decoy = "</scripted>"; alert("decoy")</script>Giữ nguyên &amp;lt;tag&amp;gt; và &toString;.</v>',
    ].join('\n');

    const parsed = parseTranscriptLinearClient(vtt, 'vtt');
    expect(parsed.plainText).not.toContain('alert');
    expect(parsed.plainText).not.toContain('u0130');
    expect(parsed.plainText).not.toContain('upper-entity');
    expect(parsed.plainText).not.toContain('body{}');
    expect(parsed.plainText).not.toContain('decoy');
    expect(parsed.utterances[0]?.text).toBe(`${dottedI} Nội dung sạch.`);
    expect(parsed.utterances[1]?.text).toBe(`${dottedI} An toàn.`);
    expect(parsed.utterances[2]?.text).toBe('Giữ nguyên &lt;tag&gt; và &toString;.');

    // Numeric entities for bidi/em-dash must never decode into raw control/bidi/em-dash characters.
    const rawEntityCue = parseTranscriptLinearClient('Lan: Kiểm tra &#x202e; và &#x2014; nhé.', 'txt');
    expect(rawEntityCue.plainText).not.toContain('\u202e');
    expect(rawEntityCue.plainText).not.toContain('\u2014');

    // Unclosed closing dangerous tag fails closed to EOF instead of leaking trailing payload.
    const unclosedCloseTag = parseTranscriptLinearClient('Lan: Sạch <script>x</script   alert(9)', 'txt');
    expect(unclosedCloseTag.plainText).toBe('Lan: Sạch');
  });
});

describe('note-transcript-import hardening (#11025): grounded due-date validation', () => {
  it('requires valid today for relative and yearless dates while keeping explicit 4-digit dates working', () => {
    for (const invalidToday of ['', 'not-a-date', '2026-02-31', '1999-12-31']) {
      expect(extractGroundedDueDate('Gửi báo cáo trước 15/12', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Gửi báo cáo trước 15/12/26', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Gửi báo cáo 15 tháng 12', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất hôm nay', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất ngày mai', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất ngày kia', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất thứ Sáu', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất cuối tháng', invalidToday)).toBeNull();
      expect(extractGroundedDueDate('Hoàn tất cuối tháng 3', invalidToday)).toBeNull();

      expect(extractGroundedDueDate('Gửi trước 2026-12-25', invalidToday)).toBe('2026-12-25');
      expect(extractGroundedDueDate('Gửi trước 25/12/2026', invalidToday)).toBe('2026-12-25');
      expect(extractGroundedDueDate('Gửi ngày 25 tháng 12 năm 2026', invalidToday)).toBe('2026-12-25');
      expect(extractGroundedDueDate('Hoàn tất cuối tháng 2 năm 2028', invalidToday)).toBe('2028-02-29');
    }
  });

  it('rejects 3-digit and 5-digit years in DMY and VI dates instead of matching yearless prefixes', () => {
    expect(extractGroundedDueDate('Hạn cũ 15/12/202.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Hạn cũ 15-12-202.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Hạn cũ 15/12/20267.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Hạn cũ 15/12-2026.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Hạn cũ 15 tháng 3 năm 202.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Hạn cũ 15 tháng 3 năm 20267.', '2026-12-15')).toBeNull();

    // Still finds a later valid date after skipping a 3-digit year token.
    expect(extractGroundedDueDate('Bỏ 15/12/202, dời sang 20/12/2026.', '2026-12-15')).toBe('2026-12-20');
    expect(extractGroundedDueDate('Chốt 20/12/26.', '2026-12-15')).toBe('2026-12-20');
  });

  it('iterates VI_DATE_RE across all matches without shared lastIndex state and handles Vietnamese month phrases', () => {
    // Early invalid date must not hide a later valid VI date.
    expect(
      extractGroundedDueDate('Bỏ ngày 31 tháng 2 năm 2026, chốt lại 15 tháng 3 năm 2026.', '2026-01-10'),
    ).toBe('2026-03-15');
    expect(
      extractGroundedDueDate('Nhầm 30 tháng 2, chuyển sang 05 tháng 01.', '2026-12-16'),
    ).toBe('2027-01-05');

    // Repeated calls remain deterministic with zero shared regex lastIndex drift.
    for (let i = 0; i < 4; i += 1) {
      expect(extractGroundedDueDate('Chốt 18 tháng 4 năm 2026.', '2026-01-10')).toBe('2026-04-18');
    }

    // Vietnamese and English month-end phrases.
    expect(extractGroundedDueDate('Hoàn tất cuối tháng này để tháng sau triển khai.', '2026-12-15')).toBe(
      '2026-12-31',
    );
    expect(extractGroundedDueDate('Hoàn tất cuối tháng sau khi kiểm tra xong.', '2026-12-15')).toBe('2026-12-31');
    expect(extractGroundedDueDate('Gửi báo cáo cuối tháng sau.', '2026-12-15')).toBe('2027-01-31');
    expect(extractGroundedDueDate('Gửi báo cáo cuối tháng tới.', '2026-12-15')).toBe('2027-01-31');
    expect(extractGroundedDueDate('Gửi báo cáo cuối tháng 2.', '2026-12-15')).toBe('2027-02-28');
    expect(extractGroundedDueDate('Gửi báo cáo cuối tháng 2 năm 2028.', '2026-12-15')).toBe('2028-02-29');
    expect(extractGroundedDueDate('Báo cáo cuối tháng 13 không tồn tại.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Báo cáo cuối tháng trước đã xong.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Báo cáo cuối tháng 3 năm 202.', '2026-12-15')).toBeNull();
    expect(extractGroundedDueDate('Finish by end of this month, next month we audit.', '2026-12-15')).toBe(
      '2026-12-31',
    );
    expect(extractGroundedDueDate('Finish by end of next month.', '2026-12-15')).toBe('2027-01-31');
  });
});

describe('note-transcript-import hardening (#11025): filename and Markdown sanitization', () => {
  it('sanitizes filenames with controls, bidi overrides, C1 chars, em dashes, and macOS NFD text', () => {
    const rawName = `/Users/demo/${'Họp'.normalize('NFD')}\u202e_\u0085kế\u200b-hoạch\u2014Q4\u0007.vtt`;
    const title = suggestTranscriptTitleFromFilename(rawName);
    expect(title).toBe('Họp kế hoạch Q4'.normalize('NFC'));
    expect(hasDisallowedControlOrBidi(title)).toBe(false);
  });

  it('sanitizes all Markdown fields, strips speaker brackets, validates dueOn, and collapses newlines', () => {
    const md = formatTranscriptNoteMarkdown({
      summary: `${'Tóm tắt'.normalize('NFD')}\u2014dòng 1\n## Injected\u202e\u0085`,
      bullets: ['Điểm 1\n- [ ] Giả mạo\u2014x', '\u200b\u202e\u0085'],
      decisions: ['Chốt\r\nphương án\u009bA\u2014ok'],
      actionItems: [
        {
          title: 'Gửi hợp đồng\n- [ ] Evil\u2014ngay',
          speaker: 'Lan](https://evil.test)[PM]\u202e',
          dueOn: '2026-12-20',
        },
        {
          title: 'Rà soát hóa đơn',
          speaker: '[]',
          dueOn: '2026-02-31',
        },
        {
          title: 'Kiểm tra ngày lỗi',
          speaker: 'Minh',
          dueOn: '2026-12-20)\n- [ ] injected',
        },
        {
          title: '\u200b\u0080\u202e',
          speaker: 'Ghost',
          dueOn: '2026-12-20',
        },
      ],
      speakers: [`${'Nguyễn An'.normalize('NFD')}\u0085`, '\u200b\u202e'],
      detectedFormat: 'vtt',
      language: 'vi',
    });

    expect(md).toContain(`_Định dạng: VTT · Người tham gia: ${'Nguyễn An'.normalize('NFC')}_`);
    expect(md).toContain('## Tóm tắt\nTóm tắt dòng 1 ## Injected');
    expect(md).toContain('## Nội dung chính\n- Điểm 1 - [ ] Giả mạo x');
    expect(md).toContain('## Quyết định\n- Chốt phương án A ok');
    expect(md).toContain('- [ ] [Lan(https://evil.test)PM] Gửi hợp đồng - [ ] Evil ngay (2026-12-20)');
    expect(md).toContain('- [ ] Rà soát hóa đơn');
    expect(md).not.toContain('[] Rà soát hóa đơn');
    expect(md).not.toContain('2026-02-31');
    expect(md).toContain('- [ ] [Minh] Kiểm tra ngày lỗi');
    expect(md).not.toContain('injected');
    expect(md).not.toContain('Ghost');
    expect(hasDisallowedControlOrBidi(md, true)).toBe(false);
    expect(hasLoneSurrogate(md)).toBe(false);
  });
});

describe('note-transcript-import hardening (#11025): truncation, speaker gating, invisible files, and TextEncoder', () => {
  it('sets truncated on MAX_UTTERANCES overflow and prevents dropped utterances from leaking speakers', () => {
    const exactLines = Array.from({ length: 1_200 }, (_, idx) => `Lan: Dòng ${idx + 1}`);
    const exactParsed = parseTranscriptLinearClient(exactLines.join('\n'), 'txt');
    expect(exactParsed.utterances.length).toBe(1_200);
    expect(exactParsed.truncated).toBe(false);
    expect(exactParsed.speakers).toEqual(['Lan']);

    const overflowLines = [
      ...exactLines,
      'LeakedSpeaker: Dòng bị cắt 1',
      'AnotherLeaked: Dòng bị cắt 2',
    ];
    const overflowRaw = overflowLines.join('\n');
    expect(overflowRaw.length).toBeLessThan(NOTE_TRANSCRIPT_MAX_CHARS);

    const overflowParsed = parseTranscriptLinearClient(overflowRaw, 'txt');
    expect(overflowParsed.utterances.length).toBe(1_200);
    expect(overflowParsed.truncated).toBe(true);
    expect(overflowParsed.speakers).toEqual(['Lan']);
    expect(overflowParsed.speakers).not.toContain('LeakedSpeaker');
    expect(overflowParsed.speakers).not.toContain('AnotherLeaked');
  });

  it('rejects U+FFFD replacement characters and invisible-only UTF-8 files in decodeTranscriptFileBytes', () => {
    const replacementBytes = new TextEncoder().encode('Anh Minh: Xin \uFFFD chào');
    try {
      decodeTranscriptFileBytes(replacementBytes);
      expect.unreachable('Expected INVALID_ENCODING for U+FFFD');
    } catch (err) {
      expect(err).toBeInstanceOf(TranscriptFileValidationError);
      expect((err as TranscriptFileValidationError).code).toBe('INVALID_ENCODING');
    }

    const invisibleSamples = [
      '\u200b\u200c\u200d\u202e',
      '\u0080\u0085\u009b\u009f',
      '\u2800\u3164\uffa0\ufeff',
      '\u2014\u0007\u2028\u2029',
    ];
    for (const sample of invisibleSamples) {
      const bytes = new TextEncoder().encode(sample);
      try {
        decodeTranscriptFileBytes(bytes);
        expect.unreachable('Expected EMPTY_FILE for invisible-only bytes');
      } catch (err) {
        expect(err).toBeInstanceOf(TranscriptFileValidationError);
        expect((err as TranscriptFileValidationError).code).toBe('EMPTY_FILE');
      }
    }
  });

  it('measures UTF-8 byte lengths accurately using a module-level TextEncoder singleton', () => {
    const ctorSpy = vi.spyOn(globalThis, 'TextEncoder');
    try {
      expect(measureUtf8Bytes('abc')).toBe(3);
      expect(measureUtf8Bytes('Xin chào')).toBe(9);
      expect(measureUtf8Bytes('\u{1F680}')).toBe(4);
      expect(ctorSpy).not.toHaveBeenCalled();
    } finally {
      ctorSpy.mockRestore();
    }
  });

  it('keeps note-transcript-import.ts free of literal em dashes', () => {
    const source = readFileSync(join(APP_ROOT, 'src/lib/note-transcript-import.ts'), 'utf8');
    expect(source).not.toContain('\u2014');
  });
});
