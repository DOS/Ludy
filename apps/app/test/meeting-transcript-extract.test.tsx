// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Meetings .docx and .pdf transcript extraction client API, parser helpers, i18n coverage, and form rendering (#7688).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ORG_HEADER,
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_BYTES,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  checkDocxTranscriptSize,
  isDocxTranscriptFile,
  needsServerTranscriptExtract,
  parseExtractedTranscriptText,
  titleFromFileName,
  transcriptExtractProblemOf,
  unsupportedDocumentProblem,
} from '../src/lib/transcript-file.ts';

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: vi.fn(async () => 'test-token'),
  afterMfaRefusal: vi.fn(),
  auth: vi.fn(),
  getConfig: vi.fn(() => ({ uploads: 'local', modules: ['kernel', 'meetings'] })),
  secondFactorStillOwed: vi.fn(async () => false),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `http://localhost${path}`,
  serverOrigin: () => 'http://localhost',
}));

const { extractMeetingTranscriptDocx, setCurrentOrg } = await import('../src/lib/api.ts');

const JOB_ID = '00000000-0000-7000-8000-000000007688';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('extractMeetingTranscriptDocx API upload and poll (#7688)', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    setCurrentOrg('org-alpha');
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = origFetch;
    setCurrentOrg(null);
  });

  it('uploads .docx, polls until ready while snapping orgSlug, and parses extracted text for import preview', async () => {
    const seenUrls: string[] = [];
    const seenOrgs: Array<string | null> = [];
    let pollStep = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      const hdrs = init?.headers as Record<string, string> | undefined;
      seenOrgs.push(hdrs?.[ORG_HEADER] ?? null);

      if (url.endsWith('/api/meetings/transcript-extract')) {
        // Switching org mid-flight must keep polling against the org snapped at POST time.
        setCurrentOrg('org-beta');
        return new Response(JSON.stringify({ status: 'pending', jobId: JOB_ID }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }

      pollStep += 1;
      if (pollStep === 1) {
        return new Response(JSON.stringify({ status: 'pending', jobId: JOB_ID }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (pollStep === 2) {
        return new Response(JSON.stringify({ code: 'UPLOAD_BUSY', message: 'Busy' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          status: 'ready',
          jobId: JOB_ID,
          kind: 'docx',
          text: 'Lan: Chào cả nhóm\nMinh: Bắt đầu họp nhé',
          chars: 39,
          lines: 2,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const file = new File([ZIP_BYTES], 'hop_tuan_12.docx', { type: DOCX_MIME });
    const promise = extractMeetingTranscriptDocx(file);
    await vi.runAllTimersAsync();
    const extracted = await promise;

    expect(extracted.status).toBe('ready');
    expect(extracted.text).toBe('Lan: Chào cả nhóm\nMinh: Bắt đầu họp nhé');
    expect(seenUrls).toEqual([
      'http://localhost/api/meetings/transcript-extract',
      `http://localhost/api/meetings/transcript-extract/${JOB_ID}`,
      `http://localhost/api/meetings/transcript-extract/${JOB_ID}`,
      `http://localhost/api/meetings/transcript-extract/${JOB_ID}`,
    ]);
    expect(seenOrgs).toEqual(['org-alpha', 'org-alpha', 'org-alpha', 'org-alpha']);

    // Extracted text enters the same parseTranscriptFile preview flow as .txt uploads.
    const parsed = parseExtractedTranscriptText(file.name, extracted.text, 'Người nói');
    expect(parsed).toMatchObject({
      ok: true,
      file: { name: 'hop_tuan_12.docx', format: 'txt', count: 2, estimated: true },
    });
    expect(titleFromFileName(file.name)).toBe('hop tuan 12');
  });

  it('refuses empty and > 10 MiB .docx files on the client without hitting fetch', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const emptyFile = new File([], 'empty.docx', { type: DOCX_MIME });
    await expect(extractMeetingTranscriptDocx(emptyFile)).rejects.toMatchObject({
      code: 'TRANSCRIPT_EXTRACT_NO_FILE',
    });

    const bigFile = new File([new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1)], 'big.docx', { type: DOCX_MIME });
    await expect(extractMeetingTranscriptDocx(bigFile)).rejects.toMatchObject({
      code: 'TRANSCRIPT_EXTRACT_TOO_LARGE',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('surfaces terminal closed error codes immediately without retrying', async () => {
    for (const errCase of [
      { status: 422, code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', message: 'Macro unsupported' },
      { status: 422, code: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', message: 'Too long' },
      { status: 422, code: 'TRANSCRIPT_EXTRACT_NO_TEXT', message: 'No text' },
      { status: 422, code: 'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES', message: 'Too many pages' },
      { status: 422, code: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD', message: 'Password PDF' },
      { status: 422, code: 'TRANSCRIPT_EXTRACT_PDF_NO_TEXT', message: 'Scanned PDF' },
      { status: 429, code: 'RATE_LIMITED', message: 'Rate limited' },
    ]) {
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: errCase.code, message: errCase.message }), {
          status: errCase.status,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const file = new File([ZIP_BYTES], 'hop.docx', { type: DOCX_MIME });
      let caught: unknown;
      try {
        await extractMeetingTranscriptDocx(file);
      } catch (err) {
        caught = err;
      }
      expect(calls).toBe(1);
      expect(transcriptExtractProblemOf(caught)).toBe(errCase.code);
    }
  });

  it('aborts polling immediately when caller signal aborts (unmount or new file picked)', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/meetings/transcript-extract')) {
        return new Response(JSON.stringify({ status: 'pending', jobId: JOB_ID }), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'pending', jobId: JOB_ID }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const file = new File([ZIP_BYTES], 'hop.docx', { type: DOCX_MIME });
    const promise = extractMeetingTranscriptDocx(file, { signal: controller.signal });
    // Abort during the poll delay.
    controller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(promise).rejects.toThrow();
  });
});

describe('transcript-file .docx and .pdf helpers and EN/VI i18n coverage (#7688)', () => {
  it('classifies .docx, .pdf, and .docm/.dotm/.doc extensions cleanly', () => {
    expect(isDocxTranscriptFile('hop.docx')).toBe(true);
    expect(isDocxTranscriptFile('HOP.DOCX')).toBe(true);
    expect(isDocxTranscriptFile('hop.txt')).toBe(false);

    expect(needsServerTranscriptExtract('hop.docx')).toBe(true);
    expect(needsServerTranscriptExtract('hop.pdf')).toBe(true);
    expect(needsServerTranscriptExtract('HOP.PDF')).toBe(true);
    expect(needsServerTranscriptExtract('hop.txt')).toBe(false);
    expect(titleFromFileName('bien_ban_hop.pdf')).toBe('bien ban hop');

    expect(unsupportedDocumentProblem('macro.docm')).toBe('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
    expect(unsupportedDocumentProblem('template.dotm')).toBe('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
    expect(unsupportedDocumentProblem('legacy.doc')).toBe('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
    expect(unsupportedDocumentProblem('notes.pdf')).toBeNull();
    expect(unsupportedDocumentProblem('notes.docx')).toBeNull();

    expect(checkDocxTranscriptSize(new File([], 'empty.docx'))).toBe('TRANSCRIPT_EXTRACT_NO_FILE');
    expect(checkDocxTranscriptSize(new File([ZIP_BYTES], 'ok.docx'))).toBeNull();
  });

  it('defines EN and VI messages for every closed extract error code without em dashes', () => {
    const enProblems = enMessages.meetings.form.transcriptProblem as Record<string, string>;
    const viProblems = viMessages.meetings.form.transcriptProblem as Record<string, string>;

    for (const code of [...TRANSCRIPT_EXTRACT_ERROR_CODES, 'RATE_LIMITED', 'TRANSCRIPT_EXTRACT_TIMEOUT']) {
      expect(enProblems[code], `en missing ${code}`).toBeTruthy();
      expect(viProblems[code], `vi missing ${code}`).toBeTruthy();
      expect(enProblems[code]).not.toContain('\u2014');
      expect(viProblems[code]).not.toContain('\u2014');
    }
    expect(enMessages.meetings.form.transcriptFileExtracting).toBeTruthy();
    expect(viMessages.meetings.form.transcriptFileExtracting).toBeTruthy();
  });
});
