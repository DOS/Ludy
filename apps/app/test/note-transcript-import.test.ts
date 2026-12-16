// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for client-side O(n) transcript parser, file validation, Markdown formatter,
// date provenance, and org-scoped notebook routing prefs (Wave 23 Slice 3, #9410, Refs #9407).
import { describe, expect, it } from 'vitest';
import { NOTE_BODY_MAX, NOTE_TRANSCRIPT_MAX_BYTES } from '@ludy/kernel-contract';
import {
  TranscriptFileValidationError,
  buildClientTranscriptProposalPreview,
  decodeTranscriptFileBytes,
  extractGroundedDueDate,
  formatTranscriptNoteMarkdown,
  parseTranscriptLinearClient,
  suggestTranscriptTitleFromFilename,
  transcriptFormatFromFilename,
  validateTranscriptUploadFile,
} from '../src/lib/note-transcript-import.ts';

describe('note-transcript-import client utilities (#9410)', () => {
  it('validates file extensions, size bounds, BOMs, NUL bytes, and malformed UTF-8', () => {
    expect(transcriptFormatFromFilename('weekly-sync.VTT')).toBe('vtt');
    expect(transcriptFormatFromFilename('client_call.srt')).toBe('srt');
    expect(transcriptFormatFromFilename('raw-notes.txt')).toBe('txt');
    expect(transcriptFormatFromFilename('malware.pdf')).toBeNull();
    expect(suggestTranscriptTitleFromFilename('C:\\tmp\\2026-12-15_kickoff-q4.vtt')).toBe('2026 12 15 kickoff q4');

    expect(() => validateTranscriptUploadFile({ name: 'bad.docx', size: 100 })).toThrow(TranscriptFileValidationError);
    expect(() => validateTranscriptUploadFile({ name: 'empty.vtt', size: 0 })).toThrow(TranscriptFileValidationError);
    expect(() =>
      validateTranscriptUploadFile({ name: 'huge.vtt', size: NOTE_TRANSCRIPT_MAX_BYTES + 1 }),
    ).toThrow(TranscriptFileValidationError);
    expect(validateTranscriptUploadFile({ name: 'ok.srt', size: 256 })).toBe('srt');

    // Strips UTF-8 BOM cleanly.
    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Anh Minh: Xin chào')]);
    expect(decodeTranscriptFileBytes(utf8Bom)).toBe('Anh Minh: Xin chào');

    // Rejects UTF-16 BOM, NUL bytes, and invalid UTF-8 sequences.
    expect(() => decodeTranscriptFileBytes(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toThrow(
      TranscriptFileValidationError,
    );
    expect(() => decodeTranscriptFileBytes(new Uint8Array([0x41, 0x00, 0x42]))).toThrow(TranscriptFileValidationError);
    expect(() => decodeTranscriptFileBytes(new Uint8Array([0xff, 0x80, 0x80]))).toThrow(TranscriptFileValidationError);
  });

  it('parses VTT, SRT, and speaker-prefixed raw transcripts strictly in linear O(n) time without HTML sinks', () => {
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      'Language: vi',
      '',
      '00:00:01.000 --> 00:00:04.000',
      '<v Anh Minh>Chốt triển khai giai đoạn 1 vào 2026-12-22.<iframe src="evil"></iframe> &lt;script&gt;alert(2)&lt;/script&gt;</v>',
      '',
      '00:00:05.000 --> 00:00:09.000',
      '<v Lan>Chào cả nhóm đã tham gia đúng giờ.</v>',
      '',
      '00:00:10.000 --> 00:00:14.000',
      '<v Lan>Action item: Lan sẽ gửi tài liệu hướng dẫn trước 2026-12-19.</v>',
    ].join('\n');

    const preview = buildClientTranscriptProposalPreview({
      transcript: vtt,
      titleHint: 'Họp triển khai Q4',
      today: '2026-12-15',
      language: 'vi',
    });
    expect(preview.detectedFormat).toBe('vtt');
    expect(preview.title).toBe('Họp triển khai Q4');
    expect(preview.speakers).toEqual(['Anh Minh', 'Lan']);
    expect(preview.speakers).not.toContain('Kind');
    expect(preview.speakers).not.toContain('Language');
    expect(preview.decisions.length).toBeGreaterThan(0);
    expect(preview.actionItems[0]).toEqual({
      title: 'Lan sẽ gửi tài liệu hướng dẫn trước 2026-12-19.',
      speaker: 'Lan',
      dueOn: '2026-12-19',
    });
    expect(preview.summary).not.toContain('iframe');
    expect(preview.summary).not.toContain('<script>');
    expect(preview.summary).not.toContain('alert(2)');

    // Adversarial worst-case nested unclosed `<` tags under max char bound completes in < 150ms.
    const hostile = `<v Test>${'<'.repeat(30)} line ${'z'.repeat(80)}\n`.repeat(1000);
    const t0 = Date.now();
    const parsed = parseTranscriptLinearClient(hostile, 'vtt');
    expect(Date.now() - t0).toBeLessThan(150);
    expect(parsed.utterances.length).toBeGreaterThan(0);

    // Raw timestamps without milliseconds strip cleanly without corrupting speaker labels.
    const rawTsPreview = buildClientTranscriptProposalPreview({
      transcript: '[00:10] **Tùng**: Cần kiểm tra tồn kho trước ngày kia\n01:25:30 Hà: Đã chốt phương án.',
      today: '2026-12-15',
      language: 'vi',
    });
    expect(rawTsPreview.detectedFormat).toBe('txt');
    expect(rawTsPreview.speakers).toEqual(['Tùng', 'Hà']);
    expect(rawTsPreview.decisions).toEqual(['Hà: Đã chốt phương án.']);
    expect(rawTsPreview.actionItems[0]?.speaker).toBe('Tùng');
    expect(rawTsPreview.actionItems[0]?.dueOn).toBe('2026-12-17');

    // Multi-line speaker header (`Lan 00:10\nCần gửi báo cáo ngày mai.`) preserves speaker attribution across lines.
    const headerSpeakerPreview = buildClientTranscriptProposalPreview({
      transcript: 'Lan 00:10\nCần gửi báo cáo ngày mai.',
      today: '2026-12-15',
      language: 'vi',
    });
    expect(headerSpeakerPreview.speakers).toEqual(['Lan']);
    expect(headerSpeakerPreview.actionItems).toEqual([
      { title: 'Cần gửi báo cáo ngày mai.', speaker: 'Lan', dueOn: '2026-12-16' },
    ]);

    // Keeps decision prefix when VTT cue already captures <v Speaker>, and matches server action phrases cleanly.
    const vttDecisionAndAction = buildClientTranscriptProposalPreview({
      transcript: [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:04.000',
        '<v Lan>Chốt: Dùng nhà cung cấp A.</v>',
        '',
        '00:00:05.000 --> 00:00:09.000',
        '<v Anh Minh>Cần hoàn tất tài liệu trước 2026-12-25.</v>',
        '',
        '00:00:10.000 --> 00:00:14.000',
        '<v Lan>Cần cập nhật thủ tục đăng ký.</v>',
      ].join('\n'),
      today: '2026-12-15',
      language: 'vi',
    });
    expect(vttDecisionAndAction.speakers).toEqual(['Lan', 'Anh Minh']);
    expect(vttDecisionAndAction.decisions).toEqual(['Lan: Chốt: Dùng nhà cung cấp A.']);
    expect(vttDecisionAndAction.actionItems).toEqual([
      {
        title: 'Cần hoàn tất tài liệu trước 2026-12-25.',
        speaker: 'Anh Minh',
        dueOn: '2026-12-25',
      },
      {
        title: 'Cần cập nhật thủ tục đăng ký.',
        speaker: 'Lan',
        dueOn: null,
      },
    ]);
    // Splits multi-speaker voice tags inside the same WebVTT cue (both multi-line and inline).
    const multiSpeakerVtt = buildClientTranscriptProposalPreview({
      transcript: [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:06.000',
        '<v Lan>Cần gửi báo cáo ngày mai.</v>',
        '<v Minh>Cần kiểm tra tồn kho.</v>',
        '',
        '00:00:07.000 --> 00:00:10.000',
        '<v Tùng>Chốt phương án A.</v> <v Hà>Sẽ bàn giao thiết kế trước 2026-12-24.</v>',
      ].join('\n'),
      today: '2026-12-15',
      language: 'vi',
    });
    expect(multiSpeakerVtt.speakers).toEqual(['Lan', 'Minh', 'Tùng', 'Hà']);
    expect(multiSpeakerVtt.decisions).toEqual(['Tùng: Chốt phương án A.']);
    expect(multiSpeakerVtt.actionItems).toEqual([
      { title: 'Cần gửi báo cáo ngày mai.', speaker: 'Lan', dueOn: '2026-12-16' },
      { title: 'Cần kiểm tra tồn kho.', speaker: 'Minh', dueOn: null },
      { title: 'Sẽ bàn giao thiết kế trước 2026-12-24.', speaker: 'Hà', dueOn: '2026-12-24' },
    ]);

    // Splits plain-text speaker switches inside one SRT cue while joining unprefixed continuation lines.
    const multiSpeakerSrt = buildClientTranscriptProposalPreview({
      transcript: [
        '1',
        '00:00:01,000 --> 00:00:05,000',
        'Lan: Cần gửi báo cáo.',
        'Minh: Cần kiểm tra tồn kho.',
        '',
        '2',
        '00:00:06,000 --> 00:00:10,000',
        'Hà: Nhóm kỹ thuật sẽ',
        'hoàn tất hợp đồng ngày mai.',
      ].join('\n'),
      today: '2026-12-15',
      language: 'vi',
    });
    expect(multiSpeakerSrt.detectedFormat).toBe('srt');
    expect(multiSpeakerSrt.speakers).toEqual(['Lan', 'Minh', 'Hà']);
    expect(multiSpeakerSrt.actionItems).toEqual([
      { title: 'Cần gửi báo cáo.', speaker: 'Lan', dueOn: null },
      { title: 'Cần kiểm tra tồn kho.', speaker: 'Minh', dueOn: null },
      { title: 'Nhóm kỹ thuật sẽ hoàn tất hợp đồng ngày mai.', speaker: 'Hà', dueOn: '2026-12-16' },
    ]);

    // Preserves voice speaker state when <v Speaker> and </v> tags sit on their own cue lines.
    const standaloneVoiceVtt = buildClientTranscriptProposalPreview({
      transcript: [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:05.000',
        '<v Lan>',
        'Cần gửi báo cáo.',
        '</v>',
        '<v Minh>',
        'Cần kiểm tra tồn kho.',
        '</v>',
        'Ghi chú chung cần rà soát lại.',
      ].join('\n'),
      today: '2026-12-16',
      language: 'vi',
    });
    expect(standaloneVoiceVtt.speakers).toEqual(['Lan', 'Minh']);
    expect(standaloneVoiceVtt.actionItems).toEqual([
      { title: 'Cần gửi báo cáo.', speaker: 'Lan', dueOn: null },
      { title: 'Cần kiểm tra tồn kho.', speaker: 'Minh', dueOn: null },
      { title: 'Ghi chú chung cần rà soát lại.', speaker: null, dueOn: null },
    ]);

    // Also preserves standalone <v Speaker> / </v> state when forced to raw txt mode.
    const standaloneVoiceTxt = parseTranscriptLinearClient(
      ['<v Lan>', 'Cần gửi báo cáo.', '</v>', '<v Minh>', 'Cần kiểm tra tồn kho.', '</v>'].join('\n'),
      'txt',
    );
    expect(standaloneVoiceTxt.speakers).toEqual(['Lan', 'Minh']);
    expect(standaloneVoiceTxt.utterances).toEqual([
      { speaker: 'Lan', text: 'Cần gửi báo cáo.' },
      { speaker: 'Minh', text: 'Cần kiểm tra tồn kho.' },
    ]);
  });

  it('extracts grounded due dates accurately and builds bounded Markdown without em dashes', () => {
    expect(extractGroundedDueDate('Hoàn thành vào ngày mai', '2026-12-15')).toBe('2026-12-16');
    expect(extractGroundedDueDate('Hoàn thành vào ngày kia', '2026-12-15')).toBe('2026-12-17');
    expect(extractGroundedDueDate('I will send the report the day after tomorrow', '2026-12-15')).toBe(
      '2026-12-17',
    );
    // Word-boundary weekday detection avoids matching "thủ tục" as "thứ tư" (Wednesday).
    expect(extractGroundedDueDate('Lan cần cập nhật thủ tục đăng ký', '2026-12-15')).toBeNull();
    // Next-week calculation on passed weekdays in the current week: Tue 2026-12-15 + "thứ Hai tuần sau" -> Mon 2026-12-21.
    expect(extractGroundedDueDate('Sẽ gửi báo cáo thứ Hai tuần sau', '2026-12-15')).toBe('2026-12-21');
    // Yearless DD/MM rollover across year boundary (Dec -> Jan).
    expect(extractGroundedDueDate('Cần gửi báo cáo trước 05/01', '2026-12-16')).toBe('2027-01-05');
    // Tuesday 2026-12-15 + "next Friday" / "thứ Sáu tuần sau" -> +10 days = 2026-12-25.
    expect(extractGroundedDueDate('Gửi báo giá thứ Sáu tuần sau', '2026-12-15')).toBe('2026-12-25');
    expect(extractGroundedDueDate('Send proposal next Friday', '2026-12-15')).toBe('2026-12-25');
    // Unrelated "next" (e.g. "Next step:") MUST NOT push Friday to next week.
    expect(extractGroundedDueDate('Next step: send the report Friday.', '2026-12-16')).toBe('2026-12-18');
    expect(extractGroundedDueDate('Send the report Friday next week.', '2026-12-16')).toBe('2026-12-25');
    // Full YYYY/MM/DD and single-digit YYYY-M-D match completely without DMY tail capture.
    expect(extractGroundedDueDate('Cần gửi báo cáo trước 2027/05/01.', '2026-12-16')).toBe('2027-05-01');
    expect(extractGroundedDueDate('Submit before 2027-5-1.', '2026-12-16')).toBe('2027-05-01');
    expect(extractGroundedDueDate('Deadline 30/02/2026', '2026-12-15')).toBeNull();

    const md = formatTranscriptNoteMarkdown({
      summary: 'Thống nhất lộ trình bàn giao.',
      bullets: ['Khối kỹ thuật xong API'],
      decisions: ['Chốt ngày phát hành 20/12'],
      actionItems: [{ title: 'Kiểm thử toàn luồng', speaker: 'Lan', dueOn: '2026-12-18' }],
      speakers: ['Anh Minh', 'Lan'],
      detectedFormat: 'vtt',
      language: 'vi',
    });

    expect(md).toContain('_Định dạng: VTT · Người tham gia: Anh Minh, Lan_');
    expect(md).toContain('## Tóm tắt\nThống nhất lộ trình bàn giao.');
    expect(md).toContain('## Quyết định\n- Chốt ngày phát hành 20/12');
    expect(md).toContain('- [ ] [Lan] Kiểm thử toàn luồng (2026-12-18)');
    expect(md).not.toContain('\u2014');
    expect(md.length).toBeLessThanOrEqual(NOTE_BODY_MAX);
  });
});
