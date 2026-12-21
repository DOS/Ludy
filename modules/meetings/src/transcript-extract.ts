// SPDX-License-Identifier: AGPL-3.0-only
// Reading a transcript that is a Word or PDF file (Meetings #7688, slice 1: .docx, slice 2: .pdf). The bytes of an untrusted document are NEVER parsed in the API process or in this module (gate T12): the route checks only the
// magic bytes, the name and the size, stages the file in a content-addressed tmp blob and queues a job; the worker reads it through crove-extract and records how the job ended; the route (or the poll) answers
// with the text. This is the relay the eSign .docx (modules/sign docx-convert.ts) and the HR CV (modules/hr recruiting-intake.ts) routes use, and the job state is kept the same way: two audit rows per job
// (the request and the completion), found by the job id. Nothing is stored but the counts: the audit rows hold ids, the kind, the byte size and the character and line counts, never a line of the text or the
// file's name.
// - A person runs it: an agent or an MCP grant acting for one is refused, as the import command is.
// - The commands are Meetings', so a member of an org that switched Meetings off is refused (MODULE_OFF) and the job's events are dropped, as every meetings event is while the app is off.
import { sql } from 'kysely';
import {
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  zTranscriptExtractAuthorizeInput,
  zTranscriptExtractCompleteInput,
  zTranscriptExtractRequestInput,
  zTranscriptExtractStatusInput,
  type TranscriptExtractErrorCode,
  type TranscriptExtractKind,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, tmpKey, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { ROLES } from './transcript.ts';

// The biggest result blob the route reads back: the text is at most 200,000 characters, a few bytes each in JSON.
export const TRANSCRIPT_EXTRACT_RESULT_MAX_BYTES = 2 * 1024 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;
const JOB_WINDOW_MS = 24 * 60 * 60 * 1000;
const MIN_VALID_DATE_MS = Date.parse('0001-01-02T00:00:00Z');
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
// Strip C0/C1 controls (\p{Cc}), invisible/bidi/format chars (\p{Cf}), Unicode Tags (U+E0000..U+E007F), and U+034F (CGJ, kept outside [...] for lint).
const UNSAFE_UPLOAD_TEXT_RE = /(?:[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;

function isValidClockDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext (`ctx.now`) and QueryContext (`new Date()` fallback). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidClockDate(ctx.now) ? ctx.now : new Date();
}

function jobWindowCutoffIso(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): string {
  return new Date(clockNow(ctx).getTime() - JOB_WINDOW_MS).toISOString();
}

/**
 * Index-friendly candidate forms for `(detail ->> 'jobId')` lookups against `audit_event_meetings_transcript_extract_job_idx`.
 * New rows are always written lowercase; including uppercase and exact input form preserves case-insensitive matching for legacy rows without defeating the partial B-tree index.
 */
function jobIdLookupVariants(rawJobId: string): string[] {
  const lower = rawJobId.toLowerCase();
  const upper = lower.toUpperCase();
  if (rawJobId === lower || rawJobId === upper) return [lower, upper];
  return [lower, upper, rawJobId];
}

/** Canonical case-folded advisory lock key shared across request and complete transactions. */
export function transcriptExtractLockKey(orgId: string, jobId: string): string {
  return `meetings.transcript_extract:${orgId.toLowerCase()}:${jobId.toLowerCase()}`;
}

function sanitizeUploadText(raw: string): string {
  return raw.replace(LONE_SURROGATE_RE, '').replace(UNSAFE_UPLOAD_TEXT_RE, '').normalize('NFC').trim().toLowerCase();
}

// The staged file and the result are both content addressed under the org's tmp prefix (the key of a sealed video, an eSign .docx and a CV): the tmp sweep removes them, no row names them.
export function transcriptExtractBlobKey(orgId: string, sha256: string): string {
  return tmpKey(orgId, sha256);
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
// What a browser or a mail tool says about a .docx: nothing, "binary", or the archive it is.
const ALLOWED_DOCX_MIMES: ReadonlySet<string> = new Set(['', 'application/octet-stream', 'application/zip', 'application/x-zip-compressed', DOCX_MIME]);
const ALLOWED_PDF_MIMES: ReadonlySet<string> = new Set(['', 'application/octet-stream', PDF_MIME]);
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
// The old binary Word format (.doc), and a password-protected .docx, which Word saves as an OLE2 container.
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46] as const;

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.byteLength >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

export interface ClassifiedTranscriptUpload {
  kind: TranscriptExtractKind;
  contentType: string;
}

/**
 * Decides what an uploaded file is from its bytes, its name and its declared type, without opening it. A .docx is the ZIP magic AND a name that ends in .docx AND a declared type that is empty, binary, a ZIP
 * or the Word type; a .pdf is the %PDF magic AND a name that ends in .pdf AND a declared type that is empty, binary or application/pdf. Anything else is refused with a typed code, and a file whose bytes
 * disagree with its name or type is refused, never guessed. Macro-enabled formats (.docm, .dotm, a macroEnabled type) and the old binary .doc (OLE2 bytes) are refused on their own code.
 */
export function classifyTranscriptUpload(bytes: Uint8Array, rawName: string, rawMime: string | null | undefined): ClassifiedTranscriptUpload {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new DomainError('TRANSCRIPT_EXTRACT_NO_FILE', 400, 'Tệp rỗng');
  }
  if (bytes.byteLength > TRANSCRIPT_EXTRACT_MAX_BYTES) {
    throw new DomainError('TRANSCRIPT_EXTRACT_TOO_LARGE', 413, 'Tệp vượt quá giới hạn 10 MB');
  }
  const leaf = typeof rawName === 'string' ? sanitizeUploadText(rawName.split(/[\\/]/).pop() ?? '') : '';
  const mime =
    rawMime === null || rawMime === undefined
      ? ''
      : typeof rawMime === 'string'
        ? sanitizeUploadText(rawMime.split(';')[0] ?? '')
        : null;
  const macroOrOld = () =>
    new DomainError(
      'TRANSCRIPT_EXTRACT_MACRO_OR_OLD',
      422,
      'Không đọc được tệp Word có macro (.docm, .dotm) hoặc định dạng .doc cũ; hãy lưu lại dưới dạng .docx thường',
    );
  if (leaf.endsWith('.docm') || leaf.endsWith('.dotm') || (mime !== null && mime.includes('macroenabled'))) throw macroOrOld();
  if (startsWith(bytes, OLE2_MAGIC)) throw macroOrOld();
  if (mime !== null && startsWith(bytes, PDF_MAGIC) && leaf.endsWith('.pdf') && ALLOWED_PDF_MIMES.has(mime)) {
    return { kind: 'pdf', contentType: PDF_MIME };
  }
  if (mime !== null && startsWith(bytes, ZIP_MAGIC) && leaf.endsWith('.docx') && ALLOWED_DOCX_MIMES.has(mime)) {
    return { kind: 'docx', contentType: DOCX_MIME };
  }
  throw new DomainError('TRANSCRIPT_EXTRACT_UNSUPPORTED', 415, 'Chỉ đọc được tệp Word (.docx) hoặc PDF (.pdf); nội dung, tên hoặc loại của tệp không khớp');
}

// A person's own call: an agent, an MCP grant and every other actor are refused, as the import command refuses them.
function personOf(ctx: CommandContext | QueryContext): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tệp chép lời');
  }
  const userId = typeof ctx.actor.userId === 'string' ? ctx.actor.userId.trim() : '';
  if (userId === '') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được tệp chép lời');
  }
  return userId;
}

export interface TranscriptExtractStatus {
  jobId: string;
  status: 'pending' | 'ready' | 'failed';
  resultSha256: string | null;
  resultKey: string | null;
  errorCode: TranscriptExtractErrorCode | null;
}

function knownErrorCode(raw: string | null): TranscriptExtractErrorCode {
  return typeof raw === 'string' && (TRANSCRIPT_EXTRACT_ERROR_CODES as readonly string[]).includes(raw)
    ? (raw as TranscriptExtractErrorCode)
    : 'TRANSCRIPT_EXTRACT_FAILED';
}

// Who may ask: a member who may import a transcript (the roles of meetings.import.transcript_file). The route runs this before it reads a byte of the upload.
export const transcriptExtractAuthorize = defineQuery({
  name: 'meetings.transcript_extract.authorize',
  input: zTranscriptExtractAuthorizeInput,
  access: ROLES,
  handler: async (ctx): Promise<{ ok: true }> => {
    personOf(ctx);
    return { ok: true };
  },
});

export const transcriptExtractRequest = defineCommand({
  name: 'meetings.transcript_extract.request',
  input: zTranscriptExtractRequestInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ jobId: string; storageKey: string }> => {
    const requestedBy = personOf(ctx);
    const jobId = input.jobId.toLowerCase();
    const jobIdVariants = jobIdLookupVariants(input.jobId);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${transcriptExtractLockKey(ctx.orgId, jobId)}, 0))`.execute(ctx.trx);
    // Intentionally unbounded in time: a jobId UUID is single-use and must never be reused or hijacked even after the 24h status window expires.
    const existing = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'meetings.transcript_extract.request'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ANY(${jobIdVariants}::text[])
      LIMIT 1
    `.execute(ctx.trx);
    if (existing.rows.length > 0) {
      throw new DomainError('CONFLICT', 409, 'Yêu cầu đọc tệp này đã tồn tại; hãy tải lại tệp');
    }
    const storageKey = transcriptExtractBlobKey(ctx.orgId, input.sha256);
    await ctx.emit('meetings.transcript_extract.queued', {
      jobId,
      storageKey,
      kind: input.kind,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
    });
    // Ids, the kind and the size: never the file's name or a word of it.
    ctx.audit({ jobId, requestedBy, kind: input.kind, sizeBytes: input.sizeBytes, inputSha256: input.sha256 });
    return { jobId, storageKey };
  },
});

export const transcriptExtractComplete = defineCommand({
  name: 'meetings.transcript_extract.complete',
  input: zTranscriptExtractCompleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'System actor context required');
    const jobId = input.jobId.toLowerCase();
    const jobIdVariants = jobIdLookupVariants(input.jobId);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${transcriptExtractLockKey(ctx.orgId, jobId)}, 0))`.execute(ctx.trx);
    const cutoffIso = jobWindowCutoffIso(ctx);
    // The end of a job is written once: a retry, a dead letter or a late failure never overwrites an earlier end.
    const existing = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'meetings.transcript_extract.complete'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ANY(${jobIdVariants}::text[])
        AND occurred_at >= ${cutoffIso}::timestamptz
      ORDER BY id DESC
      LIMIT 1
    `.execute(ctx.trx);
    if (existing.rows.length > 0) return { ok: true };
    // Refuse orphan completions that have no matching request in the active 24h window.
    const request = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'meetings.transcript_extract.request'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ANY(${jobIdVariants}::text[])
        AND occurred_at >= ${cutoffIso}::timestamptz
      ORDER BY id ASC
      LIMIT 1
    `.execute(ctx.trx);
    if (request.rows.length === 0) {
      throw new DomainError('TRANSCRIPT_EXTRACT_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đọc tệp này hoặc kết quả đã hết hạn; hãy chọn lại tệp');
    }
    ctx.audit({
      jobId,
      ok: input.ok,
      resultSha256: input.resultSha256 ?? null,
      chars: input.chars ?? null,
      lineCount: input.lineCount ?? null,
      ...(input.pages !== undefined ? { pages: input.pages } : {}),
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    });
    return { ok: true };
  },
});

// Where a job stands, for the member who started it (another member, or another org, gets a not-found answer).
export const transcriptExtractStatus = defineQuery({
  name: 'meetings.transcript_extract.status',
  input: zTranscriptExtractStatusInput,
  access: ROLES,
  handler: async (ctx, input): Promise<TranscriptExtractStatus> => {
    const userId = personOf(ctx);
    const jobId = input.jobId.toLowerCase();
    const jobIdVariants = jobIdLookupVariants(input.jobId);
    const cutoffIso = jobWindowCutoffIso(ctx);
    const requestRes = await sql<{ requested_by: string | null }>`
      SELECT detail ->> 'requestedBy' AS requested_by
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'meetings.transcript_extract.request'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ANY(${jobIdVariants}::text[])
        AND occurred_at >= ${cutoffIso}::timestamptz
      ORDER BY id ASC
      LIMIT 1
    `.execute(ctx.trx);
    const request = requestRes.rows[0];
    const requestedBy = typeof request?.requested_by === 'string' ? request.requested_by.trim() : '';
    if (requestedBy === '' || requestedBy.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('TRANSCRIPT_EXTRACT_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đọc tệp này hoặc kết quả đã hết hạn; hãy chọn lại tệp');
    }
    const completeRes = await sql<{ complete_ok: string | null; result_sha256: string | null; error_code: string | null }>`
      SELECT
        detail ->> 'ok' AS complete_ok,
        detail ->> 'resultSha256' AS result_sha256,
        detail ->> 'errorCode' AS error_code
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'meetings.transcript_extract.complete'
        AND outcome = 'ok'
        AND (detail ->> 'jobId') = ANY(${jobIdVariants}::text[])
        AND occurred_at >= ${cutoffIso}::timestamptz
      ORDER BY id DESC
      LIMIT 1
    `.execute(ctx.trx);
    const complete = completeRes.rows[0];
    if (!complete) return { jobId, status: 'pending', resultSha256: null, resultKey: null, errorCode: null };
    const normalizedSha = typeof complete.result_sha256 === 'string' ? complete.result_sha256.trim().toLowerCase() : '';
    const sha = SHA256.test(normalizedSha) ? normalizedSha : null;
    if (complete.complete_ok === 'true' && sha !== null) {
      return { jobId, status: 'ready', resultSha256: sha, resultKey: transcriptExtractBlobKey(ctx.orgId, sha), errorCode: null };
    }
    return { jobId, status: 'failed', resultSha256: null, resultKey: null, errorCode: knownErrorCode(complete.error_code) };
  },
});

export const transcriptExtractCommands = [transcriptExtractRequest, transcriptExtractComplete];
export const transcriptExtractQueries = [transcriptExtractAuthorize, transcriptExtractStatus];
