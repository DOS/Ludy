// SPDX-License-Identifier: AGPL-3.0-only
// The transcript file a recorder picks on the new meeting form (Meetings #6177): the format a name says, the title made from it, and the answer for a file the parser reads or refuses.
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_FILE_BYTES_MAX } from '@ludy/kernel-contract';
import { readTranscriptFile, titleFromFileName, transcriptFileFormat } from '../src/lib/transcript-file.ts';

const file = (name: string, text: string): File => new File([text], name, { type: 'text/plain' });

describe('transcriptFileFormat and titleFromFileName', () => {
  it('reads the format from the extension, in any case, and nothing else', () => {
    expect(transcriptFileFormat('hop.vtt')).toBe('vtt');
    expect(transcriptFileFormat('HOP.SRT')).toBe('srt');
    expect(transcriptFileFormat(' ghi chú.txt ')).toBe('txt');
    expect(transcriptFileFormat('hop.docx')).toBeNull();
    expect(transcriptFileFormat('hop.vtt.exe')).toBeNull();
    expect(transcriptFileFormat('vtt')).toBeNull();
  });

  it('makes a meeting name of the file name', () => {
    expect(titleFromFileName('hop_giao_ban__thang_12.vtt')).toBe('hop giao ban thang 12');
    expect(titleFromFileName('Họp khách hàng.TXT')).toBe('Họp khách hàng');
    expect(titleFromFileName(`${'a'.repeat(300)}.srt`)).toHaveLength(200);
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
    expect(await readTranscriptFile(file('hop.vtt', 'không có dòng đầu'), 'x')).toEqual({ ok: false, problem: 'NO_HEADER' });
    expect(await readTranscriptFile(file('hop.vtt', 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<script>x</script>'), 'x')).toEqual({ ok: false, problem: 'MARKUP' });
    expect(await readTranscriptFile(file('hop.txt', 'a\u{fffd}b'), 'x')).toEqual({ ok: false, problem: 'NOT_TEXT' });
    expect(await readTranscriptFile(file('hop.txt', '   \n'), 'x')).toEqual({ ok: false, problem: 'EMPTY' });
  });

  it('refuses a file over the size limit without reading it, and a text whose JSON would not fit the request', async () => {
    const big = new File([new Uint8Array(TRANSCRIPT_FILE_BYTES_MAX + 1)], 'lon.txt');
    expect(await readTranscriptFile(big, 'x')).toEqual({ ok: false, problem: 'size' });
    // Under the size limit, but every character is a quote and takes two bytes in the JSON body.
    const quotes = file('trich.txt', '"'.repeat(TRANSCRIPT_FILE_BYTES_MAX - 1_000));
    expect(await readTranscriptFile(quotes, 'x')).toEqual({ ok: false, problem: 'size' });
  });
});
