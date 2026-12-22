// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP edge tests for eSign audit dossier ZIP endpoints (#5965, Slice 7c-5):
// HEAD -> 405, extension token -> 403, MODULE_OFF -> 404, EXPORT_BUSY -> 503 Retry-After: 2,
// 150 MiB byte budget -> 413, pre-response sign.dossier.export audit, and sandboxed ZIP headers.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import type pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ORG_HEADER, SIGN_DOSSIER_MAX_RAW_BYTES } from '@ludy/kernel-contract';
import { DomainError, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import type { SignDossierDataResult } from '@ludy/mod-sign';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const USER_ID = '01900000-0000-7000-8000-000000000020';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000030';
const SEALED_FILE_ID = '01900000-0000-7000-8000-000000000040';
const IMAGE_FILE_ID = '01900000-0000-7000-8000-000000000041';

const SAMPLE_JPEG_BYTES = Uint8Array.of(
  0xff, 0xd8,
  0xff, 0xe0, 0x00, 0x10,
  0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11,
  0x08, 0x00, 0x40, 0x00, 0x60, 0x03,
  0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  0xff, 0xd9,
);

const WEB_DIST = mkdtempSync(join(tmpdir(), 'ludy-sign-dossier-http-'));
writeFileSync(join(WEB_DIST, 'index.html'), '<!doctype html><title>Ludy</title>');

afterAll(() => {
  rmSync(WEB_DIST, { recursive: true, force: true });
});

function buildUser(extension = false): AuthUser {
  return {
    userId: USER_ID,
    email: 'owner@example.com',
    name: 'Owner',
    aal: 'aal2',
    sessionId: 'sess-1',
    mfaAt: 1_700_000_000,
    ...(extension
      ? {
          extension: {
            tokenId: '01900000-0000-7000-8000-000000000099',
            orgId: ORG_ID,
            userId: USER_ID,
            scopes: ['meetings'] as never,
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        }
      : {}),
  };
}

function buildConfig() {
  return loadConfig({
    DATABASE_URL: 'postgres://localhost/x',
    AUTH_JWT_SECRET: 'x'.repeat(32),
    AUTH_ISSUER: 'ludy-auth',
    AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
    STATUS_FILE: join(WEB_DIST, 'status.json').replace(/^[A-Za-z]:[\\/]/, '/').replace(/\\/g, '/'),
    WEB_DIST,
  });
}

function parseZipEntries(zipBytes: Uint8Array): Map<string, { method: number; text: string }> {
  const buf = Buffer.from(zipBytes);
  const out = new Map<string, { method: number; text: string }>();
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const sig = buf.readUInt32LE(pos);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    expect(sig).toBe(0x04034b50);
    const method = buf.readUInt16LE(pos + 8);
    const crc = buf.readUInt32LE(pos + 14);
    const compSize = buf.readUInt32LE(pos + 18);
    const uncompSize = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? payload : inflateRawSync(payload);
    expect(raw.byteLength).toBe(uncompSize);
    expect(crc32(raw) >>> 0).toBe(crc);
    out.set(name, { method, text: raw.toString('utf8') });
    pos = dataStart + compSize;
  }
  return out;
}

function createHarness(options: {
  signOn?: boolean;
  extension?: boolean;
  busy?: boolean;
  oversizedFile?: boolean;
  includeImageAttachment?: boolean;
} = {}) {
  const sealedBytes = Buffer.from('%PDF-1.4\n% sealed-pdf\n%%EOF\n', 'utf8');
  const sealedSha = sha256Hex(sealedBytes);
  const imageBytes = Buffer.from(SAMPLE_JPEG_BYTES);
  const imageSha = sha256Hex(imageBytes);
  const executed: Array<{ name: string; input: unknown }> = [];

  const dossierData: SignDossierDataResult = {
    mode: 'single',
    generatedAt: '2026-07-15T10:00:00.000Z',
    filters: {},
    totalMatched: 1,
    truncated: false,
    readiness: {
      totalMatched: 1,
      truncated: false,
      readyCount: 1,
      incompleteCount: 0,
      attentionCount: 0,
      items: [
        {
          envelopeId: ENVELOPE_ID,
          title: 'Hop dong dich vu Q3',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-ABCD-1234-EFGH',
          sourceKind: 'standalone',
          counterpartyName: 'Cong ty TNHH Minh Anh',
          taxCode: '0312345678',
          contractValue: '15000000',
          formulaTotal: '15000000',
          currency: 'VND',
          sentAt: '2026-07-01T00:00:00.000Z',
          completedAt: '2026-07-02T00:00:00.000Z',
          effectiveDate: '2026-07-01',
          expiryDate: '2027-07-01',
          depositMemo: null,
          depositAmount: null,
          depositCurrency: null,
          hasDepositProof: false,
          kycStatus: 'matched',
          hasChildFollowup: true,
          readinessStatus: 'ready',
          missingItems: [],
          issues: [],
        },
      ],
    },
    items: [
      {
        envelopeId: ENVELOPE_ID,
        folderName: '01-CS-ABCD-1234-EFGH-Hop-dong-dich-vu-Q3',
        sealedSha256: sealedSha,
        parentEnvelopeId: null,
        relationshipKind: null,
        readiness: {
          envelopeId: ENVELOPE_ID,
          title: 'Hop dong dich vu Q3',
          status: 'completed',
          sealStatus: 'sealed',
          certificateCode: 'CS-ABCD-1234-EFGH',
          sourceKind: 'standalone',
          counterpartyName: 'Cong ty TNHH Minh Anh',
          taxCode: '0312345678',
          contractValue: '15000000',
          formulaTotal: '15000000',
          currency: 'VND',
          sentAt: '2026-07-01T00:00:00.000Z',
          completedAt: '2026-07-02T00:00:00.000Z',
          effectiveDate: '2026-07-01',
          expiryDate: '2027-07-01',
          depositMemo: null,
          depositAmount: null,
          depositCurrency: null,
          hasDepositProof: false,
          kycStatus: 'matched',
          hasChildFollowup: true,
          readinessStatus: 'ready',
          missingItems: [],
          issues: [],
        },
        files: [
          {
            fileId: SEALED_FILE_ID,
            entryName: 'sealed.pdf',
            kind: 'sealed',
            storageKey: `org/${ORG_ID}/${sealedSha}`,
            generation: 'gen-1',
            sha256: sealedSha,
            sizeBytes: options.oversizedFile ? SIGN_DOSSIER_MAX_RAW_BYTES + 1 : sealedBytes.byteLength,
            filename: 'sealed.pdf',
            contentType: 'application/pdf',
          },
          ...(options.includeImageAttachment
            ? [
                {
                  fileId: IMAGE_FILE_ID,
                  entryName: 'attachments/01-cccd.jpg',
                  kind: 'attachment' as const,
                  storageKey: `org/${ORG_ID}/${imageSha}`,
                  generation: 'gen-2',
                  sha256: imageSha,
                  sizeBytes: options.oversizedFile ? SIGN_DOSSIER_MAX_RAW_BYTES + 1 : imageBytes.byteLength,
                  filename: 'cccd.jpg',
                  contentType: 'image/jpeg',
                  fieldLabel: 'Ảnh CCCD',
                  signerName: 'Nguyễn Văn An',
                },
              ]
            : []),
        ],
      },
    ],
  };

  const fakeDb = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
      executeQuery: async () => ({
        rows: [{ org_id: ORG_ID, slug: 'acme', name: 'Acme', role: 'owner' }],
      }),
    }),
  };

  const runtime = {
    installed: (mod: string) => mod === 'kernel' || mod === 'sign',
    modules: () => ['kernel', 'sign'],
    appOn: vi.fn(async () => options.signOn !== false),
    forUser: async <T>(_actor: unknown, fn: (db: never) => Promise<T>) => fn(fakeDb as never),
    query: vi.fn(async (name: string) => {
      if (name === 'sign.dossier.single_data') return dossierData;
      if (name === 'sign.dossier.bundle_data') return { ...dossierData, mode: 'bundle' as const };
      throw new DomainError('NOT_FOUND', 404, `Unexpected query ${name}`);
    }),
    execute: vi.fn(async (name: string, input: unknown) => {
      executed.push({ name, input });
      return { ok: true };
    }),
  } as unknown as Runtime;

  const store = {
    get: vi.fn(async (ref: { key: string }) =>
      ref.key === `org/${ORG_ID}/${imageSha}` ? imageBytes : sealedBytes,
    ),
  } as unknown as BlobStore;

  const exportsLimiter = new ConcurrencyLimiter({ total: 1, perKey: 1 });
  const holdRelease = options.busy ? exportsLimiter.tryAcquire(USER_ID) : null;

  const app = createHttpApp({
    config: buildConfig(),
    runtime,
    store,
    authenticate: async () => buildUser(options.extension),
    pool: {} as pg.Pool,
    aiEnabled: false,
    exports: exportsLimiter,
  });

  return { app, executed, holdRelease };
}

describe('sign-dossier-http endpoints (#5965)', () => {
  it('streams verified ZIP with security headers and logs sign.dossier.export before response', async () => {
    const { app, executed } = createHarness();
    const res = await app.request(`/api/sign/envelopes/${ENVELOPE_ID}/dossier.zip`, {
      method: 'GET',
      headers: {
        authorization: 'Bearer test',
        [ORG_HEADER]: 'acme',
      },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('content-disposition')).toContain('attachment;');
    expect(res.headers.get('content-disposition')).toContain('.zip');

    expect(executed).toEqual([
      {
        name: 'sign.dossier.export',
        input: expect.objectContaining({
          mode: 'single',
          envelopeId: ENVELOPE_ID,
          envelopeCount: 1,
          entryCount: 4,
        }),
      },
    ]);

    const zipBytes = new Uint8Array(await res.arrayBuffer());
    const entries = parseZipEntries(zipBytes);
    expect([...entries.keys()]).toEqual([
      '00-bang-ke-hop-dong.csv',
      'audit-readiness.json',
      'sealed.pdf',
      'README-xac-thuc.txt',
    ]);
    expect(entries.get('sealed.pdf')!.method).toBe(0);
    expect(entries.get('00-bang-ke-hop-dong.csv')!.method).toBe(8);
    expect(entries.get('00-bang-ke-hop-dong.csv')!.text.startsWith('\uFEFF')).toBe(true);
  });

  it('rejects HEAD (405 Allow: GET), extension token (403), MODULE_OFF (404), EXPORT_BUSY (503), and >150 MiB (413)', async () => {
    const base = createHarness();
    const headRes = await base.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/dossier.zip`, {
      method: 'HEAD',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get('allow')).toBe('GET');

    const ext = createHarness({ extension: true });
    const extRes = await ext.app.request('/api/sign/audit-dossier.zip', {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(extRes.status).toBe(403);

    const modOff = createHarness({ signOn: false });
    const modOffRes = await modOff.app.request('/api/sign/audit-dossier.zip', {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(modOffRes.status).toBe(404);
    expect(await modOffRes.json()).toMatchObject({ code: 'MODULE_OFF' });

    const busy = createHarness({ busy: true });
    try {
      const busyRes = await busy.app.request('/api/sign/audit-dossier.zip', {
        method: 'GET',
        headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
      });
      expect(busyRes.status).toBe(503);
      expect(busyRes.headers.get('retry-after')).toBe('2');
      expect(await busyRes.json()).toMatchObject({ code: 'EXPORT_BUSY' });
    } finally {
      busy.holdRelease?.();
    }

    const oversized = createHarness({ oversizedFile: true });
    const oversizedRes = await oversized.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/dossier.zip`, {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(oversizedRes.status).toBe(413);
    expect(await oversizedRes.json()).toMatchObject({ code: 'SIGN_DOSSIER_TOO_LARGE' });
  });

  it('embeds watermarked KYC PDF in dossier ZIP and serves /kyc-audit.pdf with full auth/security guards (#11873)', async () => {
    const withImage = createHarness({ includeImageAttachment: true });
    const zipRes = await withImage.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/dossier.zip`, {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(zipRes.status).toBe(200);
    const zipEntries = parseZipEntries(new Uint8Array(await zipRes.arrayBuffer()));
    expect(zipEntries.has('attachments/kyc-attachments-watermarked.pdf')).toBe(true);
    expect(zipEntries.get('attachments/kyc-attachments-watermarked.pdf')!.text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(withImage.executed[0]).toMatchObject({
      name: 'sign.dossier.export',
      input: expect.objectContaining({ entryCount: 6 }),
    });

    const pdfRes = await withImage.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('cache-control')).toBe('private, no-store');
    expect(pdfRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(pdfRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.toString('latin1').startsWith('%PDF-1.7\n')).toBe(true);
    expect(withImage.executed[1]).toMatchObject({
      name: 'sign.dossier.export',
      input: expect.objectContaining({ mode: 'single', envelopeId: ENVELOPE_ID, entryCount: 1 }),
    });

    const headRes = await withImage.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
      method: 'HEAD',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get('allow')).toBe('GET');

    const noImg = createHarness();
    const noImgRes = await noImg.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(noImgRes.status).toBe(404);
    expect(await noImgRes.json()).toMatchObject({ code: 'SIGN_NO_IMAGE_ATTACHMENTS' });

    const ext = createHarness({ extension: true, includeImageAttachment: true });
    expect(
      (
        await ext.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
          method: 'GET',
          headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
        })
      ).status,
    ).toBe(403);

    const modOff = createHarness({ signOn: false, includeImageAttachment: true });
    expect(
      (
        await modOff.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
          method: 'GET',
          headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
        })
      ).status,
    ).toBe(404);

    const busy = createHarness({ busy: true, includeImageAttachment: true });
    try {
      const busyRes = await busy.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
        method: 'GET',
        headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
      });
      expect(busyRes.status).toBe(503);
      expect(busyRes.headers.get('retry-after')).toBe('2');
    } finally {
      busy.holdRelease?.();
    }

    const oversizedImg = createHarness({ oversizedFile: true, includeImageAttachment: true });
    const oversizedImgRes = await oversizedImg.app.request(`/api/sign/envelopes/${ENVELOPE_ID}/kyc-audit.pdf`, {
      method: 'GET',
      headers: { authorization: 'Bearer test', [ORG_HEADER]: 'acme' },
    });
    expect(oversizedImgRes.status).toBe(413);
    expect(await oversizedImgRes.json()).toMatchObject({ code: 'SIGN_DOSSIER_TOO_LARGE' });
  });
});
