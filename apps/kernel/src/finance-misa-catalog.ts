// SPDX-License-Identifier: AGPL-3.0-only
// Server-side bridge for MISA 5-catalog upload/sync RPC procedures (Wave 33-1, Refs #13538).
// Reads a verified purpose='import' .xlsx file from BlobStore outside any DB transaction, parses it
// inside the ludy-extract sandbox (/parse/misa-catalog via extract.extract('misa_catalog', ...)),
// and commits atomically via Runtime.execute('finance.misa_master_catalog.sync', ...).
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
  type MisaCatalogUploadAndSyncInput,
  type MisaCatalogUploadAndSyncResult,
} from '@ludy/kernel-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  DomainError,
  readVerified,
  type BlobStore,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';

export interface StoredMisaCatalogSlotView {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly entryCount: number;
  readonly syncMode: MisaCatalogSyncMode;
  readonly sourceSha256: string | null;
  readonly entries: ReadonlyArray<MisaCatalogEntryView>;
  readonly updatedAt: string;
}

interface StoredMisaCatalogSyncResult {
  readonly legalEntityId: string;
  readonly catalogSlot: MisaCatalogSlot;
  readonly syncMode: MisaCatalogSyncMode;
  readonly addedCount: number;
  readonly updatedCount: number;
  readonly unchangedCount: number;
  readonly replacedCount: number;
  readonly totalCount: number;
  readonly sourceSha256: string | null;
  readonly updatedAt: string;
}

interface KernelFileRow {
  readonly id: string;
  readonly sha256: string;
  readonly storage_key: string;
  readonly generation: string | null;
  readonly size_bytes: string;
  readonly source: string;
}

export function misaCatalogSummaryOf(view: StoredMisaCatalogSlotView): MisaCatalogSlotSummary {
  return {
    legalEntityId: view.legalEntityId,
    catalogSlot: view.catalogSlot,
    entryCount: view.entryCount,
    syncMode: view.syncMode,
    sourceSha256: view.sourceSha256,
    updatedAt: view.updatedAt,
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

export async function runMisaCatalogUploadAndSync(params: {
  runtime: Runtime;
  store: BlobStore | undefined;
  extract: ExtractClient | undefined;
  orgId: string;
  actor: UserActor;
  input: MisaCatalogUploadAndSyncInput;
}): Promise<MisaCatalogUploadAndSyncResult> {
  const { runtime, store, extract, orgId, actor, input } = params;
  const file = await runtime.query<KernelFileRow>(
    'kernel.file.get',
    { id: input.fileId },
    { actor, orgId },
  );
  if (
    file.id.toLowerCase() !== input.fileId.toLowerCase() ||
    (file.source !== 'import' && file.source !== 'upload')
  ) {
    throw new DomainError(
      'MISA_CATALOG_INVALID_FILE',
      422,
      'Tệp danh mục MISA phải được tải lên qua mục nhập Excel (.xlsx)',
    );
  }
  const sizeBytes = Number(file.size_bytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new DomainError('MISA_CATALOG_INVALID_FILE', 422, 'Tệp Excel danh mục MISA rỗng');
  }
  if (sizeBytes > EXTRACT_LIMITS.maxMisaCatalogBytes) {
    throw new DomainError(
      'MISA_CATALOG_TOO_LARGE',
      413,
      'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB',
    );
  }
  if (!store) {
    throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
  }
  if (!extract) {
    throw new DomainError(
      'SERVICE_UNAVAILABLE',
      503,
      'Dịch vụ đọc tệp Excel danh mục MISA chưa sẵn sàng',
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await readVerified(
      store,
      {
        key: file.storage_key,
        generation: file.generation,
        sha256: file.sha256.toLowerCase(),
      },
      EXTRACT_LIMITS.maxMisaCatalogBytes,
    );
  } catch (error) {
    if (error instanceof BlobTooLargeError) {
      throw new DomainError(
        'MISA_CATALOG_TOO_LARGE',
        413,
        'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB',
      );
    }
    if (error instanceof BlobNotFoundError) {
      throw new DomainError('MISA_CATALOG_FILE_MISSING', 404, 'Không tìm thấy tệp Excel đã tải lên');
    }
    if (error instanceof BlobIntegrityError) {
      throw new DomainError(
        'MISA_CATALOG_INTEGRITY_ERROR',
        409,
        'Dữ liệu tệp Excel đã thay đổi; vui lòng tải lên lại',
      );
    }
    throw error;
  }

  if (bytes.byteLength === 0 || !isZipMagicBytes(bytes)) {
    throw new DomainError(
      'MISA_CATALOG_INVALID_FILE',
      422,
      'Tệp tải lên không phải định dạng Excel (.xlsx) hợp lệ',
    );
  }

  const envelopeBytes = new TextEncoder().encode(
    JSON.stringify({
      expectedSlot: input.expectedSlot,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
    }),
  );
  if (envelopeBytes.byteLength > EXTRACT_LIMITS.maxMisaCatalogRequestBytes) {
    throw new DomainError(
      'MISA_CATALOG_TOO_LARGE',
      413,
      'Tệp Excel danh mục MISA vượt quá giới hạn 10 MB',
    );
  }

  let extracted: ExtractResult<'misa_catalog'>;
  try {
    extracted = await extract.extract('misa_catalog', envelopeBytes);
  } catch (error) {
    if (error instanceof ExtractServiceError) {
      throw new DomainError(
        'SERVICE_UNAVAILABLE',
        503,
        'Dịch vụ đọc tệp Excel danh mục MISA tạm thời không sẵn sàng',
      );
    }
    throw error;
  }

  if (!extracted.ok) {
    const isSlotMismatch = extracted.message.startsWith('Tệp tải lên không khớp danh mục:');
    throw new DomainError(
      isSlotMismatch ? 'MISA_CATALOG_SLOT_MISMATCH' : 'MISA_CATALOG_PARSE_FAILED',
      422,
      extracted.message || 'Không đọc được tệp Excel danh mục MISA',
    );
  }
  if (extracted.detectedSlot !== input.expectedSlot) {
    throw new DomainError(
      'MISA_CATALOG_SLOT_MISMATCH',
      422,
      `Tệp tải lên không khớp danh mục: đang chọn "${input.expectedSlot}" nhưng tệp thuộc "${extracted.detectedSlot}"`,
      { expectedSlot: input.expectedSlot, detectedSlot: extracted.detectedSlot },
    );
  }

  const entries = extracted.rows.map(({ rowNo: _rowNo, ...entry }) => entry);
  if (input.mode === 'replace' && entries.length === 0) {
    throw new DomainError(
      'MISA_CATALOG_EMPTY_REPLACE',
      422,
      'Tệp tải lên không có dòng dữ liệu hợp lệ nên không thể thay thế toàn bộ danh mục; hãy kiểm tra tệp hoặc dùng nút Xóa',
    );
  }
  const synced = await runtime.execute<StoredMisaCatalogSyncResult>(
    'finance.misa_master_catalog.sync',
    {
      ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      expectedSlot: input.expectedSlot,
      detectedSlot: extracted.detectedSlot,
      mode: input.mode,
      truncated: extracted.truncated,
      sourceSha256: file.sha256.toLowerCase(),
      entries,
    },
    { actor, orgId },
  );

  return {
    ...synced,
    skippedCount: extracted.skippedCount,
    truncated: extracted.truncated,
    sheetName: extracted.sheetName,
  };
}
