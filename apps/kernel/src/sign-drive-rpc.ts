// SPDX-License-Identifier: AGPL-3.0-only
// oRPC handlers for eSign Google Drive PDF/DOCX/Docs import (#10245, ADR-0025).
// The API process NEVER opens Google OAuth tokens or calls crove-extract directly:
// it verifies the caller has an active google_meet connection, queues sign.drive_import.request,
// waits briefly (or returns pending for client polling), and ingests verified blobs strictly as actor.
import { randomUUID } from 'node:crypto';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN,
  type MeetingPlatformConnectionView,
  type SignDriveImportCompletedResult,
  type SignDriveImportResult,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  DomainError,
  contentGeneration,
  fileKey,
  putFile,
  readVerified,
  type BlobStore,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { SIGN_DOCX_MAX_BYTES, type SignDriveImportStatus } from '@ludy/mod-sign';
import { RateLimiter } from './rate-limit.ts';
import { ExpiringLruCache } from './sign-docx-http.ts';

export const SIGN_DRIVE_IMPORT_WAIT_MS = 4_000;
const SIGN_DRIVE_IMPORT_POLL_INTERVAL_MS = 150;
const SIGN_DRIVE_IMPORT_PER_MINUTE = 20;
const SIGN_DRIVE_IMPORT_RATE_LIMIT_MAX_KEYS = 4_096;
const SIGN_DRIVE_IMPORT_FINALIZED_TTL_MS = 10 * 60_000;
const SIGN_DRIVE_IMPORT_FINALIZED_MAX_ENTRIES = 256;
const SIGN_DRIVE_IMPORT_INFLIGHT_MAX_ENTRIES = 64;
const SIGN_DRIVE_META_MAX_BYTES = 4_096;

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

const ERROR_MESSAGES: Readonly<Record<string, { status: 400 | 404 | 409 | 413 | 415 | 422 | 503; message: string }>> = {
  SIGN_GOOGLE_NOT_CONNECTED: {
    status: 409,
    message: 'Bạn chưa kết nối Google Drive trong phần Cài đặt (Cuộc họp) hoặc kết nối đã hết hạn. Vui lòng kết nối lại Google rồi thử lại.',
  },
  SIGN_DRIVE_INVALID_FILE_ID: {
    status: 400,
    message: 'Mã tệp Google Drive không hợp lệ',
  },
  SIGN_DRIVE_FILE_NOT_FOUND: {
    status: 404,
    message: 'Không tìm thấy tệp trên Google Drive hoặc bạn chưa cấp quyền truy cập tệp này',
  },
  SIGN_DRIVE_UNSUPPORTED_TYPE: {
    status: 415,
    message: 'Chỉ hỗ trợ nhập tệp PDF, Word (.docx) hoặc Google Docs từ Google Drive',
  },
  TOO_LARGE: {
    status: 413,
    message: 'Tệp từ Google Drive vượt quá giới hạn dung lượng cho phép (tối đa 25 MB cho PDF/Google Docs, 10 MB cho .docx)',
  },
  SIGN_DOCX_TOO_LARGE: {
    status: 413,
    message: 'Tệp PDF sau khi chuyển đổi vượt quá giới hạn 25 MB',
  },
  SIGN_DOCX_OLE2_UNSUPPORTED: {
    status: 422,
    message: 'Không hỗ trợ tệp Word được mã hóa hoặc định dạng .doc cũ; vui lòng lưu lại dưới dạng .docx không mật khẩu',
  },
  SIGN_DOCX_TRACK_CHANGES: {
    status: 422,
    message: 'Tệp Word còn nội dung Theo dõi thay đổi (Track Changes) chưa được chấp nhận; vui lòng xử lý trước khi nhập',
  },
  SIGN_DOCX_HIDDEN_TEXT: {
    status: 422,
    message: 'Tệp Word có chứa văn bản ẩn (hidden text); vui lòng hiện hoặc xóa nội dung ẩn trước khi nhập',
  },
  SIGN_DOCX_ENCRYPTED: {
    status: 422,
    message: 'Tệp Word được đặt mật khẩu hoặc mã hóa; vui lòng lưu lại không có mật khẩu',
  },
  SIGN_DOCX_UNSAFE_XML: {
    status: 422,
    message: 'Tệp DOCX chứa khai báo XML không an toàn',
  },
  SIGN_DOCX_TOO_MANY_PAGES: {
    status: 422,
    message: 'Tài liệu vượt quá giới hạn 200 trang',
  },
  SIGN_DOCX_INVALID: {
    status: 422,
    message: 'Tệp Word (.docx) không hợp lệ hoặc bị hỏng',
  },
  SIGN_DRIVE_INVALID_FILE: {
    status: 422,
    message: 'Tệp từ Google Drive không hợp lệ hoặc bị hỏng',
  },
  SIGN_DRIVE_UNAVAILABLE: {
    status: 503,
    message: 'Không thể kết nối tới Google Drive lúc này; vui lòng thử lại sau ít phút',
  },
};

interface RuntimeDriveImportState {
  limiter: RateLimiter;
  entries: ExpiringLruCache<SignDriveImportCompletedResult>;
  inflight: Map<string, Promise<SignDriveImportCompletedResult>>;
}

const stateByRuntime = new WeakMap<Pick<Runtime, 'execute' | 'query'>, RuntimeDriveImportState>();

function getRuntimeState(runtime: Pick<Runtime, 'execute' | 'query'>): RuntimeDriveImportState {
  let state = stateByRuntime.get(runtime);
  if (!state) {
    state = {
      limiter: new RateLimiter({ perMinute: SIGN_DRIVE_IMPORT_PER_MINUTE, maxKeys: SIGN_DRIVE_IMPORT_RATE_LIMIT_MAX_KEYS }),
      entries: new ExpiringLruCache(SIGN_DRIVE_IMPORT_FINALIZED_MAX_ENTRIES, SIGN_DRIVE_IMPORT_FINALIZED_TTL_MS),
      inflight: new Map(),
    };
    stateByRuntime.set(runtime, state);
  }
  return state;
}

function cacheKeyOf(orgId: string, userId: string, jobId: string): string {
  return `${orgId.toLowerCase()}:${userId.toLowerCase()}:${jobId.toLowerCase()}`;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  return prefix.every((b, idx) => bytes[idx] === b);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function failureError(errorCode: string | null): DomainError {
  const code = errorCode ?? 'SIGN_DRIVE_IMPORT_FAILED';
  const mapped = ERROR_MESSAGES[code];
  if (mapped) {
    return new DomainError(code, mapped.status, mapped.message);
  }
  return new DomainError(code, 422, 'Không thể nhập tài liệu từ Google Drive');
}

function docxFilenameFromPdf(pdfFilename: string): string {
  const base = pdfFilename.replace(/\.pdf$/i, '') || 'hop-dong';
  const name = `${base}.docx`;
  return name.length <= 255 ? name : `${name.slice(0, 250)}.docx`;
}

function pdfFilenameFromMeta(rawName: string | null): string {
  const leaf = (rawName ?? '').split(/[\\/]/).pop() ?? '';
  const safe = leaf.replace(/[\r\n\t\0]/g, '').trim();
  const base = safe.length > 0 ? safe.replace(/\.(docx|pdf)$/i, '') : 'hop-dong';
  const withExt = `${base || 'hop-dong'}.pdf`;
  return withExt.length <= 255 ? withExt : `${withExt.slice(0, 251)}.pdf`;
}

async function readStagedFilename(
  store: BlobStore,
  metaStorageKey: string | null,
  metaSha256: string | null,
): Promise<string> {
  if (!metaStorageKey || !metaSha256) return 'hop-dong.pdf';
  try {
    const bytes = await readVerified(
      store,
      { key: metaStorageKey, generation: contentGeneration(metaSha256), sha256: metaSha256 },
      SIGN_DRIVE_META_MAX_BYTES,
    );
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { filename?: unknown };
    return pdfFilenameFromMeta(typeof parsed.filename === 'string' ? parsed.filename : null);
  } catch {
    return 'hop-dong.pdf';
  }
}

async function readStagedPdfBytes(
  store: BlobStore,
  orgId: string,
  pdfStorageKey: string,
  pdfSha256: string,
): Promise<Uint8Array> {
  const ref = { key: pdfStorageKey, generation: contentGeneration(pdfSha256), sha256: pdfSha256 };
  try {
    return await readVerified(store, ref, EXTRACT_LIMITS.maxFileBytes);
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return readVerified(
        store,
        { key: fileKey(orgId, pdfSha256), generation: contentGeneration(pdfSha256), sha256: pdfSha256 },
        EXTRACT_LIMITS.maxFileBytes,
      );
    }
    throw error;
  }
}

async function readStagedDocxBytes(
  store: BlobStore,
  orgId: string,
  docxStorageKey: string,
  docxSha256: string,
): Promise<Uint8Array> {
  const ref = { key: docxStorageKey, generation: contentGeneration(docxSha256), sha256: docxSha256 };
  try {
    return await readVerified(store, ref, SIGN_DOCX_MAX_BYTES);
  } catch (error) {
    if (error instanceof BlobNotFoundError) {
      return readVerified(
        store,
        { key: fileKey(orgId, docxSha256), generation: contentGeneration(docxSha256), sha256: docxSha256 },
        SIGN_DOCX_MAX_BYTES,
      );
    }
    throw error;
  }
}

async function finalizeDriveImport(deps: {
  runtime: Pick<Runtime, 'execute' | 'query'>;
  store: BlobStore;
  orgId: string;
  actor: UserActor;
  status: SignDriveImportStatus;
}): Promise<SignDriveImportCompletedResult> {
  const { runtime, store, orgId, actor, status } = deps;
  if (!status.pdfStorageKey || !status.pdfSha256 || !status.pageCount || !status.sourceKind) {
    throw new DomainError('SIGN_DRIVE_IMPORT_FAILED', 422, 'Kết quả nhập tài liệu từ Google Drive không đầy đủ');
  }

  const key = cacheKeyOf(orgId, actor.userId, status.jobId);
  const state = getRuntimeState(runtime);
  const cached = state.entries.get(key, Date.now());
  if (cached) return structuredClone(cached);

  const running = state.inflight.get(key);
  if (running) return structuredClone(await running);

  if (state.inflight.size >= SIGN_DRIVE_IMPORT_INFLIGHT_MAX_ENTRIES) {
    throw new DomainError('UPLOAD_BUSY', 503, 'Hệ thống đang bận xử lý nhập từ Google Drive; vui lòng thử lại sau ít giây');
  }

  const work = (async (): Promise<SignDriveImportCompletedResult> => {
    const pdfBytes = await readStagedPdfBytes(store, orgId, status.pdfStorageKey!, status.pdfSha256!);
    if (pdfBytes.byteLength === 0 || pdfBytes.byteLength > EXTRACT_LIMITS.maxFileBytes || !startsWith(pdfBytes, PDF_MAGIC)) {
      throw new DomainError('SIGN_DRIVE_INVALID_FILE', 422, 'Tệp PDF nhập từ Google Drive không hợp lệ');
    }

    const pdfFilename = await readStagedFilename(store, status.metaStorageKey, status.metaSha256);
    const detectedVariables = [...status.detectedVariables];
    const docxBytes =
      detectedVariables.length > 0 && status.inputDocxStorageKey && status.inputDocxSha256
        ? await readStagedDocxBytes(store, orgId, status.inputDocxStorageKey, status.inputDocxSha256)
        : null;

    await runtime.execute(
      'kernel.file.upload.admit',
      { sizeBytes: pdfBytes.byteLength, sha256: status.pdfSha256! },
      { actor, orgId },
    );
    if (docxBytes && status.inputDocxSha256) {
      await runtime.execute(
        'kernel.file.upload.admit',
        { sizeBytes: docxBytes.byteLength, sha256: status.inputDocxSha256 },
        { actor, orgId },
      );
    }

    const permanentKey = fileKey(orgId, status.pdfSha256!);
    const generation = await putFile(store, permanentKey, pdfBytes, 'application/pdf', status.pdfSha256!);

    const ingested = await runtime.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: pdfFilename,
        contentType: 'application/pdf',
        sizeBytes: pdfBytes.byteLength,
        sha256: status.pdfSha256!,
        storageKey: permanentKey,
        generation,
        source: 'sign_document',
      },
      { actor, orgId },
    );

    let sourceDocxFileId: string | null = null;
    if (docxBytes && status.inputDocxSha256) {
      const docxPermanentKey = fileKey(orgId, status.inputDocxSha256);
      const docxGeneration = await putFile(store, docxPermanentKey, docxBytes, DOCX_MIME, status.inputDocxSha256);
      const ingestedDocx = await runtime.execute<{ fileId: string; duplicate: boolean }>(
        'kernel.file.ingest',
        {
          filename: docxFilenameFromPdf(pdfFilename),
          contentType: DOCX_MIME,
          sizeBytes: docxBytes.byteLength,
          sha256: status.inputDocxSha256,
          storageKey: docxPermanentKey,
          generation: docxGeneration,
          source: 'sign_template_docx',
        },
        { actor, orgId },
      );
      sourceDocxFileId = ingestedDocx.fileId;
    }

    const result: SignDriveImportCompletedResult = {
      status: 'completed',
      fileId: ingested.fileId,
      filename: pdfFilename,
      pageCount: status.pageCount!,
      sourceKind: status.sourceKind!,
      sourceDocxSha256: status.inputDocxSha256,
      sourceDocxFileId,
      detectedVariables,
      warnings: [...status.warnings],
    };

    state.entries.set(key, structuredClone(result), Date.now());
    return result;
  })();

  state.inflight.set(key, work);
  try {
    return structuredClone(await work);
  } finally {
    if (state.inflight.get(key) === work) {
      state.inflight.delete(key);
    }
  }
}

async function resolveStatus(deps: {
  runtime: Pick<Runtime, 'execute' | 'query'>;
  store: BlobStore;
  orgId: string;
  actor: UserActor;
  status: SignDriveImportStatus;
}): Promise<SignDriveImportResult> {
  if (deps.status.status === 'pending') {
    return { status: 'pending', jobId: deps.status.jobId };
  }
  if (deps.status.status === 'failed') {
    throw failureError(deps.status.errorCode);
  }
  return finalizeDriveImport(deps);
}

export async function handleSignDriveImportStart(deps: {
  runtime: Pick<Runtime, 'execute' | 'query'>;
  store: BlobStore | undefined;
  orgId: string;
  actor: UserActor;
  fileId: string;
  waitMs?: number;
}): Promise<SignDriveImportResult> {
  if (!deps.store) {
    throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Dịch vụ lưu trữ tệp chưa được cấu hình');
  }
  if (!SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN.test(deps.fileId)) {
    throw failureError('SIGN_DRIVE_INVALID_FILE_ID');
  }

  const state = getRuntimeState(deps.runtime);
  const ticket = state.limiter.take(`${deps.orgId.toLowerCase()}:${deps.actor.userId.toLowerCase()}`);
  if (!ticket.allowed) {
    throw new DomainError('RATE_LIMITED', 429, 'Bạn nhập quá nhiều tệp từ Google Drive; hãy thử lại sau ít phút', {
      retryAfterSeconds: ticket.retryAfterSeconds,
    });
  }

  const connections = await deps.runtime.query<MeetingPlatformConnectionView[]>(
    'kernel.meeting_platform.connections',
    {},
    { actor: deps.actor, orgId: deps.orgId },
  );
  const activeGoogle = connections.find((c) => c.provider === 'google_meet' && c.status === 'active');
  if (!activeGoogle) {
    throw failureError('SIGN_GOOGLE_NOT_CONNECTED');
  }

  const jobId = randomUUID();
  await deps.runtime.execute(
    'sign.drive_import.request',
    {
      jobId,
      connectionId: activeGoogle.id,
      fileId: deps.fileId,
    },
    { actor: deps.actor, orgId: deps.orgId },
  );

  const waitMs = Math.max(0, Math.min(30_000, deps.waitMs ?? SIGN_DRIVE_IMPORT_WAIT_MS));
  const deadline = Date.now() + waitMs;

  while (true) {
    let status: SignDriveImportStatus | null = null;
    try {
      status = await deps.runtime.query<SignDriveImportStatus>(
        'sign.drive_import.status',
        { jobId },
        { actor: deps.actor, orgId: deps.orgId },
      );
    } catch (error) {
      if (error instanceof DomainError && error.status < 500 && error.code !== 'SIGN_DRIVE_IMPORT_NOT_FOUND') {
        throw error;
      }
    }
    if (status && status.status !== 'pending') {
      return await resolveStatus({
        runtime: deps.runtime,
        store: deps.store,
        orgId: deps.orgId,
        actor: deps.actor,
        status,
      });
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(SIGN_DRIVE_IMPORT_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
  }

  return { status: 'pending', jobId };
}

export async function handleSignDriveImportStatus(deps: {
  runtime: Pick<Runtime, 'execute' | 'query'>;
  store: BlobStore | undefined;
  orgId: string;
  actor: UserActor;
  jobId: string;
}): Promise<SignDriveImportResult> {
  if (!deps.store) {
    throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Dịch vụ lưu trữ tệp chưa được cấu hình');
  }
  const status = await deps.runtime.query<SignDriveImportStatus>(
    'sign.drive_import.status',
    { jobId: deps.jobId },
    { actor: deps.actor, orgId: deps.orgId },
  );
  return resolveStatus({
    runtime: deps.runtime,
    store: deps.store,
    orgId: deps.orgId,
    actor: deps.actor,
    status,
  });
}
