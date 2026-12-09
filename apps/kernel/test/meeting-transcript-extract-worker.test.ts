// SPDX-License-Identifier: AGPL-3.0-only
// The worker job that reads a .docx transcript through crove-extract (Meetings #7688, slice 1, gate T12). The runtime, the blob store and the extract client are fakes: what the sandbox does with a hostile file
// (a zip bomb, too many parts, a DOCTYPE, a password) is the extract package's own tests (apps/extract/test/docx-text.test.ts); here every answer the sandbox can give is mapped to a typed refusal, the staged
// bytes are checked against their hash before the sandbox sees them, and a text at the extractor's cap is refused whole, never cut.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_PDF_PAGES,
  TRANSCRIPT_EXTRACT_REFUSE_AT,
  TRANSCRIPT_EXTRACT_TEXT_MAX,
  zTranscriptExtractStoredResult,
  type TranscriptExtractErrorCode,
  type TranscriptExtractKind,
} from '@ludy/kernel-contract';
import { BlobNotFoundError, DomainError, contentGeneration, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { transcriptExtractBlobKey } from '@ludy/mod-meetings';
import { MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT, runMeetingsTranscriptExtractJob, type MeetingsTranscriptExtractJob } from '../src/meeting-transcript-extract-worker.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const DOCX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...Array.from({ length: 64 }, () => 7)]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, ...Array.from({ length: 64 }, () => 9)]);
const TEXT = 'Lan: Xin chào các bạn\nMinh: Chào chị Lan, mình bắt đầu họp nhé\n';

function memoryStore(): BlobStore & { blobs: Map<string, Uint8Array>; putCalls: string[] } {
  const blobs = new Map<string, Uint8Array>();
  const putCalls: string[] = [];
  return {
    blobs,
    putCalls,
    async put(key, bytes) {
      putCalls.push(key);
      blobs.set(key, new Uint8Array(bytes));
      return contentGeneration(sha256Hex(bytes));
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new BlobNotFoundError(key);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

function setup(options: { bytes?: Uint8Array; kind?: TranscriptExtractKind; stage?: boolean; appOn?: boolean | Error } = {}) {
  const kind: TranscriptExtractKind = options.kind ?? 'docx';
  const bytes = options.bytes ?? (kind === 'pdf' ? PDF : DOCX);
  const sha256 = sha256Hex(bytes);
  const store = memoryStore();
  if (options.stage !== false) store.blobs.set(transcriptExtractBlobKey(ORG_ID, sha256), bytes);
  const jobId = randomUUID();
  const job: MeetingsTranscriptExtractJob = { orgId: ORG_ID, jobId, storageKey: transcriptExtractBlobKey(ORG_ID, sha256), kind, sha256, sizeBytes: bytes.byteLength };
  const execute = vi.fn(async (_name: string, _input?: unknown, _opts?: unknown) => ({ ok: true }));
  const appOn = vi.fn(async () => {
    if (options.appOn instanceof Error) throw options.appOn;
    return options.appOn ?? true;
  });
  const runtime = { execute, appOn } as unknown as Pick<Runtime, 'execute' | 'appOn'>;
  return { job, store, runtime, execute, appOn, jobId, sha256 };
}

const answering = (answer: Awaited<ReturnType<ExtractClient['extract']>> | (() => Promise<never>)) =>
  ({ extract: vi.fn(async () => (typeof answer === 'function' ? answer() : answer)) }) as unknown as ExtractClient & { extract: ReturnType<typeof vi.fn> };
const readsText = (text: string) => answering({ ok: true, kind: 'docx_text', text });
const readsPdf = (text: string, pages = 1) => answering({ ok: true, kind: 'pdf_text', text, pages });
const refuses = (code: 'too_large' | 'timeout' | 'memory' | 'invalid', message = 'không đọc được') => answering({ ok: false, code, message });

function completion(execute: ReturnType<typeof setup>['execute']) {
  const calls = execute.mock.calls.filter(([name]) => name === 'meetings.transcript_extract.complete');
  expect(calls).toHaveLength(1);
  return calls[0] as unknown as [string, Record<string, unknown>, { actor: unknown; orgId: string; idempotencyKey: string }];
}

describe('runMeetingsTranscriptExtractJob (#7688)', () => {
  it('keeps the contract cap equal to the extractor cap', () => {
    expect(TRANSCRIPT_EXTRACT_TEXT_MAX).toBe(EXTRACT_LIMITS.maxTextChars);
    expect(TRANSCRIPT_EXTRACT_REFUSE_AT).toBeLessThan(EXTRACT_LIMITS.maxTextChars);
  });

  it('reads the staged bytes through docx_text, stores the text in a content-addressed tmp blob and records the counts only', async () => {
    const { job, store, runtime, execute, sha256 } = setup();
    const extract = readsText(TEXT);
    const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract }, job);

    expect(extract.extract).toHaveBeenCalledTimes(1);
    expect(extract.extract).toHaveBeenCalledWith('docx_text', DOCX);
    expect(done.status).toBe('completed');
    if (done.status !== 'completed') return;
    expect(done.chars).toBe(TEXT.length);
    expect(done.lines).toBe(2);

    // The result blob is the JSON of the text, under tmp/<org>/<its own sha256>, and nothing else was written.
    expect(store.putCalls).toEqual([transcriptExtractBlobKey(ORG_ID, done.resultSha256)]);
    const blob = store.blobs.get(transcriptExtractBlobKey(ORG_ID, done.resultSha256))!;
    expect(sha256Hex(blob)).toBe(done.resultSha256);
    expect(zTranscriptExtractStoredResult.parse(JSON.parse(new TextDecoder().decode(blob)))).toMatchObject({ ok: true, jobId: job.jobId, kind: 'docx', text: TEXT, chars: TEXT.length, lines: 2 });
    expect(done.resultSha256).not.toBe(sha256);

    // The end of the job names the result by hash and carries counts; never the text, a name or a word of the file.
    const [, input, opts] = completion(execute);
    expect(input).toEqual({ jobId: job.jobId, ok: true, resultSha256: done.resultSha256, chars: TEXT.length, lineCount: 2 });
    expect(JSON.stringify(input)).not.toContain('Xin chào');
    expect(opts).toMatchObject({ orgId: ORG_ID, actor: { type: 'system', component: 'meetings.transcript_extract' }, idempotencyKey: `meetings-transcript-extract-complete:${job.jobId}` });
  });

  it('counts the lines that have something on them, not the blank ones', async () => {
    const { job, store, runtime } = setup();
    const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsText('Lan: một\n\n   \n\t\nMinh: hai\nBa') }, job);
    expect(done).toMatchObject({ status: 'completed', lines: 3 });
  });

  it('refuses bytes that do not hash to what the request recorded, before the sandbox sees them', async () => {
    const { job, store, runtime, execute } = setup();
    store.blobs.set(job.storageKey, new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9, 9]));
    const extract = readsText(TEXT);
    const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract }, job);
    expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });
    expect(extract.extract).not.toHaveBeenCalled();
    expect(store.putCalls).toEqual([]);
    expect(completion(execute)[1]).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });
  });

  it('refuses a size that does not match the request, a key that is not the content address and a file over 10 MiB', async () => {
    const wrongSize = setup();
    const extract = readsText(TEXT);
    expect(await runMeetingsTranscriptExtractJob({ runtime: wrongSize.runtime, store: wrongSize.store, extract }, { ...wrongSize.job, sizeBytes: wrongSize.job.sizeBytes + 1 })).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });

    const wrongKey = setup();
    expect(await runMeetingsTranscriptExtractJob({ runtime: wrongKey.runtime, store: wrongKey.store, extract }, { ...wrongKey.job, storageKey: `tmp/${ORG_ID}/${'b'.repeat(64)}` })).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });

    const tooBig = setup();
    expect(await runMeetingsTranscriptExtractJob({ runtime: tooBig.runtime, store: tooBig.store, extract }, { ...tooBig.job, sizeBytes: 10 * 1024 * 1024 + 1 })).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_TOO_LARGE' });
    expect(extract.extract).not.toHaveBeenCalled();
  });

  it('records a staged file that is gone (the tmp sweep removed it) as expired', async () => {
    const { job, store, runtime, execute } = setup({ stage: false });
    const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsText(TEXT) }, job);
    expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_NOT_FOUND' });
    expect(completion(execute)[1]).toMatchObject({ ok: false, errorCode: 'TRANSCRIPT_EXTRACT_NOT_FOUND' });
  });

  describe('every way the sandbox can refuse a hostile or broken file ends as a typed code with no text and no blob', () => {
    // The extractor reports a zip bomb, too many parts, a part whose declared size is too big, an unsafe DOCTYPE or ENTITY, a password and a file that is not a .docx all as `invalid`
    // (apps/extract/test/docx-text.test.ts builds each one); its words can quote the file, so only the code is used.
    for (const [label, answer, errorCode] of [
      ['invalid (not a .docx, zip bomb, too many entries, DOCTYPE, password)', refuses('invalid', 'Tệp DOCX chứa khai báo XML không an toàn: <!DOCTYPE bí mật'), 'TRANSCRIPT_EXTRACT_INVALID'],
      ['too_large (text parts over what the reader allows)', refuses('too_large'), 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG'],
    ] as const) {
      it(label, async () => {
        const { job, store, runtime, execute } = setup();
        const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: answer }, job);
        expect(done).toEqual({ status: 'failed', errorCode });
        expect(store.putCalls).toEqual([]);
        const [, input] = completion(execute);
        expect(input).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode });
        // Not a word of the extractor's message reaches the record.
        expect(JSON.stringify(execute.mock.calls)).not.toContain('bí mật');
      });
    }

    it('a timeout or a memory stop is tried once more by the queue, then it is the file that is too much for the sandbox', async () => {
      for (const code of ['timeout', 'memory'] as const) {
        const first = setup();
        await expect(runMeetingsTranscriptExtractJob({ runtime: first.runtime, store: first.store, extract: refuses(code) }, first.job, 0)).rejects.toBeInstanceOf(ExtractServiceError);
        expect(first.execute).not.toHaveBeenCalled();

        const last = setup();
        const done = await runMeetingsTranscriptExtractJob({ runtime: last.runtime, store: last.store, extract: refuses(code) }, last.job, MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT);
        expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_INVALID' });
      }
    });

    it('an unreachable sandbox is tried again, and ends as a failure on the last try', async () => {
      const unreachable = answering(async () => {
        throw new ExtractServiceError('unreachable', 'crove-extract is unreachable');
      });
      const first = setup();
      await expect(runMeetingsTranscriptExtractJob({ runtime: first.runtime, store: first.store, extract: unreachable }, first.job, 0)).rejects.toBeInstanceOf(ExtractServiceError);
      expect(first.execute).not.toHaveBeenCalled();
      const last = setup();
      expect(await runMeetingsTranscriptExtractJob({ runtime: last.runtime, store: last.store, extract: unreachable }, last.job, MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT)).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });
    });
  });

  describe('the text of a file', () => {
    it('is refused as having no text when it is empty or only blanks, with no blob', async () => {
      for (const text of ['', '   ', '\n\n\t \n']) {
        const { job, store, runtime, execute } = setup();
        expect(await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsText(text) }, job), JSON.stringify(text)).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_NO_TEXT' });
        expect(store.putCalls).toEqual([]);
        expect(completion(execute)[1]).toMatchObject({ ok: false, errorCode: 'TRANSCRIPT_EXTRACT_NO_TEXT' });
      }
    });

    it('is refused whole, never cut, at the extractor cap (200,000 characters) and a few characters under it, where a cut text ends after the trim', async () => {
      for (const length of [EXTRACT_LIMITS.maxTextChars, EXTRACT_LIMITS.maxTextChars - 1, TRANSCRIPT_EXTRACT_REFUSE_AT]) {
        const { job, store, runtime, execute } = setup();
        const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsText('a'.repeat(length)) }, job);
        expect(done, String(length)).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG' });
        expect(store.putCalls).toEqual([]);
        // No partial text anywhere: the record holds the code only.
        expect(JSON.stringify(execute.mock.calls)).not.toContain('aaaa');
        expect(completion(execute)[1]).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG' });
      }
    });

    it('is kept in full just under the refusal point', async () => {
      const text = `${'a'.repeat(TRANSCRIPT_EXTRACT_REFUSE_AT - 4)}\nb`;
      const { job, store, runtime } = setup();
      const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsText(text) }, job);
      expect(done).toMatchObject({ status: 'completed', chars: text.length, lines: 2 });
      if (done.status !== 'completed') return;
      const stored = zTranscriptExtractStoredResult.parse(JSON.parse(new TextDecoder().decode(store.blobs.get(transcriptExtractBlobKey(ORG_ID, done.resultSha256))!)));
      expect(stored.text).toBe(text);
    });
  });

  describe('Meetings switched off (ADR-0053)', () => {
    it('does nothing, writes no blob and reads no byte when the org has Meetings off', async () => {
      const { job, store, runtime, execute, appOn } = setup({ appOn: false });
      const extract = readsText(TEXT);
      expect(await runMeetingsTranscriptExtractJob({ runtime, store, extract }, job)).toEqual({ status: 'skipped_app_off' });
      expect(appOn).toHaveBeenCalledWith(ORG_ID, 'meetings', { fresh: true });
      expect(extract.extract).not.toHaveBeenCalled();
      expect(store.putCalls).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
    });

    it('rejects, so the queue tries again, when the switch cannot be read: it never fails open', async () => {
      const { job, store, runtime, execute } = setup({ appOn: new Error('pg pool timeout') });
      const extract = readsText(TEXT);
      await expect(runMeetingsTranscriptExtractJob({ runtime, store, extract }, job)).rejects.toThrow('pg pool timeout');
      expect(extract.extract).not.toHaveBeenCalled();
      expect(store.putCalls).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
    });

    it('does not fail the job when the module was switched off or the org closed while it ran', async () => {
      for (const error of [new DomainError('MODULE_OFF', 404, 'off'), new DomainError('FORBIDDEN', 403, 'closed'), new DomainError('NOT_FOUND', 404, 'gone')]) {
        const { job, store, runtime, execute } = setup();
        execute.mockRejectedValue(error);
        expect(await runMeetingsTranscriptExtractJob({ runtime, store, extract: refuses('invalid') }, job)).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_INVALID' });
      }
    });

    it('rethrows a transient error of the record itself so the dead letter or the queue tries again', async () => {
      const { job, store, runtime, execute } = setup();
      execute.mockRejectedValue(new Error('db connection reset'));
      await expect(runMeetingsTranscriptExtractJob({ runtime, store, extract: refuses('invalid') }, job)).rejects.toThrow('db connection reset');
    });
  });

  describe('PDF transcript extraction (#7688 slice 2)', () => {
    it('reads staged PDF bytes through pdf_text, stores result with kind=pdf and pages, and records counts only in audit', async () => {
      const { job, store, runtime, execute } = setup({ kind: 'pdf' });
      const extract = readsPdf(TEXT, 4);
      const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract }, job);

      expect(extract.extract).toHaveBeenCalledTimes(1);
      expect(extract.extract).toHaveBeenCalledWith('pdf_text', PDF);
      expect(done.status).toBe('completed');
      if (done.status !== 'completed') return;
      expect(done.chars).toBe(TEXT.length);
      expect(done.lines).toBe(2);
      expect(done.pages).toBe(4);

      const blob = store.blobs.get(transcriptExtractBlobKey(ORG_ID, done.resultSha256))!;
      expect(zTranscriptExtractStoredResult.parse(JSON.parse(new TextDecoder().decode(blob)))).toMatchObject({
        ok: true,
        jobId: job.jobId,
        kind: 'pdf',
        text: TEXT,
        chars: TEXT.length,
        lines: 2,
        pages: 4,
      });

      const [, input] = completion(execute);
      expect(input).toEqual({ jobId: job.jobId, ok: true, resultSha256: done.resultSha256, chars: TEXT.length, lineCount: 2, pages: 4 });
      expect(JSON.stringify(input)).not.toContain('Xin chào');
    });

    it('refuses a password-protected PDF with TRANSCRIPT_EXTRACT_PDF_PASSWORD and stores no blob', async () => {
      const { job, store, runtime, execute } = setup({ kind: 'pdf' });
      const done = await runMeetingsTranscriptExtractJob(
        { runtime, store, extract: refuses('invalid', 'Tệp PDF có mật khẩu bảo vệ') },
        job,
      );
      expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD' });
      expect(store.putCalls).toEqual([]);
      expect(completion(execute)[1]).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD' });
    });

    it('refuses a scanned or empty PDF with TRANSCRIPT_EXTRACT_PDF_NO_TEXT and stores no blob', async () => {
      for (const text of ['', '   ', '\n\t\n']) {
        const { job, store, runtime, execute } = setup({ kind: 'pdf' });
        const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsPdf(text, 2) }, job);
        expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_PDF_NO_TEXT' });
        expect(store.putCalls).toEqual([]);
        expect(completion(execute)[1]).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_PDF_NO_TEXT' });
      }
    });

    it('refuses a PDF with more than 300 pages and accepts 300 pages', async () => {
      const over = setup({ kind: 'pdf' });
      const overDone = await runMeetingsTranscriptExtractJob(
        { runtime: over.runtime, store: over.store, extract: readsPdf(TEXT, TRANSCRIPT_EXTRACT_MAX_PDF_PAGES + 1) },
        over.job,
      );
      expect(overDone).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES' });
      expect(over.store.putCalls).toEqual([]);
      expect(completion(over.execute)[1]).toEqual({ jobId: over.job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES' });

      const atCap = setup({ kind: 'pdf' });
      const atCapDone = await runMeetingsTranscriptExtractJob(
        { runtime: atCap.runtime, store: atCap.store, extract: readsPdf(TEXT, TRANSCRIPT_EXTRACT_MAX_PDF_PAGES) },
        atCap.job,
      );
      expect(atCapDone).toMatchObject({ status: 'completed', pages: TRANSCRIPT_EXTRACT_MAX_PDF_PAGES });
    });

    it('refuses PDF text at or near the 200,000-char cap without storing any result blob', async () => {
      for (const length of [EXTRACT_LIMITS.maxTextChars, TRANSCRIPT_EXTRACT_REFUSE_AT]) {
        const { job, store, runtime, execute } = setup({ kind: 'pdf' });
        const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract: readsPdf('a'.repeat(length), 50) }, job);
        expect(done).toEqual({ status: 'failed', errorCode: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG' });
        expect(store.putCalls).toEqual([]);
        expect(completion(execute)[1]).toEqual({ jobId: job.jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG' });
      }
    });

    it('retries PDF timeout/memory once and maps other invalid PDF errors to TRANSCRIPT_EXTRACT_INVALID', async () => {
      const first = setup({ kind: 'pdf' });
      await expect(runMeetingsTranscriptExtractJob({ runtime: first.runtime, store: first.store, extract: refuses('timeout') }, first.job, 0)).rejects.toBeInstanceOf(ExtractServiceError);

      const broken = setup({ kind: 'pdf' });
      expect(await runMeetingsTranscriptExtractJob({ runtime: broken.runtime, store: broken.store, extract: refuses('invalid', 'Không đọc được tệp PDF') }, broken.job)).toEqual({
        status: 'failed',
        errorCode: 'TRANSCRIPT_EXTRACT_INVALID',
      });
    });
  });

  it('only ever records a code the contract lists', async () => {
    const codes = new Set<string>();
    for (const extract of [refuses('invalid'), refuses('too_large'), readsText(''), readsText('a'.repeat(EXTRACT_LIMITS.maxTextChars))]) {
      const { job, store, runtime } = setup();
      const done = await runMeetingsTranscriptExtractJob({ runtime, store, extract }, job);
      if (done.status === 'failed') codes.add(done.errorCode);
    }
    for (const code of codes) expect(TRANSCRIPT_EXTRACT_ERROR_CODES as readonly string[]).toContain(code as TranscriptExtractErrorCode);
    expect([...codes].sort()).toEqual(['TRANSCRIPT_EXTRACT_INVALID', 'TRANSCRIPT_EXTRACT_NO_TEXT', 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG']);
  });
});
