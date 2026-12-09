// SPDX-License-Identifier: AGPL-3.0-only
// What an uploaded transcript file is, decided from its bytes, name and declared type without opening it (Meetings #7688, slice 1: .docx, slice 2: .pdf). The file is untrusted: a name or a type is never enough, a macro-enabled or
// old-format Word file is refused on its own code, and a file whose bytes disagree with its name is refused, never guessed.
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_EXTRACT_MAX_BYTES } from '@ludy/kernel-contract';
import { DomainError, tmpKey } from '@ludy/kernel-runtime';
import { classifyTranscriptUpload, transcriptExtractBlobKey, transcriptExtractCommands, transcriptExtractQueries } from '../src/transcript-extract.ts';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
const zip = (extra = 0) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...Array.from({ length: 8 + extra }, () => 1)]);
const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
const pdf = new TextEncoder().encode('%PDF-1.7\n%âãÏÓ\n');
const text = new TextEncoder().encode('Lan: Xin chào\nMinh: Chào chị\n');

function refusal(bytes: Uint8Array, name: string, mime: string | null): DomainError {
  try {
    classifyTranscriptUpload(bytes, name, mime);
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('classifyTranscriptUpload (#7688)', () => {
  it('takes the ZIP magic with a .docx name and an empty, binary, ZIP or Word type, in any case', () => {
    for (const mime of ['', null, undefined, 'application/octet-stream', 'application/zip', 'application/x-zip-compressed', DOCX_MIME, `${DOCX_MIME}; charset=binary`, DOCX_MIME.toUpperCase()]) {
      expect(classifyTranscriptUpload(zip(), 'Biên bản họp.docx', mime), String(mime)).toEqual({ kind: 'docx', contentType: DOCX_MIME });
    }
    expect(classifyTranscriptUpload(zip(), 'HOP.DOCX', '').kind).toBe('docx');
    // The name is read from its last path segment, as a browser may send a path.
    expect(classifyTranscriptUpload(zip(), 'C:\\Users\\lan\\hop.docx', '').kind).toBe('docx');
  });

  it('refuses a file over 10 MiB and an empty one before looking at anything else', () => {
    expect(TRANSCRIPT_EXTRACT_MAX_BYTES).toBe(10 * 1024 * 1024);
    const atLimit = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES);
    atLimit.set([0x50, 0x4b, 0x03, 0x04]);
    expect(classifyTranscriptUpload(atLimit, 'hop.docx', '').kind).toBe('docx');
    const over = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1);
    over.set([0x50, 0x4b, 0x03, 0x04]);
    expect(refusal(over, 'hop.docx', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_TOO_LARGE', status: 413 });
    expect(refusal(new Uint8Array(), 'hop.docx', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NO_FILE', status: 400 });
  });

  it('refuses a macro-enabled Word file by name or by type, whatever its bytes are', () => {
    expect(refusal(zip(), 'hop.docm', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', status: 422 });
    expect(refusal(zip(), 'HOP.DOCM', DOCX_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
    expect(refusal(zip(), 'mau.dotm', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
    // A .docx name does not clean a macro-enabled type.
    expect(refusal(zip(), 'hop.docx', 'application/vnd.ms-word.document.macroEnabled.12')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
    expect(refusal(zip(), 'hop.docx', 'application/vnd.ms-word.document.macroenabled.12; x=1')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
  });

  it('refuses the old binary .doc (OLE2 bytes), whatever the name says, and so a password-protected .docx too', () => {
    expect(refusal(ole2, 'hop.doc', 'application/msword')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', status: 422 });
    expect(refusal(ole2, 'hop.docx', DOCX_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
    expect(refusal(ole2, 'hop.txt', 'text/plain')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD' });
  });

  it('takes the %PDF magic with a .pdf name and an empty, binary or application/pdf type, in any case', () => {
    for (const mime of ['', null, undefined, 'application/octet-stream', PDF_MIME, `${PDF_MIME}; charset=binary`, PDF_MIME.toUpperCase()]) {
      expect(classifyTranscriptUpload(pdf, 'Biên bản họp.pdf', mime), String(mime)).toEqual({ kind: 'pdf', contentType: PDF_MIME });
    }
    expect(classifyTranscriptUpload(pdf, 'HOP.PDF', '').kind).toBe('pdf');
    expect(classifyTranscriptUpload(pdf, 'C:\\Users\\lan\\hop.pdf', '').kind).toBe('pdf');
    const overPdf = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1);
    overPdf.set([0x25, 0x50, 0x44, 0x46]);
    expect(refusal(overPdf, 'hop.pdf', PDF_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_TOO_LARGE', status: 413 });
  });

  it('refuses a file whose bytes, name and type disagree or name another kind', () => {
    // A ZIP that is not named .docx (an archive, a .xlsx, a .doc name over ZIP bytes, a template, a .pdf name over ZIP bytes).
    for (const name of ['hop.zip', 'hop.xlsx', 'hop.doc', 'hop.dotx', 'hop.pdf', 'hop.txt', 'hop', 'hop.docx.exe', '.docx.bak']) {
      expect(refusal(zip(), name, ''), name).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    }
    // A %PDF that is not named .pdf, or has a disallowed MIME type.
    expect(refusal(pdf, 'hop.docx', DOCX_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    expect(refusal(pdf, 'hop.pdf', 'text/html')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    // Plain text or non-PDF bytes named .pdf.
    expect(refusal(text, 'hop.pdf', PDF_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    // A .docx name over bytes that are not a ZIP (text, a renamed program, an image).
    expect(refusal(text, 'hop.docx', DOCX_MIME)).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED' });
    expect(refusal(new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 1, 2, 3]), 'hop.docx', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED' });
    expect(refusal(new Uint8Array([0x50, 0x4b, 0x05, 0x06, 1, 2, 3]), 'hop.docx', '')).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED' });
    // A type that is not one a .docx is sent with (an image, text, a spreadsheet, the old Word type).
    for (const mime of ['image/png', 'text/plain', 'application/msword', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/pdf']) {
      expect(refusal(zip(), 'hop.docx', mime), mime).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED' });
    }
  });

  it('answers every refusal in Vietnamese without the file name or any of its bytes', () => {
    const marker = 'BI-MAT-ten-tep';
    for (const error of [refusal(zip(), `${marker}.zip`, ''), refusal(zip(), `${marker}.docm`, ''), refusal(pdf, `${marker}.docx`, ''), refusal(new Uint8Array(), `${marker}.docx`, '')]) {
      expect(error.message).not.toContain(marker);
      expect(error.message).toMatch(/tệp/i);
    }
  });
});

describe('the staged blob and the commands of the relay (#7688)', () => {
  it('keys both the staged file and the result under the org tmp prefix, which the tmp sweep removes', () => {
    const org = '0195f0a0-0000-7000-8000-00000000000a';
    const sha = 'a'.repeat(64);
    expect(transcriptExtractBlobKey(org, sha)).toBe(`tmp/${org}/${sha}`);
    expect(transcriptExtractBlobKey(org, sha)).toBe(tmpKey(org, sha));
  });

  it('declares who may run each step: members who may import a transcript for the person steps, the worker alone for the end', () => {
    const byName = new Map([...transcriptExtractCommands, ...transcriptExtractQueries].map((def) => [def.name, def]));
    expect([...byName.keys()].sort()).toEqual(['meetings.transcript_extract.authorize', 'meetings.transcript_extract.complete', 'meetings.transcript_extract.request', 'meetings.transcript_extract.status']);
    for (const name of ['meetings.transcript_extract.authorize', 'meetings.transcript_extract.request', 'meetings.transcript_extract.status']) {
      expect(byName.get(name)?.access, name).toEqual(['owner', 'admin', 'member']);
    }
    expect(byName.get('meetings.transcript_extract.complete')?.access).toBe('system');
    // No step opens itself to an extension token, an MCP grant, a meeting bot or an agent.
    for (const def of byName.values()) {
      const flags = def as unknown as Record<string, unknown>;
      for (const key of ['extension', 'mcp', 'bot', 'agent', 'memberVy']) expect(flags[key], `${def.name} ${key}`).toBeUndefined();
    }
  });
});
