// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the MISA 5-catalog upload/sync kernel bridge (Wave 33-1, Refs #13538).
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import { BlobIntegrityError, BlobNotFoundError, BlobTooLargeError, type BlobStore, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  misaCatalogSummaryOf,
  runMisaCatalogUploadAndSync,
  sliceMisaCatalogView,
  type StoredMisaCatalogSlotView,
} from '../src/finance-misa-catalog.ts';

const ORG_ID = '01950000-0000-7000-8000-000000000001';
const FILE_ID = '01950000-0000-7000-8000-000000000002';
const ENTITY_ID = '01950000-0000-7000-8000-000000000003';
const ACTOR: UserActor = { type: 'user', userId: '01950000-0000-7000-8000-000000000004', aal: 'aal1' };

// Minimal ZIP header bytes (PK\x03\x04) so magic-byte check passes before reaching ludy-extract.
const FAKE_XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const FAKE_XLSX_SHA = createHash('sha256').update(FAKE_XLSX).digest('hex');

function makeStore(bytes: Uint8Array): BlobStore {
  return {
    get: vi.fn(async () => bytes),
  } as unknown as BlobStore;
}

function makeRuntime(fileOverrides: Record<string, unknown> = {}, syncResult: Record<string, unknown> = {}) {
  const query = vi.fn(async () => ({
    id: FILE_ID,
    sha256: FAKE_XLSX_SHA,
    storage_key: `org/${ORG_ID}/${FAKE_XLSX_SHA}`,
    generation: 'gen-1',
    size_bytes: String(FAKE_XLSX.byteLength),
    source: 'import',
    ...fileOverrides,
  }));
  const execute = vi.fn(async () => ({
    legalEntityId: ENTITY_ID,
    catalogSlot: 'partners',
    syncMode: 'merge',
    addedCount: 2,
    updatedCount: 1,
    unchangedCount: 0,
    replacedCount: 0,
    totalCount: 3,
    sourceSha256: FAKE_XLSX_SHA,
    updatedAt: '2026-12-28T10:00:00.000Z',
    ...syncResult,
  }));
  return { runtime: { query, execute } as unknown as Runtime, query, execute };
}

function makeExtract(response: unknown): ExtractClient {
  return {
    extract: vi.fn(async () => response),
  } as unknown as ExtractClient;
}

describe('finance-misa-catalog bridge (#13538)', () => {
  it('strips entries in misaCatalogSummaryOf and caps preview rows in sliceMisaCatalogView', () => {
    const view: StoredMisaCatalogSlotView = {
      legalEntityId: ENTITY_ID,
      catalogSlot: 'items',
      entryCount: 3,
      syncMode: 'merge',
      sourceSha256: FAKE_XLSX_SHA,
      updatedAt: '2026-12-28T10:00:00.000Z',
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
    expect(summary).toEqual({
      legalEntityId: ENTITY_ID,
      catalogSlot: 'items',
      entryCount: 3,
      syncMode: 'merge',
      sourceSha256: FAKE_XLSX_SHA,
      updatedAt: '2026-12-28T10:00:00.000Z',
    });
    expect('entries' in summary).toBe(false);

    const sliced = sliceMisaCatalogView(view, 2);
    expect(sliced.entries).toHaveLength(2);
    expect(sliced.previewTruncated).toBe(true);
    expect(sliceMisaCatalogView(view, 10).previewTruncated).toBe(false);
  });

  it('refuses files larger than 10 MiB before reading blob storage', async () => {
    const { runtime, execute } = makeRuntime({ size_bytes: String(EXTRACT_LIMITS.maxMisaCatalogBytes + 1) });
    const store = makeStore(FAKE_XLSX);
    const extract = makeExtract({ ok: true });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store,
        extract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_TOO_LARGE', status: 413 });
    expect(store.get).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses sensitive upload sources while allowing deduplicated upload source', async () => {
    const { runtime: sensitiveRt } = makeRuntime({ source: 'hr_evidence' });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime: sensitiveRt,
        store: makeStore(FAKE_XLSX),
        extract: makeExtract({ ok: true }),
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_INVALID_FILE', status: 422 });

    const { runtime: uploadRt, execute } = makeRuntime({ source: 'upload' });
    const extract = makeExtract({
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
      truncated: false,
    });
    const res = await runMisaCatalogUploadAndSync({
      runtime: uploadRt,
      store: makeStore(FAKE_XLSX),
      extract,
      orgId: ORG_ID,
      actor: ACTOR,
      input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(res.totalCount).toBe(3);
  });

  it('refuses empty replace uploads so stored catalogs are never wiped accidentally', async () => {
    const { runtime, execute } = makeRuntime();
    const extract = makeExtract({
      ok: true,
      kind: 'misa_catalog',
      slot: 'general_ledger',
      detectedSlot: 'general_ledger',
      sheetName: 'NKC',
      rows: [],
      skippedCount: 5,
      truncated: false,
    });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'general_ledger', mode: 'replace' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_EMPTY_REPLACE', status: 422 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses non-ZIP bytes and maps ExtractServiceError to 503', async () => {
    const badBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const badSha = createHash('sha256').update(badBytes).digest('hex');
    const { runtime: badRt } = makeRuntime({ sha256: badSha, size_bytes: String(badBytes.byteLength) });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime: badRt,
        store: makeStore(badBytes),
        extract: makeExtract({ ok: true }),
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_INVALID_FILE', status: 422 });

    const { runtime } = makeRuntime();
    const failingExtract = {
      extract: vi.fn(async () => {
        throw new ExtractServiceError('unreachable', 'down');
      }),
    } as unknown as ExtractClient;
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract: failingExtract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('maps real extractor failures ({ ok: false }) to MISA_CATALOG_SLOT_MISMATCH / MISA_CATALOG_PARSE_FAILED (422) and handles missing store/extract (503)', async () => {
    const { runtime, execute } = makeRuntime();
    const mismatchExtract = makeExtract({
      ok: false,
      code: 'invalid',
      message: 'Tệp tải lên không khớp danh mục: đang chọn NCC/KH (partners) nhưng tệp có cấu trúc Vật tư hàng hóa (items)',
    });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract: mismatchExtract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_SLOT_MISMATCH', status: 422 });
    const parseFailedExtract = makeExtract({
      ok: false,
      code: 'invalid',
      message: 'Không nhận diện được cấu trúc tiêu đề MISA',
    });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract: parseFailedExtract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_PARSE_FAILED', status: 422 });
    expect(execute).not.toHaveBeenCalled();

    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: undefined,
        extract: makeExtract({ ok: true }),
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', status: 503 });

    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract: undefined,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('maps BlobStore errors to 404, 409, and 413', async () => {
    const { runtime } = makeRuntime();
    const cases = [
      [new BlobNotFoundError('k'), 'MISA_CATALOG_FILE_MISSING', 404],
      [new BlobIntegrityError({ key: 'k', generation: 'g', sha256: FAKE_XLSX_SHA }), 'MISA_CATALOG_INTEGRITY_ERROR', 409],
      [new BlobTooLargeError('k', EXTRACT_LIMITS.maxMisaCatalogBytes), 'MISA_CATALOG_TOO_LARGE', 413],
    ] as const;
    for (const [err, code, status] of cases) {
      const failingStore = { get: vi.fn(async () => { throw err; }) } as unknown as BlobStore;
      await expect(
        runMisaCatalogUploadAndSync({
          runtime,
          store: failingStore,
          extract: makeExtract({ ok: true }),
          orgId: ORG_ID,
          actor: ACTOR,
          input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'merge' },
        }),
      ).rejects.toMatchObject({ code, status });
    }
  });

  it('refuses detected slot mismatches without calling Runtime.execute', async () => {
    const { runtime, execute } = makeRuntime();
    const extract = makeExtract({
      ok: true,
      kind: 'misa_catalog',
      slot: 'partners',
      detectedSlot: 'items',
      sheetName: 'VTHH',
      rows: [],
      skippedCount: 0,
      truncated: false,
    });
    await expect(
      runMisaCatalogUploadAndSync({
        runtime,
        store: makeStore(FAKE_XLSX),
        extract,
        orgId: ORG_ID,
        actor: ACTOR,
        input: { fileId: FILE_ID, expectedSlot: 'partners', mode: 'replace' },
      }),
    ).rejects.toMatchObject({ code: 'MISA_CATALOG_SLOT_MISMATCH', status: 422 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('strips rowNo and forwards verified sha256 and sync mode to Runtime.execute', async () => {
    const { runtime, execute } = makeRuntime();
    const extract = makeExtract({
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
      skippedCount: 1,
      truncated: false,
    });

    const res = await runMisaCatalogUploadAndSync({
      runtime,
      store: makeStore(FAKE_XLSX),
      extract,
      orgId: ORG_ID,
      actor: ACTOR,
      input: {
        fileId: FILE_ID,
        expectedSlot: 'partners',
        mode: 'merge',
        legalEntityId: ENTITY_ID,
      },
    });

    expect(execute).toHaveBeenCalledWith(
      'finance.misa_master_catalog.sync',
      {
        legalEntityId: ENTITY_ID,
        expectedSlot: 'partners',
        detectedSlot: 'partners',
        mode: 'merge',
        truncated: false,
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
      { actor: ACTOR, orgId: ORG_ID },
    );
    expect(res.skippedCount).toBe(1);
    expect(res.sheetName).toBe('NCC');
    expect(res.totalCount).toBe(3);
  });
});
