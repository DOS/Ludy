// SPDX-License-Identifier: AGPL-3.0-only
// Worker-side sandboxed reading of a .docx or .pdf transcript (Meetings #7688, gate T12). It runs ONLY in the worker process (which holds EXTRACT_URL): it fetches the bytes the upload route staged in BlobStore
// (tmp/<orgId>/<sha256>), checks their hash, reads the text exclusively through crove-extract (docx_text or pdf_text), stores a bounded result JSON in a content-addressed tmp blob and records how the job ended through
// meetings.transcript_extract.complete. The shape is the HR CV worker's (hr-cv-worker.ts) and the eSign .docx worker's (sign-docx-worker.ts).
// - A text at or near the extractor's cap is REFUSED (TRANSCRIPT_EXTRACT_TEXT_TOO_LONG), never cut: a transcript that lost its end is a wrong record. docx_text and pdf_text behave as before for every other caller.
// - A refusal stores no blob and no partial text: the job's end holds a typed code only (a closed enum, never the extractor's message, which can quote the file).
// - The audit row of the end holds the counts only (characters and lines), never a word of the text.
import { ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  TRANSCRIPT_EXTRACT_MAX_PDF_PAGES,
  TRANSCRIPT_EXTRACT_REFUSE_AT,
  zTranscriptExtractStoredResult,
  type TranscriptExtractErrorCode,
  type TranscriptExtractKind,
  type TranscriptExtractStoredResult,
} from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  DomainError,
  contentGeneration,
  readVerified,
  sha256Hex,
  tmpKey,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';

// The staged file and the result are content addressed under the org's tmp prefix, the key modules/meetings transcriptExtractBlobKey names. It is built here from the runtime's own helper because the worker does
// not import the Meetings barrel (the member Vy sink invariant freezes which files may import it).
const transcriptExtractBlobKey = (orgId: string, sha256: string): string => tmpKey(orgId, sha256);

const SYSTEM = { type: 'system' as const, component: 'meetings.transcript_extract' };
const PDF_PASSWORD_MESSAGE = 'Tệp PDF có mật khẩu bảo vệ';

export const MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT = 1;

export interface MeetingsTranscriptExtractJob {
  orgId: string;
  jobId: string;
  storageKey: string;
  kind: TranscriptExtractKind;
  sha256: string;
  sizeBytes: number;
}

export type MeetingsTranscriptExtractOutcome =
  | { status: 'skipped_app_off' }
  | { status: 'completed'; resultSha256: string; chars: number; lines: number; pages?: number }
  | { status: 'failed'; errorCode: TranscriptExtractErrorCode };

function refusal(code: TranscriptExtractErrorCode, status: 413 | 422, message: string): DomainError {
  return new DomainError(code, status, message);
}

// An error that a second try cannot change: a refusal of the file or its text, a missing or altered blob. Anything else (the sandbox unreachable, a store outage) is tried again once.
function isPermanentError(error: unknown): boolean {
  return error instanceof DomainError || error instanceof BlobNotFoundError || error instanceof BlobTooLargeError || error instanceof BlobIntegrityError;
}

function typedCodeOf(error: unknown): TranscriptExtractErrorCode {
  if (error instanceof BlobNotFoundError) return 'TRANSCRIPT_EXTRACT_NOT_FOUND';
  if (error instanceof BlobTooLargeError) return 'TRANSCRIPT_EXTRACT_TOO_LARGE';
  if (error instanceof DomainError && (TRANSCRIPT_EXTRACT_ERROR_CODES as readonly string[]).includes(error.code)) return error.code as TranscriptExtractErrorCode;
  return 'TRANSCRIPT_EXTRACT_FAILED';
}

function countLines(text: string): number {
  let lines = 0;
  let inLine = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) {
      inLine = false;
    } else if (!inLine && c !== 0x20 && c !== 0x09 && c !== 0x0d) {
      inLine = true;
      lines += 1;
    }
  }
  return lines;
}

// Ends a job as failed. A module that was switched off meanwhile, a closed org or a missing job is not an error here: nobody is waiting for the answer.
async function recordFailureBestEffort(runtime: Pick<Runtime, 'execute'>, orgId: string, jobId: string, errorCode: TranscriptExtractErrorCode): Promise<void> {
  try {
    await runtime.execute(
      'meetings.transcript_extract.complete',
      { jobId, ok: false, resultSha256: null, errorCode },
      { actor: SYSTEM, orgId, idempotencyKey: `meetings-transcript-extract-complete:${jobId}` },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN' || error.status === 404)) return;
    throw error;
  }
}

export async function runMeetingsTranscriptExtractJob(
  deps: { runtime: Pick<Runtime, 'execute' | 'appOn'>; store: BlobStore; extract: ExtractClient },
  job: MeetingsTranscriptExtractJob,
  retryCount = 0,
): Promise<MeetingsTranscriptExtractOutcome> {
  // Per ADR-0053, nothing of Meetings runs, and no blob is written, for an org that switched it off. A failed read of the switch rejects, so the queue tries again rather than failing open.
  if (!(await deps.runtime.appOn(job.orgId, 'meetings', { fresh: true }))) return { status: 'skipped_app_off' };

  try {
    const expectedKey = transcriptExtractBlobKey(job.orgId, job.sha256);
    if (job.storageKey !== expectedKey || (job.kind !== 'docx' && job.kind !== 'pdf')) {
      throw refusal('TRANSCRIPT_EXTRACT_FAILED', 422, 'Khóa lưu trữ tệp không hợp lệ');
    }
    if (!Number.isSafeInteger(job.sizeBytes) || job.sizeBytes <= 0 || job.sizeBytes > TRANSCRIPT_EXTRACT_MAX_BYTES) {
      throw refusal('TRANSCRIPT_EXTRACT_TOO_LARGE', 413, 'Tệp vượt quá giới hạn 10 MB');
    }
    // The staged bytes must hash to what the request recorded and be the size it recorded: a swapped or damaged blob is never read.
    const bytes = await readVerified(deps.store, { key: expectedKey, generation: contentGeneration(job.sha256), sha256: job.sha256 }, TRANSCRIPT_EXTRACT_MAX_BYTES);
    if (bytes.byteLength !== job.sizeBytes) throw refusal('TRANSCRIPT_EXTRACT_FAILED', 422, 'Kích thước tệp không khớp bản ghi');

    let text: string;
    let pages: number | undefined;
    if (job.kind === 'pdf') {
      const extracted = await deps.extract.extract('pdf_text', bytes);
      if (!extracted.ok) {
        if ((extracted.code === 'timeout' || extracted.code === 'memory') && retryCount < MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT) {
          throw new ExtractServiceError('unavailable', `crove-extract ${extracted.code}`);
        }
        if (extracted.code === 'too_large') throw refusal('TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', 422, 'Văn bản trong tệp quá dài');
        if (extracted.code === 'invalid' && extracted.message === PDF_PASSWORD_MESSAGE) {
          throw refusal('TRANSCRIPT_EXTRACT_PDF_PASSWORD', 422, 'Tệp PDF có mật khẩu bảo vệ');
        }
        throw refusal('TRANSCRIPT_EXTRACT_INVALID', 422, 'Không đọc được tệp PDF');
      }
      if (extracted.pages > TRANSCRIPT_EXTRACT_MAX_PDF_PAGES) {
        throw refusal('TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES', 422, 'Tệp PDF có quá 300 trang');
      }
      text = extracted.text;
      if (text.trim().length === 0) throw refusal('TRANSCRIPT_EXTRACT_PDF_NO_TEXT', 422, 'Tệp PDF không có lớp văn bản');
      if (text.length >= TRANSCRIPT_EXTRACT_REFUSE_AT) throw refusal('TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', 422, 'Văn bản trong tệp quá dài');
      if (extracted.pages >= 1) {
        pages = extracted.pages;
      }
    } else {
      const extracted = await deps.extract.extract('docx_text', bytes);
      if (!extracted.ok) {
        // The sandbox's own words can quote the file, so only its code is used. A timeout or a memory stop is tried once more (the sandbox may have been busy), then it is the file that is too much for it.
        if ((extracted.code === 'timeout' || extracted.code === 'memory') && retryCount < MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT) {
          throw new ExtractServiceError('unavailable', `crove-extract ${extracted.code}`);
        }
        // 'too_large' for a file that passed the 10 MB check can only be the document's own text parts or text being over what the reader allows.
        if (extracted.code === 'too_large') throw refusal('TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', 422, 'Văn bản trong tệp quá dài');
        throw refusal('TRANSCRIPT_EXTRACT_INVALID', 422, 'Không đọc được tệp Word');
      }
      text = extracted.text;
      if (text.trim().length === 0) throw refusal('TRANSCRIPT_EXTRACT_NO_TEXT', 422, 'Tệp không có văn bản');
      // The extractor cuts at its cap without saying so: a text that reaches it (or comes within a few characters, after the cut is trimmed) may have lost its end, so it is refused whole.
      if (text.length >= TRANSCRIPT_EXTRACT_REFUSE_AT) throw refusal('TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', 422, 'Văn bản trong tệp quá dài');
    }

    const stored: TranscriptExtractStoredResult = zTranscriptExtractStoredResult.parse({
      ok: true,
      jobId: job.jobId,
      kind: job.kind,
      text,
      chars: text.length,
      lines: Math.max(1, countLines(text)),
      ...(pages !== undefined ? { pages } : {}),
    });
    const encoded = new TextEncoder().encode(JSON.stringify(stored));
    const resultSha256 = sha256Hex(encoded);
    await deps.store.put(transcriptExtractBlobKey(job.orgId, resultSha256), encoded, 'application/json');

    await deps.runtime.execute(
      'meetings.transcript_extract.complete',
      {
        jobId: job.jobId,
        ok: true,
        resultSha256,
        chars: stored.chars,
        lineCount: stored.lines,
        ...(pages !== undefined ? { pages } : {}),
      },
      { actor: SYSTEM, orgId: job.orgId, idempotencyKey: `meetings-transcript-extract-complete:${job.jobId}` },
    );
    return {
      status: 'completed',
      resultSha256,
      chars: stored.chars,
      lines: stored.lines,
      ...(pages !== undefined ? { pages } : {}),
    };
  } catch (error: unknown) {
    if (!isPermanentError(error) && retryCount < MEETINGS_TRANSCRIPT_EXTRACT_RETRY_LIMIT) throw error;
    const errorCode = typedCodeOf(error);
    await recordFailureBestEffort(deps.runtime, job.orgId, job.jobId, errorCode);
    return { status: 'failed', errorCode };
  }
}
