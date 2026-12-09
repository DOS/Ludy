// SPDX-License-Identifier: AGPL-3.0-only
// Reading a transcript that is a Word or PDF file (Meetings #7688, slice 1: .docx, slice 2: .pdf). The browser cannot read the bytes of such a file as text, and the API process never parses an untrusted
// document (gate T12), so the file goes through the relay the eSign .docx and the HR CV routes use: the API stages the bytes, a worker job reads them in the crove-extract sandbox, and the screen gets the
// plain text back. The text then goes where the text of a .txt file goes (format `txt`): parseTranscriptFile and its limits apply to it unchanged, in the browser and in the import command.
//
// - POST /api/meetings/transcript-extract (multipart, field `file`) answers 200 `ready` with the text, or 202 `pending` with a jobId; GET /api/meetings/transcript-extract/:jobId answers the same.
// - A refusal is the platform's problem answer `{ code, message }`; the codes are listed here so the screen words each one.
// - Nothing but the counts of a read is kept in the audit row; the text lives only in a content-addressed temporary blob that the tmp sweep removes, and in the answer to the member who asked.
import { z } from 'zod';
import { zId } from './schemas.ts';

// The kinds of file the route reads.
export const TRANSCRIPT_EXTRACT_KINDS = ['docx', 'pdf'] as const;
export type TranscriptExtractKind = (typeof TRANSCRIPT_EXTRACT_KINDS)[number];

// The biggest file the route takes: refused before the body is read whole.
export const TRANSCRIPT_EXTRACT_MAX_BYTES = 10 * 1024 * 1024;

// The most pages a PDF transcript may have: a longer PDF is refused explicitly.
export const TRANSCRIPT_EXTRACT_MAX_PDF_PAGES = 300;

// The most characters of text the crove-extract sandbox returns for a document (EXTRACT_LIMITS.maxTextChars of @ludy/extract-contract, which this package does not import; a test holds the two equal).
export const TRANSCRIPT_EXTRACT_TEXT_MAX = 200_000;

// The extractor cuts the text of a document at that cap and trims the end, so a text it cut can be a few characters short of the cap (a trailing space or two). A transcript that was cut is a wrong
// record, so the route refuses a text this close to the cap instead of keeping it (#7688: refuse, never cut).
export const TRANSCRIPT_EXTRACT_CAP_MARGIN = 64;
export const TRANSCRIPT_EXTRACT_REFUSE_AT = TRANSCRIPT_EXTRACT_TEXT_MAX - TRANSCRIPT_EXTRACT_CAP_MARGIN;

// Why a file or its text was refused. Every code is one the person can act on; the screen has a sentence for each.
export const TRANSCRIPT_EXTRACT_ERROR_CODES = [
  // The upload is empty or has no file.
  'TRANSCRIPT_EXTRACT_NO_FILE',
  // The file is over TRANSCRIPT_EXTRACT_MAX_BYTES.
  'TRANSCRIPT_EXTRACT_TOO_LARGE',
  // Not a kind the route reads: its bytes, its name or its declared type say so, or they disagree.
  'TRANSCRIPT_EXTRACT_UNSUPPORTED',
  // A macro-enabled Word file (.docm, .dotm) or the old binary .doc format.
  'TRANSCRIPT_EXTRACT_MACRO_OR_OLD',
  // Kept for compatibility with earlier slice 1 records.
  'TRANSCRIPT_EXTRACT_PDF_UNSUPPORTED',
  // A PDF with more than TRANSCRIPT_EXTRACT_MAX_PDF_PAGES pages.
  'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES',
  // A password-protected or encrypted PDF.
  'TRANSCRIPT_EXTRACT_PDF_PASSWORD',
  // A scanned or image-only PDF with no selectable text layer.
  'TRANSCRIPT_EXTRACT_PDF_NO_TEXT',
  // The sandbox could not read it as a .docx or .pdf: not a valid archive/PDF, too many parts or too big when opened, an unsafe XML declaration, or a password.
  'TRANSCRIPT_EXTRACT_INVALID',
  // The text is as long as the extractor's cap, so it may have been cut.
  'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG',
  // The file has no text (empty, or only pictures).
  'TRANSCRIPT_EXTRACT_NO_TEXT',
  // The job is unknown, is not this member's, or its result has expired.
  'TRANSCRIPT_EXTRACT_NOT_FOUND',
  // The read failed for a reason on our side (the sandbox was unreachable, a blob was missing).
  'TRANSCRIPT_EXTRACT_FAILED',
] as const;
export type TranscriptExtractErrorCode = (typeof TRANSCRIPT_EXTRACT_ERROR_CODES)[number];
export const zTranscriptExtractErrorCode = z.enum(TRANSCRIPT_EXTRACT_ERROR_CODES);

export const zTranscriptExtractReady = z.strictObject({
  status: z.literal('ready'),
  jobId: zId,
  kind: z.enum(TRANSCRIPT_EXTRACT_KINDS),
  text: z.string().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  chars: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  lines: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  pages: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_MAX_PDF_PAGES).optional(),
});
export type TranscriptExtractReady = z.infer<typeof zTranscriptExtractReady>;

export const zTranscriptExtractPending = z.strictObject({ status: z.literal('pending'), jobId: zId });
export type TranscriptExtractPending = z.infer<typeof zTranscriptExtractPending>;

// The answer of the upload route and of the poll route.
export const zTranscriptExtractResponse = z.discriminatedUnion('status', [zTranscriptExtractReady, zTranscriptExtractPending]);
export type TranscriptExtractResponse = z.infer<typeof zTranscriptExtractResponse>;

// What the worker stores in the content-addressed result blob: the text of a read. A refusal stores no blob (the job's end records its typed code), so there is never a partial text.
export const zTranscriptExtractStoredResult = z.strictObject({
  ok: z.literal(true),
  jobId: zId,
  kind: z.enum(TRANSCRIPT_EXTRACT_KINDS),
  text: z.string().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  chars: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  lines: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_TEXT_MAX),
  pages: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_MAX_PDF_PAGES).optional(),
});
export type TranscriptExtractStoredResult = z.infer<typeof zTranscriptExtractStoredResult>;

const zSha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const zTranscriptExtractAuthorizeInput = z.strictObject({});

export const zTranscriptExtractRequestInput = z.strictObject({
  jobId: zId,
  kind: z.enum(TRANSCRIPT_EXTRACT_KINDS),
  sizeBytes: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_MAX_BYTES),
  sha256: zSha256,
});
export type TranscriptExtractRequestInput = z.infer<typeof zTranscriptExtractRequestInput>;

// The worker records how a job ended. The counts are the only facts about the text the audit row keeps.
export const zTranscriptExtractCompleteInput = z.strictObject({
  jobId: zId,
  ok: z.boolean(),
  resultSha256: zSha256.nullable().optional(),
  chars: z.number().int().min(0).max(TRANSCRIPT_EXTRACT_TEXT_MAX).optional(),
  lineCount: z.number().int().min(0).max(TRANSCRIPT_EXTRACT_TEXT_MAX).optional(),
  pages: z.number().int().min(1).max(TRANSCRIPT_EXTRACT_MAX_PDF_PAGES).optional(),
  errorCode: zTranscriptExtractErrorCode.optional(),
});
export type TranscriptExtractCompleteInput = z.infer<typeof zTranscriptExtractCompleteInput>;

export const zTranscriptExtractStatusInput = z.strictObject({ jobId: zId });
export type TranscriptExtractStatusInput = z.infer<typeof zTranscriptExtractStatusInput>;
