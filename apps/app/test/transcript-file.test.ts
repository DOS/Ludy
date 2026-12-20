// SPDX-License-Identifier: AGPL-3.0-only
// The transcript file a recorder picks on the new meeting form (Meetings #6177): the format a name says, the title made from it, and the answer for a file the parser reads or refuses.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  TRANSCRIPT_FILE_BODY_MAX,
  TRANSCRIPT_FILE_BYTES_MAX,
} from '@ludy/kernel-contract';
import {
  checkDocxTranscriptSize,
  isDocxTranscriptFile,
  needsServerTranscriptExtract,
  parseExtractedTranscriptText,
  readTranscriptFile,
  titleFromFileName,
  transcriptExtractProblemOf,
  transcriptFileFormat,
  unsupportedDocumentProblem,
} from '../src/lib/transcript-file.ts';

const file = (name: string, text: string): File => new File([text], name, { type: 'text/plain' });

function mockFile(overrides: { name: string; size: number; text?: () => Promise<string> }): File {
  return {
    name: overrides.name,
    size: overrides.size,
    text: overrides.text ?? (async () => ''),
  } as unknown as File;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('transcriptFileFormat, extension classifiers, and titleFromFileName', () => {
  it('reads the format from the extension, in any case, and nothing else', () => {
    expect(transcriptFileFormat('hop.vtt')).toBe('vtt');
    expect(transcriptFileFormat('HOP.SRT')).toBe('srt');
    expect(transcriptFileFormat(' ghi chú.txt ')).toBe('txt');
    expect(transcriptFileFormat('C:\\fakepath\\hop.vtt')).toBe('vtt');
    expect(transcriptFileFormat('/tmp/v1.2.srt')).toBe('srt');
    expect(transcriptFileFormat('hop.docx')).toBeNull();
    expect(transcriptFileFormat('hop.vtt.exe')).toBeNull();
    expect(transcriptFileFormat('vtt')).toBeNull();
  });

  it('rejects dot-only hidden names and control, NUL, bidi, or lone-surrogate names in all classifiers', () => {
    for (const bad of [
      '.vtt',
      ' .vtt ',
      'dir/.vtt',
      'C:\\fakepath\\.txt',
      '..vtt',
      '. .vtt',
      '...txt',
      'foo.txt\u0000',
      'foo\n.txt',
      'meeting\u202evtt.exe',
      'meeting\u202e.vtt',
      'meeting\ud800.vtt',
      'hop.vtt/',
      '',
      '   ',
    ]) {
      expect(transcriptFileFormat(bad), `transcriptFileFormat(${JSON.stringify(bad)})`).toBeNull();
    }

    expect(needsServerTranscriptExtract('.pdf')).toBe(false);
    expect(needsServerTranscriptExtract('/.docx')).toBe(false);
    expect(needsServerTranscriptExtract('dir/.pdf')).toBe(false);
    expect(needsServerTranscriptExtract('hop.pdf\u0000')).toBe(false);
    expect(needsServerTranscriptExtract('hop\u202e.docx')).toBe(false);
    expect(needsServerTranscriptExtract('C:\\fakepath\\hop.pdf')).toBe(true);
    expect(needsServerTranscriptExtract(' ghi chú.docx ')).toBe(true);

    expect(isDocxTranscriptFile('.docx')).toBe(false);
    expect(isDocxTranscriptFile('/.docx')).toBe(false);
    expect(isDocxTranscriptFile('hop.docx\u0000')).toBe(false);
    expect(isDocxTranscriptFile('hop\u202e.docx')).toBe(false);
    expect(isDocxTranscriptFile('C:\\fakepath\\hop.docx')).toBe(true);

    expect(unsupportedDocumentProblem('.doc')).toBeNull();
    expect(unsupportedDocumentProblem('dir/.docm')).toBeNull();
    expect(unsupportedDocumentProblem('legacy.doc\u0000')).toBeNull();
    expect(unsupportedDocumentProblem('legacy\u202e.dotm')).toBeNull();
    expect(unsupportedDocumentProblem('C:\\fakepath\\legacy.doc')).toBe('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
  });

  it('makes a meeting name of the file name and hardens paths, spaces, bidi/controls, and surrogate boundaries', () => {
    expect(titleFromFileName('hop_giao_ban__thang_12.vtt')).toBe('hop giao ban thang 12');
    expect(titleFromFileName('Họp khách hàng.TXT')).toBe('Họp khách hàng');
    expect(titleFromFileName(`${'a'.repeat(300)}.srt`)).toHaveLength(200);

    // Trailing spaces must be trimmed before extension removal.
    expect(titleFromFileName(' ghi chú.txt ')).toBe('ghi chú');
    // Directory prefixes (Windows and POSIX) must be stripped.
    expect(titleFromFileName('C:\\fakepath\\hop_tuan_12.vtt')).toBe('hop tuan 12');
    expect(titleFromFileName('/tmp/uploads/ghi_chu.pdf')).toBe('ghi chu');
    expect(titleFromFileName('C:\\fakepath\\')).toBe('');
    expect(titleFromFileName('.vtt')).toBe('');

    // Control, NUL, bidi-override, invisible chars, and lone surrogates are stripped while preserving astral pairs and NFC Vietnamese.
    expect(titleFromFileName('hop\u202evtt.txt')).toBe('hopvtt');
    expect(titleFromFileName('hop\u0000_tuan\u200b.vtt')).toBe('hop tuan');
    expect(titleFromFileName('hop\tcuoi\ntuan.srt')).toBe('hop cuoi tuan');
    expect(titleFromFileName('hop\ud800😀\udc00.txt')).toBe('hop😀');
    expect(titleFromFileName('ghi chu\u0301.txt')).toBe('ghi chú');

    // Truncation at 200 UTF-16 units never splits a surrogate pair or leaves trailing whitespace.
    const splitBoundary = titleFromFileName(`${'a'.repeat(199)}😀b.txt`);
    expect(splitBoundary).toBe('a'.repeat(199));
    expect(/\p{Cs}/u.test(splitBoundary)).toBe(false);

    const exactPairBoundary = titleFromFileName(`${'a'.repeat(198)}😀b.txt`);
    expect(exactPairBoundary).toBe(`${'a'.repeat(198)}😀`);
    expect(exactPairBoundary).toHaveLength(200);

    const spaceBeforePair = titleFromFileName(`${'a'.repeat(198)} 😀.txt`);
    expect(spaceBeforePair).toBe('a'.repeat(198));

    const trailingSpaceAtLimit = titleFromFileName(`${'a'.repeat(199)} b.txt`);
    expect(trailingSpaceAtLimit).toBe('a'.repeat(199));
  });
});

describe('checkDocxTranscriptSize and transcriptExtractProblemOf', () => {
  it('fails closed on NaN, negative, zero, and Infinity sizes', () => {
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: Number.NaN }))).toBe('TRANSCRIPT_EXTRACT_NO_FILE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: -1 }))).toBe('TRANSCRIPT_EXTRACT_NO_FILE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: Number.NEGATIVE_INFINITY }))).toBe('TRANSCRIPT_EXTRACT_NO_FILE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: 0 }))).toBe('TRANSCRIPT_EXTRACT_NO_FILE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: Number.POSITIVE_INFINITY }))).toBe('TRANSCRIPT_EXTRACT_TOO_LARGE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: TRANSCRIPT_EXTRACT_MAX_BYTES + 1 }))).toBe('TRANSCRIPT_EXTRACT_TOO_LARGE');
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: TRANSCRIPT_EXTRACT_MAX_BYTES }))).toBeNull();
    expect(checkDocxTranscriptSize(mockFile({ name: 'a.docx', size: 1 }))).toBeNull();
  });

  it('safely maps known error codes and never throws on hostile error objects', () => {
    expect(transcriptExtractProblemOf({ code: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD' })).toBe('TRANSCRIPT_EXTRACT_PDF_PASSWORD');
    expect(transcriptExtractProblemOf({ code: 'RATE_LIMITED' })).toBe('RATE_LIMITED');
    expect(transcriptExtractProblemOf({ code: 'TRANSCRIPT_EXTRACT_TIMEOUT' })).toBe('TRANSCRIPT_EXTRACT_TIMEOUT');
    expect(transcriptExtractProblemOf({ code: 'UNKNOWN_CODE' })).toBe('TRANSCRIPT_EXTRACT_FAILED');
    expect(transcriptExtractProblemOf({ code: '__proto__' })).toBe('TRANSCRIPT_EXTRACT_FAILED');
    expect(transcriptExtractProblemOf({ code: 'toString' })).toBe('TRANSCRIPT_EXTRACT_FAILED');
    expect(transcriptExtractProblemOf(null)).toBe('TRANSCRIPT_EXTRACT_FAILED');
    expect(transcriptExtractProblemOf(undefined)).toBe('TRANSCRIPT_EXTRACT_FAILED');
    expect(transcriptExtractProblemOf('RATE_LIMITED')).toBe('TRANSCRIPT_EXTRACT_FAILED');

    const throwingGetter = Object.defineProperty({}, 'code', {
      get() {
        throw new Error('getter exploded');
      },
    });
    expect(transcriptExtractProblemOf(throwingGetter)).toBe('TRANSCRIPT_EXTRACT_FAILED');

    const throwingProxy = new Proxy({}, {
      get() {
        throw new TypeError('proxy revoked');
      },
    });
    expect(transcriptExtractProblemOf(throwingProxy)).toBe('TRANSCRIPT_EXTRACT_FAILED');
  });
});

describe('parseExtractedTranscriptText', () => {
  it('fast-paths oversized strings without calling JSON.stringify and rejects non-string inputs', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const huge = 'a'.repeat(TRANSCRIPT_FILE_BODY_MAX + 10);
    expect(parseExtractedTranscriptText('big.docx', huge, 'Speaker')).toEqual({
      ok: false,
      problem: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG',
    });
    expect(stringifySpy).not.toHaveBeenCalled();

    expect(parseExtractedTranscriptText('bad.docx', null as unknown as string, 'Speaker')).toEqual({
      ok: false,
      problem: 'TRANSCRIPT_EXTRACT_FAILED',
    });
    expect(parseExtractedTranscriptText('bad.docx', undefined as unknown as string, 'Speaker')).toEqual({
      ok: false,
      problem: 'TRANSCRIPT_EXTRACT_FAILED',
    });
    expect(parseExtractedTranscriptText('bad.docx', 123 as unknown as string, 'Speaker')).toEqual({
      ok: false,
      problem: 'TRANSCRIPT_EXTRACT_FAILED',
    });
  });

  it('still enforces encoded JSON byte cap for quote-heavy strings under raw length cap', () => {
    const quotes = '"'.repeat(TRANSCRIPT_FILE_BYTES_MAX - 1_000);
    expect(parseExtractedTranscriptText('quotes.docx', quotes, 'Speaker')).toEqual({
      ok: false,
      problem: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG',
    });
  });
});

describe('readTranscriptFile', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nLan: Xin chào\n\n00:00:04.000 --> 00:00:05.000\nLan: Tạm biệt\n';

  it('counts the turns of a good file and keeps its text and format', async () => {
    const read = await readTranscriptFile(file('hop.vtt', vtt), 'Người nói');
    expect(read).toMatchObject({ ok: true, file: { name: 'hop.vtt', format: 'vtt', count: 2, estimated: false, text: vtt } });
  });

  it('says a text file with no times has estimated ones', async () => {
    const read = await readTranscriptFile(file('ghi.txt', 'Lan: một\nMinh: hai\nLan: ba\n'), 'Speaker');
    expect(read).toMatchObject({ ok: true, file: { format: 'txt', count: 3, estimated: true } });
  });

  it('names the problem of a refused file', async () => {
    expect(await readTranscriptFile(file('hop.docx', vtt), 'x')).toEqual({ ok: false, problem: 'type' });
    expect(await readTranscriptFile(file('.vtt', vtt), 'x')).toEqual({ ok: false, problem: 'type' });
    expect(await readTranscriptFile(file('hop.vtt', 'không có dòng đầu'), 'x')).toEqual({ ok: false, problem: 'NO_HEADER' });
    expect(await readTranscriptFile(file('hop.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<script>x</script>'), 'x')).toEqual({ ok: false, problem: 'MARKUP' });
    expect(await readTranscriptFile(file('hop.txt', 'a\u{fffd}b'), 'x')).toEqual({ ok: false, problem: 'NOT_TEXT' });
    expect(await readTranscriptFile(file('hop.txt', '   \n'), 'x')).toEqual({ ok: false, problem: 'EMPTY' });
    expect(await readTranscriptFile(file('empty.txt', ''), 'x')).toEqual({ ok: false, problem: 'EMPTY' });
  });

  it('returns read problem when file.text() rejects or file.size is non-finite or negative', async () => {
    const unreadable = mockFile({
      name: 'hop.vtt',
      size: 64,
      text: async () => {
        throw new DOMException('Permission denied', 'NotReadableError');
      },
    });
    expect(await readTranscriptFile(unreadable, 'Speaker')).toEqual({ ok: false, problem: 'read' });

    const nonStringText = mockFile({
      name: 'hop.txt',
      size: 16,
      text: async () => null as unknown as string,
    });
    expect(await readTranscriptFile(nonStringText, 'Speaker')).toEqual({ ok: false, problem: 'read' });

    for (const badSize of [Number.NaN, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      const textSpy = vi.fn(async () => vtt);
      const bad = mockFile({ name: 'hop.vtt', size: badSize, text: textSpy });
      expect(await readTranscriptFile(bad, 'Speaker'), `size=${String(badSize)}`).toEqual({ ok: false, problem: 'read' });
      expect(textSpy).not.toHaveBeenCalled();
    }
  });

  it('refuses a file over the size limit without reading it, and a text whose JSON would not fit the request', async () => {
    const big = new File([new Uint8Array(TRANSCRIPT_FILE_BYTES_MAX + 1)], 'lon.txt');
    expect(await readTranscriptFile(big, 'x')).toEqual({ ok: false, problem: 'size' });
    // Under the size limit, but every character is a quote and takes two bytes in the JSON body.
    const quotes = file('trich.txt', '"'.repeat(TRANSCRIPT_FILE_BYTES_MAX - 1_000));
    expect(await readTranscriptFile(quotes, 'x')).toEqual({ ok: false, problem: 'size' });

    // Oversized text returned from a file with a misleading small size short-circuits before JSON.stringify.
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const spoofed = mockFile({
      name: 'spoof.txt',
      size: 10,
      text: async () => 'a'.repeat(TRANSCRIPT_FILE_BODY_MAX + 10),
    });
    expect(await readTranscriptFile(spoofed, 'x')).toEqual({ ok: false, problem: 'size' });
    expect(stringifySpy).not.toHaveBeenCalled();
  });
});
