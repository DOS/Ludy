// SPDX-License-Identifier: AGPL-3.0-only
// RPC authorization, file-binding defense-in-depth, runtime ExtractClient fallback, 503 store guard,
// and rate-limit tests for financeMonthEnd.taxFilingReceipts.parse (Wave 7B-2A, #10904).
import { describe, expect, it, vi } from 'vitest';
import type { ExtractClient } from '@ludy/extract-contract';
import { DomainError, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { registerRuntimeExtractClient } from '../src/hr-id-ocr.ts';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const FILE_ID = '44444444-4444-4444-8444-444444444444';

const OWNER_CTX: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'owner@example.test',
    name: 'Test Owner',
    aal: 'aal2',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: Math.floor(Date.now() / 1000),
  },
};

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error('missing blob');
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const SAMPLE_GNT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu>
  <GiayNopTien>
    <TTinChung>
      <soChungTu>GNT-RPC-001</soChungTu>
      <ngayNop>2026-10-20</ngayNop>
      <mst>0100000001</mst>
      <tenKBNN>KBNN Hoan Kiem</tenKBNN>
      <tenNganHang>Vietcombank</tenNganHang>
      <tongTien>15000000</tongTien>
    </TTinChung>
    <NDungGNT>
      <CTietNopTien>
        <tieuMuc>1701</tieuMuc>
        <kyThue>00/09/2026</kyThue>
        <soTien>15000000</soTien>
      </CTietNopTien>
    </NDungGNT>
  </GiayNopTien>
</HSoThueDTu>`;

const SAMPLE_GNT_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

function makeHarness(options: {
  store?: BlobStore;
  registerExtract?: ExtractClient;
  query: (name: string, input: Record<string, unknown>) => Promise<unknown>;
}) {
  const executeFn = vi.fn(async () => ({}));
  const queryFn = vi.fn(options.query);
  const runtime = {
    installed: (mod: string) => mod === 'finance',
    forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
    query: queryFn,
    execute: executeFn,
  } as unknown as Runtime;

  if (options.registerExtract) {
    registerRuntimeExtractClient(runtime, options.registerExtract);
  }

  // Pass extract = undefined just like apps/kernel/src/http.ts:1712 to verify getRuntimeExtractClient fallback.
  const handler = createRpcHandler(
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    null,
    undefined,
    null,
    options.store,
    undefined,
  );

  async function callParse(input: Record<string, unknown>) {
    const req = new Request('https://api.example.test/api/rpc/financeMonthEnd/taxFilingReceipts/parse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: OWNER_CTX });
    if (!matched.matched) throw new Error('RPC route not matched');
    return matched.response;
  }

  return { callParse, executeFn, queryFn };
}

describe('financeMonthEnd.taxFilingReceipts.parse RPC (#10904)', () => {
  it('parses an uploaded XML GNT receipt without calling execute (never auto-saves)', async () => {
    const bytes = new TextEncoder().encode(SAMPLE_GNT_XML);
    const sha256 = sha256Hex(bytes);
    const store = new MemoryStore();
    store.blobs.set('org/gnt.xml', bytes);

    const h = makeHarness({
      store,
      query: async (name) => {
        if (name === 'finance.tax_filing_receipt.parse') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'gnt-vat.xml',
            contentType: 'application/xml',
            sha256,
            storageKey: 'org/gnt.xml',
            generation: null,
            sizeBytes: bytes.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256,
            storage_key: 'org/gnt.xml',
            generation: null,
            size_bytes: String(bytes.byteLength),
            source: 'upload',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });

    const res = await h.callParse({ fileId: FILE_ID, legalEntityId: ENTITY_ID });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { json: { fileId: string; parsed: { receiptNumber: string; subcode: string; amount: string; taxPeriod: string } } };
    expect(payload.json.fileId).toBe(FILE_ID);
    expect(payload.json.parsed).toMatchObject({
      receiptNumber: 'GNT-RPC-001',
      subcode: '1701',
      amount: '15000000',
      taxPeriod: '2026-09',
    });
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('resolves runtime-registered ExtractClient for PDF GNT parsing when createRpcHandler extract arg is undefined', async () => {
    const sha256 = sha256Hex(SAMPLE_GNT_PDF_BYTES);
    const store = new MemoryStore();
    store.blobs.set('org/gnt.pdf', SAMPLE_GNT_PDF_BYTES);

    const registerExtract: ExtractClient = {
      extract: async (kind) => {
        expect(kind).toBe('pdf_text');
        return {
          ok: true,
          kind: 'pdf_text',
          pages: 1,
          text: [
            'GIAY NOP TIEN VAO NGAN SACH NHA NUOC',
            'Mau so: C1-02/NS',
            'So chung tu: GNT-PDF-777',
            'Ngay nop: 21/10/2026',
            'MST: 0100000001',
            'Tieu muc: 1052 | Q3/2026 | 25.000.000 VND',
            'Tong cong: 25.000.000 VND',
          ].join('\n'),
        } as never;
      },
    };

    const h = makeHarness({
      store,
      registerExtract,
      query: async (name) => {
        if (name === 'finance.tax_filing_receipt.parse') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'gnt-cit.pdf',
            contentType: 'application/pdf',
            sha256,
            storageKey: 'org/gnt.pdf',
            generation: null,
            sizeBytes: SAMPLE_GNT_PDF_BYTES.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256,
            storage_key: 'org/gnt.pdf',
            generation: null,
            size_bytes: String(SAMPLE_GNT_PDF_BYTES.byteLength),
            source: 'upload',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });

    const res = await h.callParse({ fileId: FILE_ID });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { json: { parsed: { receiptNumber: string; subcode: string; taxPeriod: string; amount: string } } };
    expect(payload.json.parsed).toMatchObject({
      receiptNumber: 'GNT-PDF-777',
      subcode: '1052',
      taxPeriod: '2026-Q3',
      amount: '25000000',
    });
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('returns 403 when RBAC denies parse or when kernel.file.get binding mismatches (source/sha256/storage_key)', async () => {
    const store = new MemoryStore();

    const forbidden = makeHarness({
      store,
      query: async (name) => {
        if (name === 'finance.tax_filing_receipt.parse') {
          throw new DomainError('FORBIDDEN', 403, 'Không có quyền');
        }
        throw new Error(`unexpected query ${name}`);
      },
    });
    expect((await forbidden.callParse({ fileId: FILE_ID })).status).toBe(403);

    const bytes = new TextEncoder().encode(SAMPLE_GNT_XML);
    const sha256 = sha256Hex(bytes);
    const mismatched = makeHarness({
      store,
      query: async (name) => {
        if (name === 'finance.tax_filing_receipt.parse') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'gnt.xml',
            contentType: 'application/xml',
            sha256,
            storageKey: 'org/gnt.xml',
            generation: null,
            sizeBytes: bytes.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256: '0'.repeat(64),
            storage_key: 'org/gnt.xml',
            generation: null,
            size_bytes: String(bytes.byteLength),
            source: 'sign_sealed',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });
    expect((await mismatched.callParse({ fileId: FILE_ID })).status).toBe(403);
  });

  it('returns 503 when BlobStore is unavailable and 429 when rate limit is exceeded', async () => {
    const bytes = new TextEncoder().encode(SAMPLE_GNT_XML);
    const sha256 = sha256Hex(bytes);
    const baseQuery = async (name: string) => {
      if (name === 'finance.tax_filing_receipt.parse') {
        return {
          legalEntityId: ENTITY_ID,
          fileId: FILE_ID,
          fileName: 'gnt.xml',
          contentType: 'application/xml',
          sha256,
          storageKey: 'org/gnt.xml',
          generation: null,
          sizeBytes: bytes.byteLength,
        };
      }
      if (name === 'kernel.file.get') {
        return {
          id: FILE_ID,
          sha256,
          storage_key: 'org/gnt.xml',
          generation: null,
          size_bytes: String(bytes.byteLength),
          source: 'upload',
        };
      }
      throw new Error(`unexpected query ${name}`);
    };

    const noStore = makeHarness({ store: undefined, query: baseQuery });
    expect((await noStore.callParse({ fileId: FILE_ID })).status).toBe(503);

    const store = new MemoryStore();
    store.blobs.set('org/gnt.xml', bytes);
    const limited = makeHarness({ store, query: baseQuery });
    for (let i = 0; i < 20; i += 1) {
      expect((await limited.callParse({ fileId: FILE_ID })).status).toBe(200);
    }
    expect((await limited.callParse({ fileId: FILE_ID })).status).toBe(429);
  });
});
