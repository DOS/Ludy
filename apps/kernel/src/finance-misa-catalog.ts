// SPDX-License-Identifier: AGPL-3.0-only
// Worker-side bridge for async MISA 5-catalog .xlsx sync (Wave 33-1, Refs #13538).
// Reads a verified pending file from BlobStore outside any DB transaction, parses it strictly inside the
// worker's ludy-extract sandbox (/parse/misa-catalog via extract.extract('misa_catalog', ...)), and records
// the result atomically via system command finance.misa_master_catalog.record_sync (with CAS on pending_file_id).
import {
  EXTRACT_LIMITS,
  ExtractServiceError,
  type ExtractClient,
  type ExtractResult,
} from '@ludy/extract-contract';
import {
  MISA_CATALOG_DEFAULT_PREVIEW_LIMIT,
  MISA_CATALOG_MAX_PREVIEW_LIMIT,
  type MisaCatalogEntryView,
  type MisaCatalogSlot,
  type MisaCatalogSlotSummary,
  type MisaCatalogSlotView,
  type MisaCatalogSyncMode,
  type MisaCatalogSyncStatus,
} from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  readVerified,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';

export const MISA_CATALOG_WORKER_ACTOR = {
  type: 'system' as const,
  component: 'finance.misa_catalog',
};

export interface MisaCatalogSyncJob {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly fileId: string;
  readonly requestedAt?: string | undefined;
}

export interface StoredMisaCatalogSlotView {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly entryCount: number;
  readonly skippedCount: number;
  readonly syncMode: MisaCatalogSyncMode;
  readonly sourceSha256: string | null;
  readonly entries: ReadonlyArray<MisaCatalogEntryView>;
  readonly updatedAt: string;
  readonly syncStatus: MisaCatalogSyncStatus;
  readonly pendingFileName: string | null;
  readonly pendingMode: MisaCatalogSyncMode | null;
  readonly syncErrorCode: string | null;
  readonly syncErrorMessage: string | null;
  readonly syncRequestedAt: string | null;
}

interface MisaCatalogSourceRow {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly fileId: string;
  readonly mode: MisaCatalogSyncMode;
  readonly requestedAt: string | null;
  readonly pending: boolean;
  readonly file: {
    readonly key: string;
    readonly generation: string | null;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
}

export function misaCatalogSummaryOf(view: StoredMisaCatalogSlotView): MisaCatalogSlotSummary {
  return {
    legalEntityId: view.legalEntityId,
    catalogSlot: view.catalogSlot,
    entryCount: view.entryCount,
    skippedCount: view.skippedCount,
    syncMode: view.syncMode,
    sourceSha256: view.sourceSha256,
    updatedAt: view.updatedAt,
    syncStatus: view.syncStatus,
    pendingFileName: view.pendingFileName,
    pendingMode: view.pendingMode,
    syncErrorCode: view.syncErrorCode,
    syncErrorMessage: view.syncErrorMessage,
    syncRequestedAt: view.syncRequestedAt,
  };
}

export function sliceMisaCatalogView(
  view: StoredMisaCatalogSlotView,
  previewLimit?: number,
): MisaCatalogSlotView {
  const safeLimit = Math.min(
    MISA_CATALOG_MAX_PREVIEW_LIMIT,
    Math.max(1, previewLimit ?? MISA_CATALOG_DEFAULT_PREVIEW_LIMIT),
  );
  const sliced = view.entries.slice(0, safeLimit);
  return {
    ...misaCatalogSummaryOf(view),
    entries: [...sliced],
    previewTruncated: view.entries.length > sliced.length || view.entryCount > sliced.length,
  };
}

function isZipMagicBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

export async function runMisaCatalogSyncJob(params: {
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient | undefined;
  job: MisaCatalogSyncJob;
  retryCount: number;
  retryLimit: number;
}): Promise<{ outcome: 'idle' | 'failed' | 'skipped' }> {
  const { runtime, store, extract, job, retryCount, retryLimit } = params;
  const source = await runtime.query<MisaCatalogSourceRow | null>(
    'finance.misa_master_catalog.source',
    {
      legalEntityId: job.legalEntityId,
      catalogSlot: job.catalogSlot,
      fileId: job.fileId,
    },
    { actor: MISA_CATALOG_WORKER_ACTOR, orgId: job.orgId },
  );
  const recordFailure = async (errorCode: string, errorMessage: string, token?: string) => {
    const done = await runtime.execute<{ applied: boolean; status: 'idle' | 'failed' | 'stale' }>(
      'finance.misa_master_catalog.record_sync',
      {
        legalEntityId: job.legalEntityId,
        catalogSlot: job.catalogSlot,
        fileId: job.fileId,
        ...(token ? { requestedAt: token } : {}),
        outcome: 'failed',
        errorCode,
        errorMessage,
      },
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: job.orgId },
    );
    return { outcome: done.applied ? ('failed' as const) : ('skipped' as const) };
  };

  if (!source) {
    // Handles files erased/deleted after request_sync; truly stale jobs are ignored by CAS in record_sync.
    return recordFailure('MISA_CATALOG_FILE_MISSING', 'Không tìm thấy tệp Excel đã tải lên', job.requestedAt);
  }
  if (!source.pending) {
    return { outcome: 'skipped' };
  }
  const requestToken = job.requestedAt ?? source.requestedAt ?? undefined;
  if (
    job.requestedAt !== undefined &&
    source.requestedAt !== null &&
    new Date(source.requestedAt).getTime() !== new Date(job.requestedAt).getTime()
  ) {
    return { outcome: 'skipped' };
  }

  const recordScopedFailure = (errorCode: string, errorMessage: string) =>
    recordFailure(errorCode, errorMessage, requestToken);

  if (!Number.isSafeInteger(source.file.sizeBytes) || source.file.sizeBytes <= 0) {
    return recordScopedFailure('MISA_CATALOG_INVALID_FILE', 'Tệp Excel danh mục MISA rỗng');
  }
  if (source.file.sizeBytes > EXTRACT_LIMITS.maxMisaCatalogBytes) {
    return recordScopedFailure('MISA_CATALOG_TOO_LARGE', 'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB');
  }
  if (!extract) {
    if (retryCount < retryLimit) {
      throw new ExtractServiceError('unavailable', 'ludy-extract is not configured on worker');
    }
    return recordScopedFailure('SERVICE_UNAVAILABLE', 'Dịch vụ đọc tệp Excel danh mục MISA chưa sẵn sàng');
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      {
        key: source.file.key,
        generation: source.file.generation,
        sha256: source.file.sha256.toLowerCase(),
      },
      EXTRACT_LIMITS.maxMisaCatalogBytes,
    );
  } catch (error) {
    if (error instanceof BlobTooLargeError) {
      return recordScopedFailure('MISA_CATALOG_TOO_LARGE', 'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB');
    }
    if (error instanceof BlobNotFoundError) {
      return recordScopedFailure('MISA_CATALOG_FILE_MISSING', 'Không tìm thấy tệp Excel đã tải lên');
    }
    if (error instanceof BlobIntegrityError) {
      return recordScopedFailure(
        'MISA_CATALOG_INTEGRITY_ERROR',
        'Dữ liệu tệp Excel đã thay đổi; vui lòng tải lên lại',
      );
    }
    throw error;
  }

  if (bytes.byteLength === 0 || !isZipMagicBytes(bytes)) {
    return recordScopedFailure('MISA_CATALOG_INVALID_FILE', 'Tệp tải lên không phải định dạng Excel (.xlsx) hợp lệ');
  }

  const envelopeBytes = new TextEncoder().encode(
    JSON.stringify({
      expectedSlot: source.catalogSlot,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
    }),
  );
  if (envelopeBytes.byteLength > EXTRACT_LIMITS.maxMisaCatalogRequestBytes) {
    return recordScopedFailure('MISA_CATALOG_TOO_LARGE', 'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB');
  }

  let extracted: ExtractResult<'misa_catalog'>;
  try {
    extracted = await extract.extract('misa_catalog', envelopeBytes);
  } catch (error) {
    if (error instanceof ExtractServiceError) {
      if (retryCount < retryLimit) throw error;
      return recordScopedFailure(
        'SERVICE_UNAVAILABLE',
        'Dịch vụ đọc tệp Excel danh mục MISA tạm thời không sẵn sàng',
      );
    }
    throw error;
  }

  if (!extracted.ok) {
    const isSlotMismatch = extracted.message.startsWith('Tệp tải lên không khớp danh mục:');
    return recordScopedFailure(
      isSlotMismatch ? 'MISA_CATALOG_SLOT_MISMATCH' : 'MISA_CATALOG_PARSE_FAILED',
      extracted.message || 'Không đọc được tệp Excel danh mục MISA',
    );
  }
  if (extracted.detectedSlot !== source.catalogSlot) {
    return recordScopedFailure(
      'MISA_CATALOG_SLOT_MISMATCH',
      `Tệp tải lên không khớp danh mục: đang chọn "${source.catalogSlot}" nhưng tệp thuộc "${extracted.detectedSlot}"`,
    );
  }

  if (extracted.truncated) {
    return recordScopedFailure(
      source.mode === 'replace' ? 'MISA_CATALOG_TRUNCATED_REPLACE' : 'MISA_CATALOG_TRUNCATED',
      'Tệp Excel vượt quá giới hạn 20.000 dòng nên chưa được nhập để tránh mất dữ liệu; hãy chia nhỏ tệp rồi thử lại',
    );
  }

  const entries = extracted.rows.map(({ rowNo: _rowNo, ...entry }) => entry);
  if (source.mode === 'replace' && entries.length === 0) {
    return recordScopedFailure(
      'MISA_CATALOG_EMPTY_REPLACE',
      'Tệp tải lên không có dòng dữ liệu hợp lệ nên không thể thay thế toàn bộ danh mục; hãy kiểm tra tệp hoặc dùng nút Xóa',
    );
  }

  const done = await runtime.execute<{ applied: boolean; status: 'idle' | 'failed' | 'stale' }>(
    'finance.misa_master_catalog.record_sync',
    {
      legalEntityId: job.legalEntityId,
      catalogSlot: job.catalogSlot,
      fileId: job.fileId,
      ...(requestToken ? { requestedAt: requestToken } : {}),
      outcome: 'ok',
      detectedSlot: extracted.detectedSlot,
      mode: source.mode,
      truncated: extracted.truncated,
      skippedCount: extracted.skippedCount,
      sourceSha256: source.file.sha256.toLowerCase(),
      entries,
    },
    { actor: MISA_CATALOG_WORKER_ACTOR, orgId: job.orgId },
  );

  return { outcome: done.applied && done.status !== 'stale' ? done.status : 'skipped' };
}
