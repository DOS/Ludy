// SPDX-License-Identifier: AGPL-3.0-only
// Worker handler for eSign Google Drive PDF/DOCX/Docs import (#10245, ADR-0025, ADR-0018, Gate T12).
// Runs exclusively in the worker process (which holds ludy_worker DB role, CredentialBroker, and EXTRACT_URL):
// opens the caller's google_meet OAuth token via freshCredential, downloads the picked drive.file document from
// strictly allowlisted https://www.googleapis.com/drive/v3/files/{fileId}, validates MIME + size + magic bytes,
// runs crove-extract ('pdf_inspect' or 'docx_to_pdf'), stages verified blobs under tmp/<orgId>/<sha256>,
// and records sign.drive_import.complete with closed non-PII fields.
import {
  GOOGLE_DRIVE_DOCX_MIME,
  GOOGLE_DRIVE_DOWNLOAD_HOST,
  GOOGLE_DRIVE_REDIRECT_SUFFIX,
  GOOGLE_DRIVE_SIGN_DOCX_MAX_BYTES,
  GOOGLE_DRIVE_SIGN_MAX_BYTES,
  GoogleDriveDocumentError,
  MeetingPlatformError,
  downloadGoogleDriveDocument,
  type DownloadGoogleDriveDocumentInput,
  type GoogleDriveDocumentResult,
  type MeetingPlatformAdapter,
} from '@ludy/channel';
import { EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  DomainError,
  EgressError,
  guardedStream,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import { signDriveImportBlobKey } from '@ludy/mod-sign';
import { freshCredential } from './meeting-platform-credential.ts';

const SYSTEM = { type: 'system' as const, component: 'sign.drive_import' };
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export const SIGN_DRIVE_IMPORT_RETRY_LIMIT = 1;

export interface SignDriveImportJob {
  orgId: string;
  targetKind: 'sign_drive_import';
  jobId: string;
  connectionId: string;
  fileId: string;
}

export function isSignDriveImportJob(job: unknown): job is SignDriveImportJob {
  return (
    job !== null &&
    typeof job === 'object' &&
    'targetKind' in job &&
    (job as { targetKind?: unknown }).targetKind === 'sign_drive_import'
  );
}

export interface SignDriveImportWorkerDeps {
  runtime: Pick<Runtime, 'execute' | 'query' | 'appOn'>;
  broker: CredentialBroker;
  store: BlobStore;
  extract: ExtractClient;
  adapters: Readonly<Partial<Record<string, MeetingPlatformAdapter>>>;
  download?: ((input: DownloadGoogleDriveDocumentInput) => Promise<GoogleDriveDocumentResult>) | undefined;
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC.length) return false;
  return PDF_MAGIC.every((b, idx) => bytes[idx] === b);
}

function classifyDocxExtractError(code: string, message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes('25 mb') || lower.includes('pdf sau khi chuyển đổi')) return 'SIGN_DOCX_TOO_LARGE';
  if (code === 'too_large') return 'TOO_LARGE';
  if (lower.includes('track changes') || lower.includes('theo dõi thay đổi')) return 'SIGN_DOCX_TRACK_CHANGES';
  if (lower.includes('hidden text') || lower.includes('văn bản ẩn')) return 'SIGN_DOCX_HIDDEN_TEXT';
  if (lower.includes('mật khẩu') || lower.includes('mã hóa')) return 'SIGN_DOCX_ENCRYPTED';
  if (lower.includes('khai báo xml không an toàn')) return 'SIGN_DOCX_UNSAFE_XML';
  if (lower.includes('200 trang')) return 'SIGN_DOCX_TOO_MANY_PAGES';
  if (code === 'invalid') return 'SIGN_DOCX_INVALID';
  return 'SIGN_DOCX_CONVERT_FAILED';
}

function mapFailureError(error: unknown): { errorCode: string; retry: boolean } {
  if (error instanceof GoogleDriveDocumentError) {
    switch (error.code) {
      case 'invalid_file_id':
        return { errorCode: 'SIGN_DRIVE_INVALID_FILE_ID', retry: false };
      case 'connection_expired':
        return { errorCode: 'SIGN_GOOGLE_NOT_CONNECTED', retry: false };
      case 'not_found':
        return { errorCode: 'SIGN_DRIVE_FILE_NOT_FOUND', retry: false };
      case 'unsupported_type':
        return { errorCode: 'SIGN_DRIVE_UNSUPPORTED_TYPE', retry: false };
      case 'too_large':
        return { errorCode: 'TOO_LARGE', retry: false };
      case 'ole2_unsupported':
        return { errorCode: 'SIGN_DOCX_OLE2_UNSUPPORTED', retry: false };
      case 'invalid_file':
        return { errorCode: 'SIGN_DRIVE_INVALID_FILE', retry: false };
      case 'platform_unavailable':
        return { errorCode: 'SIGN_DRIVE_UNAVAILABLE', retry: true };
      default:
        return { errorCode: 'SIGN_DRIVE_IMPORT_FAILED', retry: false };
    }
  }
  if (error instanceof MeetingPlatformError) {
    if (error.code === 'connection_expired') return { errorCode: 'SIGN_GOOGLE_NOT_CONNECTED', retry: false };
    if (error.code === 'platform_unavailable') return { errorCode: 'SIGN_DRIVE_UNAVAILABLE', retry: true };
    return { errorCode: 'SIGN_DRIVE_IMPORT_FAILED', retry: false };
  }
  if (error instanceof EgressError) {
    if (error.code === 'too_large') return { errorCode: 'TOO_LARGE', retry: false };
    if (error.code === 'blocked' || error.code === 'invalid_url' || error.code === 'redirects' || error.code === 'encoding') {
      return { errorCode: 'SIGN_DRIVE_IMPORT_FAILED', retry: false };
    }
    return { errorCode: 'SIGN_DRIVE_UNAVAILABLE', retry: true };
  }
  if (error instanceof DomainError) {
    if (
      error.code === 'MEETING_PLATFORM_NOT_ACTIVE' ||
      error.code === 'MEETING_PLATFORM_OWNER_LEFT' ||
      error.code === 'MEETING_PLATFORM_NOT_FOUND'
    ) {
      return { errorCode: 'SIGN_GOOGLE_NOT_CONNECTED', retry: false };
    }
    return { errorCode: error.code, retry: false };
  }
  if (error instanceof ExtractServiceError) {
    return { errorCode: 'SIGN_DRIVE_UNAVAILABLE', retry: true };
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { errorCode: 'SIGN_DRIVE_UNAVAILABLE', retry: true };
  }
  return { errorCode: 'SIGN_DRIVE_IMPORT_FAILED', retry: false };
}

async function recordFailureBestEffort(
  runtime: Pick<Runtime, 'execute'>,
  orgId: string,
  jobId: string,
  errorCode: string,
): Promise<void> {
  try {
    await runtime.execute(
      'sign.drive_import.complete',
      {
        jobId,
        ok: false,
        errorCode,
      },
      { actor: SYSTEM, orgId, idempotencyKey: `sign-drive-import-complete:${jobId}` },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN' || error.status === 404)) {
      return;
    }
    throw error;
  }
}

export async function runSignDriveImportJob(
  deps: SignDriveImportWorkerDeps,
  job: SignDriveImportJob,
  retryCount = 0,
  jobSignal?: AbortSignal,
): Promise<{ status: 'skipped_app_off' | 'completed' | 'failed'; pdfSha256?: string; errorCode?: string }> {
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return { status: 'skipped_app_off' };
  }

  try {
    const adapter = deps.adapters.google_meet;
    if (!adapter) {
      throw new DomainError('SIGN_GOOGLE_NOT_CONNECTED', 409, 'Chưa cấu hình kết nối Google Drive trên máy chủ');
    }

    const credential = await freshCredential(
      { runtime: deps.runtime, broker: deps.broker },
      job.orgId,
      job.connectionId,
      adapter,
    );

    const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const signal = jobSignal ? AbortSignal.any([jobSignal, timeoutSignal]) : timeoutSignal;
    const download = deps.download ?? downloadGoogleDriveDocument;
    const downloaded = await download({
      accessToken: credential.accessToken,
      fileId: job.fileId,
      maxPdfBytes: Math.min(GOOGLE_DRIVE_SIGN_MAX_BYTES, EXTRACT_LIMITS.maxFileBytes),
      maxDocxBytes: Math.min(GOOGLE_DRIVE_SIGN_DOCX_MAX_BYTES, EXTRACT_LIMITS.maxSignDocxBytes),
      signal,
      openStream: async (url, headers, maxBytes, streamSignal) => {
        const effectiveSignal = streamSignal ?? signal;
        const abortReason = (): Error => {
          if (timeoutSignal.aborted && !jobSignal?.aborted) {
            return new EgressError('timeout', 'Google Drive download timed out');
          }
          return effectiveSignal.reason instanceof Error
            ? effectiveSignal.reason
            : new DOMException('Aborted', 'AbortError');
        };
        if (effectiveSignal.aborted) {
          throw abortReason();
        }
        const streamPromise = guardedStream(
          url,
          { headers },
          {
            timeoutMs: DOWNLOAD_TIMEOUT_MS,
            maxBytes,
            httpsOnly: true,
            firstHosts: [GOOGLE_DRIVE_DOWNLOAD_HOST],
            redirectHeaders: 'same-host',
            hostAllowed: (host) =>
              host === GOOGLE_DRIVE_DOWNLOAD_HOST ||
              host === GOOGLE_DRIVE_REDIRECT_SUFFIX ||
              host.endsWith(`.${GOOGLE_DRIVE_REDIRECT_SUFFIX}`),
          },
        );
        const response = await new Promise<Awaited<typeof streamPromise>>((resolve, reject) => {
          const onAbortBeforeOpen = () => {
            reject(abortReason());
          };
          effectiveSignal.addEventListener('abort', onAbortBeforeOpen, { once: true });
          streamPromise.then(
            (res) => {
              effectiveSignal.removeEventListener('abort', onAbortBeforeOpen);
              if (effectiveSignal.aborted) {
                res.destroy();
                reject(abortReason());
                return;
              }
              resolve(res);
            },
            (err) => {
              effectiveSignal.removeEventListener('abort', onAbortBeforeOpen);
              reject(err);
            },
          );
        });
        const onAbortAfterOpen = () => {
          response.destroy();
        };
        effectiveSignal.addEventListener('abort', onAbortAfterOpen, { once: true });
        if (effectiveSignal.aborted) {
          effectiveSignal.removeEventListener('abort', onAbortAfterOpen);
          response.destroy();
          throw abortReason();
        }
        const rawLen = response.headers['content-length'];
        const lenStr = Array.isArray(rawLen) ? rawLen[0] : rawLen;
        const parsedLen = typeof lenStr === 'string' && /^\d+$/.test(lenStr.trim()) ? Number(lenStr.trim()) : null;
        return {
          status: response.status,
          body: response.body,
          contentLength: parsedLen !== null && Number.isSafeInteger(parsedLen) ? parsedLen : null,
          release: () => {
            effectiveSignal.removeEventListener('abort', onAbortAfterOpen);
            response.destroy();
          },
        };
      },
    });

    let pdfBytes: Uint8Array;
    let pageCount: number;
    let warnings: string[] = [];
    let detectedVariables: string[] = [];
    let inputDocxSha256: string | null = null;

    if (downloaded.sourceKind === 'docx') {
      const extracted = await deps.extract.extract('docx_to_pdf', downloaded.bytes);
      if (!extracted.ok) {
        if ((extracted.code === 'timeout' || extracted.code === 'memory') && retryCount < SIGN_DRIVE_IMPORT_RETRY_LIMIT) {
          throw new ExtractServiceError('unavailable', `crove-extract ${extracted.code}`);
        }
        const mappedCode = classifyDocxExtractError(extracted.code, extracted.message || '');
        throw new DomainError(mappedCode, mappedCode === 'TOO_LARGE' || mappedCode === 'SIGN_DOCX_TOO_LARGE' ? 413 : 422, 'Không thể chuyển đổi tệp Word (.docx) sang PDF');
      }
      pdfBytes = Buffer.from(extracted.pdfBase64, 'base64');
      if (pdfBytes.byteLength === 0 || pdfBytes.byteLength > EXTRACT_LIMITS.maxFileBytes || !hasPdfMagic(pdfBytes)) {
        throw new DomainError('SIGN_DOCX_INVALID_OUTPUT', 422, 'Tệp PDF tạo ra không hợp lệ hoặc vượt giới hạn 25 MB');
      }
      pageCount = extracted.pageCount;
      warnings = extracted.warnings;
      detectedVariables = extracted.detectedVariables;
      if (detectedVariables.length > 0) {
        inputDocxSha256 = sha256Hex(downloaded.bytes);
        await deps.store.put(signDriveImportBlobKey(job.orgId, inputDocxSha256), downloaded.bytes, GOOGLE_DRIVE_DOCX_MIME);
      }
    } else {
      const inspected = await deps.extract.extract('pdf_inspect', downloaded.bytes);
      if (!inspected.ok) {
        if ((inspected.code === 'timeout' || inspected.code === 'memory') && retryCount < SIGN_DRIVE_IMPORT_RETRY_LIMIT) {
          throw new ExtractServiceError('unavailable', `crove-extract ${inspected.code}`);
        }
        const code = inspected.code === 'too_large' ? 'TOO_LARGE' : 'SIGN_DRIVE_INVALID_FILE';
        throw new DomainError(code, code === 'TOO_LARGE' ? 413 : 422, 'Tệp PDF không hợp lệ hoặc không thể kiểm tra');
      }
      if (!Number.isSafeInteger(inspected.pageCount) || inspected.pageCount < 1 || inspected.pageCount > EXTRACT_LIMITS.maxPdfSignPages) {
        throw new DomainError('SIGN_DOCX_TOO_MANY_PAGES', 422, 'Tài liệu vượt quá giới hạn 200 trang');
      }
      pdfBytes = downloaded.bytes;
      pageCount = inspected.pageCount;
    }

    const pdfSha256 = sha256Hex(pdfBytes);
    await deps.store.put(signDriveImportBlobKey(job.orgId, pdfSha256), pdfBytes, 'application/pdf');

    const metaBytes = new TextEncoder().encode(JSON.stringify({ filename: downloaded.filename }));
    const metaSha256 = sha256Hex(metaBytes);
    await deps.store.put(signDriveImportBlobKey(job.orgId, metaSha256), metaBytes, 'application/json');

    await deps.runtime.execute(
      'sign.drive_import.complete',
      {
        jobId: job.jobId,
        ok: true,
        sourceKind: downloaded.sourceKind,
        pdfSha256,
        pdfSizeBytes: pdfBytes.byteLength,
        pageCount,
        metaSha256,
        inputDocxSha256,
        warnings,
        detectedVariables,
      },
      { actor: SYSTEM, orgId: job.orgId, idempotencyKey: `sign-drive-import-complete:${job.jobId}` },
    );

    return { status: 'completed', pdfSha256 };
  } catch (error: unknown) {
    const mapped = mapFailureError(error);
    if (mapped.retry && retryCount < SIGN_DRIVE_IMPORT_RETRY_LIMIT) {
      throw error;
    }
    await recordFailureBestEffort(deps.runtime, job.orgId, job.jobId, mapped.errorCode);
    return { status: 'failed', errorCode: mapped.errorCode };
  }
}
