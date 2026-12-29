// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the async worker-side MISA 5-catalog sync bridge (Wave 33-1, Refs #13538).
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  MISA_CATALOG_WORKER_ACTOR,
  misaCatalogSummaryOf,
  runMisaCatalogSyncJob,
  sliceMisaCatalogView,
  type MisaCatalogSyncJob,
  type StoredMisaCatalogSlotView,
} from '../src/finance-misa-catalog.ts';

const ORG_ID = '01950000-0000-7000-8000-000000000001';
const FILE_ID = '01950000-0000-7000-8000-000000000002';
const ENTITY_ID = '01950000-0000-7000-8000-000000000003';
const JOB: MisaCatalogSyncJob = {
  orgId: ORG_ID,
  legalEntityId: ENTITY_ID,
  catalogSlot: 'partners',
  fileId: FILE_ID,
};

// Minimal ZIP header bytes (PK\x03\x04) so magic-byte check passes before reaching ludy-extract.
const FAKE_XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const FAKE_XLSX_SHA = createHash('sha256').update(FAKE_XLSX).digest('hex');

function makeStore(bytes: Uint8Array): BlobStore {
  return {
    get: vi.fn(async () => bytes),
  } as unknown as BlobStore;
}

function makeRuntime(sourceOverride: Record<string, unknown> | null = {}, applied = true) {
  const defaultSource = {
    legalEntityId: ENTITY_ID,
    catalogSlot: 'partners',
    fileId: FILE_ID,
    mode: 'merge',
    pending: true,
    file: {
      key: `org/${ORG_ID}/${FAKE_XLSX_SHA}`,
      generation: 'gen-1',
      sha256: FAKE_XLSX_SHA,
      sizeBytes: FAKE_XLSX.byteLength,
    },
  };
  const query = vi.fn(async () =>
    sourceOverride === null ? null : { ...defaultSource, ...sourceOverride },
  );
  const execute = vi.fn(async (_cmd: string, input: { outcome: 'ok' | 'failed' }) => ({
    applied,
    status: input.outcome === 'failed' ? 'failed' : 'idle',
  }));
  return { runtime: { query, execute } as unknown as Runtime, query, execute };
}

function makeExtract(response: unknown): ExtractClient {
  return {
    extract: vi.fn(async () => response),
  } as unknown as ExtractClient;
}

describe('finance-misa-catalog async worker bridge (#13538)', () => {
  it('strips entries in misaCatalogSummaryOf and caps preview rows in sliceMisaCatalogView', () => {
    const view: StoredMisaCatalogSlotView = {
      legalEntityId: ENTITY_ID,
      catalogSlot: 'items',
      entryCount: 3,
      skippedCount: 0,
      syncMode: 'merge',
      sourceSha256: FAKE_XLSX_SHA,
      updatedAt: '2026-12-28T10:00:00.000Z',
      syncStatus: 'idle',
      pendingFileName: null,
      pendingMode: null,
      syncErrorCode: null,
      syncErrorMessage: null,
      syncRequestedAt: null,
      entries: [1, 2, 3].map((n) => ({
        entryKey: `vt0${n}`,
        code: `VT0${n}`,
        name: `Item ${n}`,
        taxCode: null,
        address: null,
        unit: 'Cái',
        warehouseCode: null,
        stockAccount: null,
        parentCode: null,
        entryDate: null,
        voucherNo: null,
        debitAccount: null,
        creditAccount: null,
        amount: null,
      })),
    };
    const summary = misaCatalogSummaryOf(view);
    expect('entries' in summary).toBe(false);
    expect(summary.syncStatus).toBe('idle');

    const sliced = sliceMisaCatalogView(view, 2);
    expect(sliced.entries).toHaveLength(2);
    expect(sliced.previewTruncated).toBe(true);
    expect(sliceMisaCatalogView(view, 10).previewTruncated).toBe(false);
  });

  it('records MISA_CATALOG_FILE_MISSING when source is null and skips if CAS rejects stale request', async () => {
    const { runtime, execute } = makeRuntime(null, false);
    const store = makeStore(FAKE_XLSX);
    const res = await runMisaCatalogSyncJob({
      runtime,
      store,
      extract: makeExtract({ ok: true }),
      job: { ...JOB, requestedAt: '2026-12-28T10:00:00.000Z' },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(res).toEqual({ outcome: 'skipped' });
    expect(store.get).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({
        outcome: 'failed',
        errorCode: 'MISA_CATALOG_FILE_MISSING',
        requestedAt: '2026-12-28T10:00:00.000Z',
      }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );

    const { runtime: missingRt, execute: missingExec } = makeRuntime(null, true);
    const missingRes = await runMisaCatalogSyncJob({
      runtime: missingRt,
      store,
      extract: makeExtract({ ok: true }),
      job: { ...JOB, requestedAt: '2026-12-28T10:00:00.000Z' },
      retryCount: 0,
      retryLimit: 3,
    });
    expect(missingRes).toEqual({ outcome: 'failed' });
    expect(missingExec).toHaveBeenCalledTimes(1);
  });

  it('rejects truncated merge uploads with MISA_CATALOG_TRUNCATED so no rows are silently dropped', async () => {
    const { runtime, execute } = makeRuntime({ mode: 'merge' });
    const res = await runMisaCatalogSyncJob({
      runtime,
      store: makeStore(FAKE_XLSX),
      extract: makeExtract({
        ok: true,
        kind: 'misa_catalog',
        slot: 'partners',
        detectedSlot: 'partners',
        sheetName: 'NCC',
        rows: [
          {
            rowNo: 2,
            code: 'NCC01',
            name: 'Công ty ABC',
            taxCode: null,
            address: null,
            unit: null,
            warehouseCode: null,
            stockAccount: null,
            parentCode: null,
            entryDate: null,
            voucherNo: null,
            debitAccount: null,
            creditAccount: null,
            amount: null,
          },
        ],
        skippedCount: 0,
        truncated: true,
      }),
      job: JOB,
      retryCount: 0,
      retryLimit: 3,
    });
    expect(res).toEqual({ outcome: 'failed' });
    expect(execute).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_TRUNCATED' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );
  });

  it('records failed on oversized file, invalid ZIP, empty replace, and BlobStore errors', async () => {
    const { runtime: bigRt, execute: bigExec } = makeRuntime({
      file: {
        key: `org/${ORG_ID}/${FAKE_XLSX_SHA}`,
        generation: 'gen-1',
        sha256: FAKE_XLSX_SHA,
        sizeBytes: EXTRACT_LIMITS.maxMisaCatalogBytes + 1,
      },
    });
    expect(
      await runMisaCatalogSyncJob({
        runtime: bigRt,
        store: makeStore(FAKE_XLSX),
        extract: makeExtract({ ok: true }),
        job: JOB,
        retryCount: 0,
        retryLimit: 3,
      }),
    ).toEqual({ outcome: 'failed' });
    expect(bigExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_TOO_LARGE' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );

    const badBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const badSha = createHash('sha256').update(badBytes).digest('hex');
    const { runtime: badRt, execute: badExec } = makeRuntime({
      file: { key: 'k', generation: 'g', sha256: badSha, sizeBytes: badBytes.byteLength },
    });
    expect(
      await runMisaCatalogSyncJob({
        runtime: badRt,
        store: makeStore(badBytes),
        extract: makeExtract({ ok: true }),
        job: JOB,
        retryCount: 0,
        retryLimit: 3,
      }),
    ).toEqual({ outcome: 'failed' });
    expect(badExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_INVALID_FILE' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );

    const { runtime: emptyRt, execute: emptyExec } = makeRuntime({ mode: 'replace' });
    expect(
      await runMisaCatalogSyncJob({
        runtime: emptyRt,
        store: makeStore(FAKE_XLSX),
        extract: makeExtract({
          ok: true,
          kind: 'misa_catalog',
          slot: 'partners',
          detectedSlot: 'partners',
          sheetName: 'NCC',
          rows: [],
          skippedCount: 4,
          truncated: false,
        }),
        job: JOB,
        retryCount: 0,
        retryLimit: 3,
      }),
    ).toEqual({ outcome: 'failed' });
    expect(emptyExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_EMPTY_REPLACE' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );

    const blobCases = [
      [new BlobNotFoundError('k'), 'MISA_CATALOG_FILE_MISSING'],
      [new BlobIntegrityError({ key: 'k', generation: 'g', sha256: FAKE_XLSX_SHA }), 'MISA_CATALOG_INTEGRITY_ERROR'],
      [new BlobTooLargeError('k', EXTRACT_LIMITS.maxMisaCatalogBytes), 'MISA_CATALOG_TOO_LARGE'],
    ] as const;
    for (const [err, code] of blobCases) {
      const { runtime, execute } = makeRuntime();
      const failingStore = { get: vi.fn(async () => { throw err; }) } as unknown as BlobStore;
      expect(
        await runMisaCatalogSyncJob({
          runtime,
          store: failingStore,
          extract: makeExtract({ ok: true }),
          job: JOB,
          retryCount: 0,
          retryLimit: 3,
        }),
      ).toEqual({ outcome: 'failed' });
      expect(execute).toHaveBeenCalledWith(
        'finance.misa_master_catalog.record_sync',
        expect.objectContaining({ outcome: 'failed', errorCode: code }),
        { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
      );
    }
  });

  it('maps real extractor failures to MISA_CATALOG_SLOT_MISMATCH or MISA_CATALOG_PARSE_FAILED', async () => {
    const { runtime: mmRt, execute: mmExec } = makeRuntime();
    await runMisaCatalogSyncJob({
      runtime: mmRt,
      store: makeStore(FAKE_XLSX),
      extract: makeExtract({
        ok: false,
        code: 'invalid',
        message: 'Tệp tải lên không khớp danh mục: đang chọn NCC/KH (partners) nhưng tệp có cấu trúc Vật tư hàng hóa (items)',
      }),
      job: JOB,
      retryCount: 0,
      retryLimit: 3,
    });
    expect(mmExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_SLOT_MISMATCH' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );

    const { runtime: pfRt, execute: pfExec } = makeRuntime();
    await runMisaCatalogSyncJob({
      runtime: pfRt,
      store: makeStore(FAKE_XLSX),
      extract: makeExtract({ ok: false, code: 'invalid', message: 'Không nhận diện được cấu trúc tiêu đề MISA' }),
      job: JOB,
      retryCount: 0,
      retryLimit: 3,
    });
    expect(pfExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'MISA_CATALOG_PARSE_FAILED' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );
  });

  it('throws on transient ExtractServiceError before final retry and records SERVICE_UNAVAILABLE on final attempt', async () => {
    const failingExtract = {
      extract: vi.fn(async () => {
        throw new ExtractServiceError('unreachable', 'down');
      }),
    } as unknown as ExtractClient;
    const { runtime: retryRt, execute: retryExec } = makeRuntime();
    await expect(
      runMisaCatalogSyncJob({
        runtime: retryRt,
        store: makeStore(FAKE_XLSX),
        extract: failingExtract,
        job: JOB,
        retryCount: 0,
        retryLimit: 3,
      }),
    ).rejects.toBeInstanceOf(ExtractServiceError);
    expect(retryExec).not.toHaveBeenCalled();

    const { runtime: finalRt, execute: finalExec } = makeRuntime();
    expect(
      await runMisaCatalogSyncJob({
        runtime: finalRt,
        store: makeStore(FAKE_XLSX),
        extract: failingExtract,
        job: JOB,
        retryCount: 3,
        retryLimit: 3,
      }),
    ).toEqual({ outcome: 'failed' });
    expect(finalExec).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      expect.objectContaining({ outcome: 'failed', errorCode: 'SERVICE_UNAVAILABLE' }),
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );
  });

  it('strips rowNo and commits parsed rows via finance.misa_master_catalog.record_sync', async () => {
    const { runtime, execute } = makeRuntime();
    const res = await runMisaCatalogSyncJob({
      runtime,
      store: makeStore(FAKE_XLSX),
      extract: makeExtract({
        ok: true,
        kind: 'misa_catalog',
        slot: 'partners',
        detectedSlot: 'partners',
        sheetName: 'NCC',
        rows: [
          {
            rowNo: 2,
            code: 'NCC01',
            name: 'Công ty ABC',
            taxCode: '0312345678',
            address: 'TP.HCM',
            unit: null,
            warehouseCode: null,
            stockAccount: null,
            parentCode: null,
            entryDate: null,
            voucherNo: null,
            debitAccount: null,
            creditAccount: null,
            amount: null,
          },
        ],
        skippedCount: 0,
        truncated: false,
      }),
      job: JOB,
      retryCount: 0,
      retryLimit: 3,
    });

    expect(res).toEqual({ outcome: 'idle' });
    expect(execute).toHaveBeenCalledWith(
      'finance.misa_master_catalog.record_sync',
      {
        legalEntityId: ENTITY_ID,
        catalogSlot: 'partners',
        fileId: FILE_ID,
        outcome: 'ok',
        detectedSlot: 'partners',
        mode: 'merge',
        truncated: false,
        skippedCount: 0,
        sourceSha256: FAKE_XLSX_SHA,
        entries: [
          {
            code: 'NCC01',
            name: 'Công ty ABC',
            taxCode: '0312345678',
            address: 'TP.HCM',
            unit: null,
            warehouseCode: null,
            stockAccount: null,
            parentCode: null,
            entryDate: null,
            voucherNo: null,
            debitAccount: null,
            creditAccount: null,
            amount: null,
          },
        ],
      },
      { actor: MISA_CATALOG_WORKER_ACTOR, orgId: ORG_ID },
    );
  });
});
