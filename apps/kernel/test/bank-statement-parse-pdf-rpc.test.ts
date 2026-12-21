// SPDX-License-Identifier: AGPL-3.0-only
// RPC authorization, file-binding defense-in-depth, runtime ExtractClient fallback, 503 store guard,
// balance-mismatch reporting, and rate-limit tests for bank.parsePdf (Wave 7B-2B, #10905).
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

const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

const SAMPLE_VCB_TEXT = [
  'NGAN HANG TMCP NGOAI THUONG VIET NAM - VIETCOMBANK',
  'SAO KE TAI KHOAN',
  'So tai khoan: 001100001234',
  'So du dau ky: 10.000.000',
  'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
  '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Thu tien khach hang A',
  '02/09/2026 | 5201.00002 | 500.000 | 0 | 11.500.000 | Thanh toan phi dich vu',
  'So du cuoi ky: 11.500.000',
].join('\n');

const SAMPLE_MISMATCH_TEXT = [
  'NGAN HANG TMCP KY THUONG VIET NAM - TECHCOMBANK',
  'SAO KE TAI KHOAN',
  'So tai khoan: 190300009876',
  'So du dau ky: 10.000.000',
  'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
  '01/09/2026 | FT26001 | 0 | 2.000.000 | 12.000.000 | Thu tien khach hang',
  '02/09/2026 | FT26002 | 500.000 | 0 | 9.999.000 | Dong lech so du',
  'So du cuoi ky: 9.999.000',
].join('\n');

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

  async function callParsePdf(input: Record<string, unknown>) {
    const req = new Request('https://api.example.test/api/rpc/bank/parsePdf', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: OWNER_CTX });
    if (!matched.matched) throw new Error('RPC route not matched');
    return matched.response;
  }

  return { callParsePdf, executeFn, queryFn };
}

describe('bank.parsePdf RPC (#10905)', () => {
  it('parses a VCB PDF bank statement with masked account number and verified running balance without calling execute', async () => {
    const sha256 = sha256Hex(SAMPLE_PDF_BYTES);
    const store = new MemoryStore();
    store.blobs.set('org/vcb.pdf', SAMPLE_PDF_BYTES);

    const h = makeHarness({
      store,
      registerExtract: {
        extract: async (kind) => {
          expect(kind).toBe('pdf_text');
          return { ok: true, kind: 'pdf_text', pages: 1, text: SAMPLE_VCB_TEXT } as never;
        },
      },
      query: async (name) => {
        if (name === 'finance.bank.statement_parse_pdf') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'sao-ke-vcb.pdf',
            sha256,
            storageKey: 'org/vcb.pdf',
            generation: null,
            sizeBytes: SAMPLE_PDF_BYTES.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256,
            storage_key: 'org/vcb.pdf',
            generation: null,
            size_bytes: String(SAMPLE_PDF_BYTES.byteLength),
            source: 'upload',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });

    const res = await h.callParsePdf({ fileId: FILE_ID, legalEntityId: ENTITY_ID });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      json: {
        bankCode: string;
        accountNumberMask: string | null;
        balanceVerified: boolean;
        balanceMismatchCount: number;
        rows: Array<{ moneyIn: string; moneyOut: string; balance: string }>;
      };
    };
    expect(payload.json.bankCode).toBe('VCB');
    expect(payload.json.accountNumberMask).toBe('********1234');
    expect(payload.json.accountNumberMask).not.toContain('00110000');
    expect(payload.json.balanceVerified).toBe(true);
    expect(payload.json.balanceMismatchCount).toBe(0);
    expect(payload.json.rows).toHaveLength(2);
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('reports running-balance mismatch on a TCB PDF statement so UI warns before staging confirmation', async () => {
    const sha256 = sha256Hex(SAMPLE_PDF_BYTES);
    const store = new MemoryStore();
    store.blobs.set('org/tcb.pdf', SAMPLE_PDF_BYTES);

    const h = makeHarness({
      store,
      registerExtract: {
        extract: async () => ({ ok: true, kind: 'pdf_text', pages: 1, text: SAMPLE_MISMATCH_TEXT }) as never,
      },
      query: async (name) => {
        if (name === 'finance.bank.statement_parse_pdf') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'sao-ke-tcb.pdf',
            sha256,
            storageKey: 'org/tcb.pdf',
            generation: null,
            sizeBytes: SAMPLE_PDF_BYTES.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256,
            storage_key: 'org/tcb.pdf',
            generation: null,
            size_bytes: String(SAMPLE_PDF_BYTES.byteLength),
            source: 'upload',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });

    const res = await h.callParsePdf({ fileId: FILE_ID });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      json: { bankCode: string; balanceVerified: boolean; balanceMismatchCount: number };
    };
    expect(payload.json.bankCode).toBe('TCB');
    expect(payload.json.balanceVerified).toBe(false);
    expect(payload.json.balanceMismatchCount).toBeGreaterThan(0);
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('returns 403 on RBAC denial or kernel.file.get binding mismatch, 503 without store, and 429 on rate limit', async () => {
    const sha256 = sha256Hex(SAMPLE_PDF_BYTES);
    const store = new MemoryStore();
    store.blobs.set('org/vcb.pdf', SAMPLE_PDF_BYTES);

    const forbidden = makeHarness({
      store,
      query: async (name) => {
        if (name === 'finance.bank.statement_parse_pdf') {
          throw new DomainError('FORBIDDEN', 403, 'Không có quyền');
        }
        throw new Error(`unexpected query ${name}`);
      },
    });
    expect((await forbidden.callParsePdf({ fileId: FILE_ID })).status).toBe(403);

    const mismatched = makeHarness({
      store,
      query: async (name) => {
        if (name === 'finance.bank.statement_parse_pdf') {
          return {
            legalEntityId: ENTITY_ID,
            fileId: FILE_ID,
            fileName: 'sao-ke.pdf',
            sha256,
            storageKey: 'org/vcb.pdf',
            generation: null,
            sizeBytes: SAMPLE_PDF_BYTES.byteLength,
          };
        }
        if (name === 'kernel.file.get') {
          return {
            id: FILE_ID,
            sha256: '0'.repeat(64),
            storage_key: 'org/vcb.pdf',
            generation: null,
            size_bytes: String(SAMPLE_PDF_BYTES.byteLength),
            source: 'sign_sealed',
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
    });
    expect((await mismatched.callParsePdf({ fileId: FILE_ID })).status).toBe(403);

    const baseQuery = async (name: string) => {
      if (name === 'finance.bank.statement_parse_pdf') {
        return {
          legalEntityId: ENTITY_ID,
          fileId: FILE_ID,
          fileName: 'sao-ke.pdf',
          sha256,
          storageKey: 'org/vcb.pdf',
          generation: null,
          sizeBytes: SAMPLE_PDF_BYTES.byteLength,
        };
      }
      if (name === 'kernel.file.get') {
        return {
          id: FILE_ID,
          sha256,
          storage_key: 'org/vcb.pdf',
          generation: null,
          size_bytes: String(SAMPLE_PDF_BYTES.byteLength),
          source: 'upload',
        };
      }
      throw new Error(`unexpected query ${name}`);
    };

    const noStore = makeHarness({ query: baseQuery });
    expect((await noStore.callParsePdf({ fileId: FILE_ID })).status).toBe(503);

    const limited = makeHarness({
      store,
      registerExtract: {
        extract: async () => ({ ok: true, kind: 'pdf_text', pages: 1, text: SAMPLE_VCB_TEXT }) as never,
      },
      query: baseQuery,
    });
    for (let i = 0; i < 20; i += 1) {
      expect((await limited.callParsePdf({ fileId: FILE_ID })).status).toBe(200);
    }
    expect((await limited.callParsePdf({ fileId: FILE_ID })).status).toBe(429);
  });
});
