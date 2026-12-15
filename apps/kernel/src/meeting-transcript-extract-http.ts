// SPDX-License-Identifier: AGPL-3.0-only
// HTTP upload and poll relay for sandboxed Meetings .docx and .pdf transcript extraction (#7688, Gate T12).
// Never parses untrusted document bytes in the API process: checks magic bytes, extension, MIME, and size,
// stages raw bytes into BlobStore tmp/<orgId>/<sha256>, triggers worker crove-extract via outbox,
// waits briefly (or returns 202 pending), and serves verified plain text strictly to the requesting member.
import { randomUUID } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import {
  TRANSCRIPT_EXTRACT_ERROR_CODES,
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  zTranscriptExtractStatusInput,
  zTranscriptExtractStoredResult,
  type TranscriptExtractErrorCode,
  type TranscriptExtractKind,
  type TranscriptExtractResponse,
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
import type { AuthUser } from './auth.ts';
import { actorOf } from './auth.ts';
import { readBoundedStream } from './note-attachments.ts';
import { RateLimiter } from './rate-limit.ts';

export const MEETINGS_TRANSCRIPT_EXTRACT_WAIT_MS = 1_500;
const POLL_INTERVAL_MS = 150;
export const MEETINGS_TRANSCRIPT_EXTRACT_PER_MINUTE = 20;
export const MEETINGS_TRANSCRIPT_EXTRACT_RATE_LIMIT_MAX_KEYS = 4_096;
const MAX_BODY_BYTES = TRANSCRIPT_EXTRACT_MAX_BYTES + 128 * 1024;
const TRANSCRIPT_EXTRACT_RESULT_MAX_BYTES = 2 * 1024 * 1024;

// Built from tmpKey directly because this file does not import the Meetings barrel (member-vy-sinks invariant freezes its importers).
const transcriptExtractBlobKey = (orgId: string, sha256: string): string => tmpKey(orgId, sha256);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
const ALLOWED_DOCX_MIMES: ReadonlySet<string> = new Set([
  '',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
  DOCX_MIME,
]);
const ALLOWED_PDF_MIMES: ReadonlySet<string> = new Set([
  '',
  'application/octet-stream',
  PDF_MIME,
]);
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46] as const;

const ERROR_MESSAGES: Readonly<Record<TranscriptExtractErrorCode, { status: 400 | 404 | 413 | 415 | 422; message: string }>> = {
  TRANSCRIPT_EXTRACT_NO_FILE: { status: 400, message: 'Chưa chọn tệp hoặc tệp rỗng' },
  TRANSCRIPT_EXTRACT_TOO_LARGE: { status: 413, message: 'Tệp vượt quá giới hạn 10 MB' },
  TRANSCRIPT_EXTRACT_UNSUPPORTED: { status: 415, message: 'Chỉ đọc được tệp Word (.docx) hoặc PDF (.pdf); nội dung, tên hoặc loại của tệp không khớp' },
  TRANSCRIPT_EXTRACT_MACRO_OR_OLD: {
    status: 422,
    message: 'Không đọc được tệp Word có macro (.docm, .dotm) hoặc định dạng .doc cũ; hãy lưu lại dưới dạng .docx thường',
  },
  TRANSCRIPT_EXTRACT_PDF_UNSUPPORTED: {
    status: 415,
    message: 'Chưa đọc được tệp PDF; hãy xuất bản chép lời ra tệp văn bản hoặc .docx',
  },
  TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES: {
    status: 422,
    message: 'Tệp PDF có quá 300 trang; hãy tách thành các phần nhỏ hơn',
  },
  TRANSCRIPT_EXTRACT_PDF_PASSWORD: {
    status: 422,
    message: 'Tệp PDF đang đặt mật khẩu bảo vệ; hãy gỡ mật khẩu hoặc xuất bản chép lời ra tệp văn bản',
  },
  TRANSCRIPT_EXTRACT_PDF_NO_TEXT: {
    status: 422,
    message: 'Tệp PDF dạng ảnh scan không có lớp văn bản để đọc; Ludy chưa hỗ trợ OCR, hãy xuất bản chép lời ra tệp văn bản',
  },
  TRANSCRIPT_EXTRACT_INVALID: {
    status: 422,
    message: 'Không đọc được tệp tài liệu (.docx hoặc .pdf); tệp có thể bị hỏng hoặc có mật khẩu',
  },
  TRANSCRIPT_EXTRACT_TEXT_TOO_LONG: {
    status: 422,
    message: 'Văn bản trong tệp quá dài; hãy tách thành các phần nhỏ hơn',
  },
  TRANSCRIPT_EXTRACT_NO_TEXT: { status: 422, message: 'Tệp không có văn bản nào để nhập' },
  TRANSCRIPT_EXTRACT_NOT_FOUND: {
    status: 404,
    message: 'Không tìm thấy yêu cầu đọc tệp này hoặc kết quả đã hết hạn; hãy chọn lại tệp',
  },
  TRANSCRIPT_EXTRACT_FAILED: { status: 422, message: 'Không đọc được nội dung tệp tài liệu; hãy thử lại' },
};

interface TranscriptExtractStatus {
  jobId: string;
  status: 'pending' | 'ready' | 'failed';
  resultSha256: string | null;
  resultKey: string | null;
  errorCode: TranscriptExtractErrorCode | null;
}

interface RuntimeTranscriptExtractState {
  limiter: RateLimiter;
}

const stateByRuntime = new WeakMap<Runtime, RuntimeTranscriptExtractState>();

function getRuntimeState(runtime: Runtime): RuntimeTranscriptExtractState {
  let state = stateByRuntime.get(runtime);
  if (!state) {
    state = {
      limiter: new RateLimiter({
        perMinute: MEETINGS_TRANSCRIPT_EXTRACT_PER_MINUTE,
        maxKeys: MEETINGS_TRANSCRIPT_EXTRACT_RATE_LIMIT_MAX_KEYS,
      }),
    };
    stateByRuntime.set(runtime, state);
  }
  return state;
}

export function getMeetingTranscriptExtractRuntimeStats(runtime: Runtime): { rateLimiterKeys: number } | null {
  const state = stateByRuntime.get(runtime);
  if (!state) return null;
  return { rateLimiterKeys: state.limiter.size };
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.byteLength >= prefix.length && prefix.every((b, idx) => bytes[idx] === b);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function knownErrorCode(raw: string | null): TranscriptExtractErrorCode {
  return (TRANSCRIPT_EXTRACT_ERROR_CODES as readonly string[]).includes(raw ?? '')
    ? (raw as TranscriptExtractErrorCode)
    : 'TRANSCRIPT_EXTRACT_FAILED';
}

function failureError(code: string | null): DomainError {
  const normalized = knownErrorCode(code);
  const spec = ERROR_MESSAGES[normalized];
  return new DomainError(normalized, spec.status, spec.message);
}

/**
 * Classifies an uploaded transcript document from its magic bytes, filename extension, and declared MIME
 * without parsing the archive. Mirrors modules/meetings/src/transcript-extract.ts with closed error codes
 * and never echoes the raw filename or file bytes.
 */
export function classifyTranscriptUpload(
  bytes: Uint8Array,
  rawName: string,
  rawMime: string | null | undefined,
): { kind: TranscriptExtractKind; contentType: string } {
  if (bytes.byteLength === 0) throw failureError('TRANSCRIPT_EXTRACT_NO_FILE');
  if (bytes.byteLength > TRANSCRIPT_EXTRACT_MAX_BYTES) throw failureError('TRANSCRIPT_EXTRACT_TOO_LARGE');
  const leaf = (rawName.split(/[\\/]/).pop() ?? '').replace(/[\r\n\t\0]/g, '').trim().toLowerCase();
  const mime = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (leaf.endsWith('.docm') || leaf.endsWith('.dotm') || mime.includes('macroenabled')) {
    throw failureError('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
  }
  if (startsWith(bytes, OLE2_MAGIC)) throw failureError('TRANSCRIPT_EXTRACT_MACRO_OR_OLD');
  if (startsWith(bytes, PDF_MAGIC) && leaf.endsWith('.pdf') && ALLOWED_PDF_MIMES.has(mime)) {
    return { kind: 'pdf', contentType: PDF_MIME };
  }
  if (startsWith(bytes, ZIP_MAGIC) && leaf.endsWith('.docx') && ALLOWED_DOCX_MIMES.has(mime)) {
    return { kind: 'docx', contentType: DOCX_MIME };
  }
  throw failureError('TRANSCRIPT_EXTRACT_UNSUPPORTED');
}

async function readTranscriptUploadForm(req: Request): Promise<{
  bytes: Uint8Array;
  rawName: string;
  declaredType: string | null;
}> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null && req.headers.get('transfer-encoding') === null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      throw failureError('TRANSCRIPT_EXTRACT_TOO_LARGE');
    }
  }
  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    throw new DomainError('INVALID', 400, 'Hãy gửi tệp chép lời dưới dạng multipart/form-data');
  }
  let rawBody: Uint8Array;
  try {
    rawBody = await readBoundedStream(req.body, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof DomainError && error.code === 'TOO_LARGE') {
      throw failureError('TRANSCRIPT_EXTRACT_TOO_LARGE');
    }
    throw error;
  }
  // Rebuilt from the bytes we read, so carry over only the content type (it holds the multipart boundary).
  // Content-Length, Transfer-Encoding and Host describe the original wire message, not this body (#7809).
  const copy = new Request(req.url, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: new Uint8Array(rawBody),
  });
  const form = await copy.formData().catch(() => {
    throw new DomainError('INVALID', 400, 'Dữ liệu biểu mẫu tải lên không hợp lệ');
  });
  const entries = form.getAll('file').filter((entry): entry is File => entry instanceof File);
  if (entries.length === 0) throw failureError('TRANSCRIPT_EXTRACT_NO_FILE');
  if (entries.length > 1) throw new DomainError('TOO_MANY_FILES', 413, 'Mỗi lượt chỉ tải lên 1 tệp');
  const file = entries[0] as File;
  if (file.size === 0) throw failureError('TRANSCRIPT_EXTRACT_NO_FILE');
  if (file.size > TRANSCRIPT_EXTRACT_MAX_BYTES) throw failureError('TRANSCRIPT_EXTRACT_TOO_LARGE');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0) throw failureError('TRANSCRIPT_EXTRACT_NO_FILE');
  if (bytes.byteLength > TRANSCRIPT_EXTRACT_MAX_BYTES) throw failureError('TRANSCRIPT_EXTRACT_TOO_LARGE');

  return {
    bytes,
    rawName: file.name || '',
    declaredType: file.type || null,
  };
}

async function resolveStatusResponse(deps: {
  store: BlobStore;
  orgId: string;
  status: TranscriptExtractStatus;
}): Promise<TranscriptExtractResponse> {
  const { status } = deps;
  if (status.status === 'pending') {
    return { status: 'pending', jobId: status.jobId };
  }
  if (status.status === 'failed') {
    throw failureError(status.errorCode);
  }
  if (!status.resultSha256) {
    throw failureError('TRANSCRIPT_EXTRACT_FAILED');
  }
  const expectedKey = transcriptExtractBlobKey(deps.orgId, status.resultSha256);
  if (status.resultKey && status.resultKey !== expectedKey) {
    throw failureError('TRANSCRIPT_EXTRACT_FAILED');
  }
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readVerified(
      deps.store,
      { key: expectedKey, generation: contentGeneration(status.resultSha256), sha256: status.resultSha256 },
      TRANSCRIPT_EXTRACT_RESULT_MAX_BYTES,
    );
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      throw failureError('TRANSCRIPT_EXTRACT_NOT_FOUND');
    }
    if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
      throw failureError('TRANSCRIPT_EXTRACT_FAILED');
    }
    throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes));
  } catch {
    throw failureError('TRANSCRIPT_EXTRACT_FAILED');
  }

  const parsed = zTranscriptExtractStoredResult.safeParse(json);
  if (!parsed.success || parsed.data.jobId !== status.jobId) {
    throw failureError('TRANSCRIPT_EXTRACT_FAILED');
  }

  return {
    status: 'ready',
    jobId: parsed.data.jobId,
    kind: parsed.data.kind,
    text: parsed.data.text,
    chars: parsed.data.chars,
    lines: parsed.data.lines,
    ...(parsed.data.pages !== undefined ? { pages: parsed.data.pages } : {}),
  };
}

export async function handleMeetingTranscriptExtractUpload(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  req: Request;
  waitMs?: number;
  onRateLimited?: (retryAfterSeconds: number) => void;
}): Promise<TranscriptExtractResponse> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  const actor = actorOf(deps.user);
  // Check member authorization, session standing, and Meetings app-on BEFORE rate-limit budget, body read, or BlobStore write.
  await deps.runtime.query('meetings.transcript_extract.authorize', {}, { actor, orgId: deps.orgId });

  const state = getRuntimeState(deps.runtime);
  const decision = state.limiter.take(`${deps.orgId.toLowerCase()}:${actor.userId.toLowerCase()}`);
  if (!decision.allowed) {
    deps.onRateLimited?.(decision.retryAfterSeconds);
    throw new DomainError('RATE_LIMITED', 429, 'Bạn đọc quá nhiều tệp chép lời; hãy thử lại sau ít phút');
  }

  const upload = await readTranscriptUploadForm(deps.req);
  const { kind, contentType } = classifyTranscriptUpload(upload.bytes, upload.rawName, upload.declaredType);

  const jobId = randomUUID();
  const sha256 = sha256Hex(upload.bytes);
  const storageKey = transcriptExtractBlobKey(deps.orgId, sha256);

  // Per-org daily upload cap (#7263): admit before writing the temporary transcript blob (no sha256: tmp blob, not ludy_kernel.file).
  await deps.runtime.execute(
    'kernel.file.upload.admit',
    { sizeBytes: upload.bytes.byteLength },
    { actor, orgId: deps.orgId },
  );

  await deps.store.put(storageKey, upload.bytes, contentType);
  await deps.runtime.execute(
    'meetings.transcript_extract.request',
    {
      jobId,
      kind,
      sizeBytes: upload.bytes.byteLength,
      sha256,
    },
    { actor, orgId: deps.orgId },
  );

  const waitMs = Math.max(0, Math.min(30_000, deps.waitMs ?? MEETINGS_TRANSCRIPT_EXTRACT_WAIT_MS));
  if (waitMs === 0) {
    return { status: 'pending', jobId };
  }

  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const status = await deps.runtime.query<TranscriptExtractStatus>(
        'meetings.transcript_extract.status',
        { jobId },
        { actor, orgId: deps.orgId },
      );
      if (status.status !== 'pending') {
        return await resolveStatusResponse({ store: deps.store, orgId: deps.orgId, status });
      }
    } catch (error) {
      if (error instanceof DomainError && error.status < 500 && error.code !== 'TRANSCRIPT_EXTRACT_NOT_FOUND') {
        throw error;
      }
      return { status: 'pending', jobId };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }

  return { status: 'pending', jobId };
}

export async function handleMeetingTranscriptExtractPoll(deps: {
  runtime: Runtime;
  store: BlobStore;
  user: AuthUser;
  orgId: string;
  jobId: string;
}): Promise<TranscriptExtractResponse> {
  if (deps.user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
  }
  if (!zTranscriptExtractStatusInput.safeParse({ jobId: deps.jobId }).success) {
    throw failureError('TRANSCRIPT_EXTRACT_NOT_FOUND');
  }
  const actor = actorOf(deps.user);
  const status = await deps.runtime.query<TranscriptExtractStatus>(
    'meetings.transcript_extract.status',
    { jobId: deps.jobId },
    { actor, orgId: deps.orgId },
  );
  return resolveStatusResponse({ store: deps.store, orgId: deps.orgId, status });
}

export function mountMeetingTranscriptExtractRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: {
    runtime: Runtime;
    store: BlobStore;
    uploadSlot: MiddlewareHandler<{ Variables: { user: AuthUser } }>;
    uploaders: WeakMap<Context, { user: AuthUser; orgId: string }>;
    assertOrigin: (c: Context) => void;
    resolveOrg: (c: Context, user: AuthUser) => Promise<string>;
    requireAppOn: (orgId: string, app: string) => Promise<boolean>;
    problem: (c: Context, error: unknown) => Response;
    waitMs?: number;
  },
): void {
  app.post('/api/meetings/transcript-extract', deps.uploadSlot, async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const who = deps.uploaders.get(c);
      if (!who) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const { user, orgId } = who;
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      deps.assertOrigin(c);
      if (!deps.runtime.installed('meetings') || !(await deps.requireAppOn(orgId, 'meetings'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      }
      const res = await handleMeetingTranscriptExtractUpload({
        runtime: deps.runtime,
        store: deps.store,
        user,
        orgId,
        req: c.req.raw,
        ...(deps.waitMs !== undefined ? { waitMs: deps.waitMs } : {}),
        onRateLimited: (seconds) => c.header('retry-after', String(seconds)),
      });
      return c.json(res, res.status === 'ready' ? 200 : 202);
    } catch (error) {
      return deps.problem(c, error);
    }
  });

  app.get('/api/meetings/transcript-extract/:jobId', async (c) => {
    c.header('cache-control', 'private, no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = await deps.resolveOrg(c, user);
      if (!deps.runtime.installed('meetings') || !(await deps.requireAppOn(orgId, 'meetings'))) {
        throw new DomainError('NOT_FOUND', 404, 'Mô-đun Cuộc họp chưa được bật');
      }
      const res = await handleMeetingTranscriptExtractPoll({
        runtime: deps.runtime,
        store: deps.store,
        user,
        orgId,
        jobId: c.req.param('jobId'),
      });
      return c.json(res, res.status === 'ready' ? 200 : 202);
    } catch (error) {
      return deps.problem(c, error);
    }
  });
}
