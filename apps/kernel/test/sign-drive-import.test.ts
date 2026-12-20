// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_DRIVE_DOCX_MIME,
  GOOGLE_DRIVE_GDOC_MIME,
  GOOGLE_DRIVE_PDF_MIME,
  GoogleDriveDocumentError,
  type MeetingPlatformAdapter,
} from '@ludy/channel';
import type { ExtractClient } from '@ludy/extract-contract';
import {
  BlobNotFoundError,
  DomainError,
  contentGeneration,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signDriveImportBlobKey, type SignDriveImportStatus } from '@ludy/mod-sign';
import { runSignDriveImportJob } from '../src/sign-drive-worker.ts';
import { handleSignDriveImportStart, handleSignDriveImportStatus } from '../src/sign-drive-rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID = '33333333-3333-4333-8333-333333333333';
const JOB_ID = '44444444-4444-4444-8444-444444444444';
const FILE_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123456789';
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const DOCX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

function makeStore(): BlobStore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, bytes) {
      const copy = new Uint8Array(bytes);
      blobs.set(key, copy);
      return contentGeneration(sha256Hex(copy));
    },
    async get(key) {
      const bytes = blobs.get(key);
      if (!bytes) throw new BlobNotFoundError(key);
      return new Uint8Array(bytes);
    },
    async delete(key) {
      blobs.delete(key);
    },
    async list(prefix) {
      return {
        blobs: [...blobs.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key, size: blobs.get(key)?.byteLength ?? 0, lastModified: new Date() })),
        next: null,
      };
    },
  };
}

const FAKE_BROKER: CredentialBroker = {
  id: 'k1',
  seal: () => ({ keyId: 'k1', envelope: Buffer.from('sealed') }),
  open: () => JSON.stringify({ accessToken: 'tok-google-1', expiresAt: new Date(Date.now() + 3600_000).toISOString() }),
};

const FAKE_ADAPTER = { provider: 'google_meet' } as unknown as MeetingPlatformAdapter;

describe('runSignDriveImportJob (worker)', () => {
  it('skips when sign app is off for the org (ADR-0053)', async () => {
    const store = makeStore();
    const res = await runSignDriveImportJob(
      {
        runtime: {
          appOn: async () => false,
          query: vi.fn(),
          execute: vi.fn(),
        },
        broker: FAKE_BROKER,
        store,
        extract: { extract: vi.fn() } as unknown as ExtractClient,
        adapters: { google_meet: FAKE_ADAPTER },
      },
      { orgId: ORG_ID, targetKind: 'sign_drive_import', jobId: JOB_ID, connectionId: CONN_ID, fileId: FILE_ID },
    );
    expect(res).toEqual({ status: 'skipped_app_off' });
  });

  it('inspects PDF and Google Doc exports via crove-extract pdf_inspect and records completion', async () => {
    for (const [sourceKind, mimeType] of [
      ['pdf', GOOGLE_DRIVE_PDF_MIME],
      ['google_doc', GOOGLE_DRIVE_GDOC_MIME],
    ] as const) {
      const store = makeStore();
      const executed: Array<{ command: string; input: Record<string, unknown> }> = [];
      const extract = {
        extract: vi.fn(async (kind: string) => {
          expect(kind).toBe('pdf_inspect');
          return { ok: true, kind: 'pdf_inspect', pageCount: 3, pages: [] };
        }),
      } as unknown as ExtractClient;

      const res = await runSignDriveImportJob(
        {
          runtime: {
            appOn: async () => true,
            query: async <O = unknown>() =>
              ({
                keyId: 'k1',
                envelope: Buffer.from('sealed').toString('base64'),
                provider: 'google_meet',
                externalAccount: 'user@example.test',
              }) as O,
            execute: async <O = unknown>(command: string, input: unknown) => {
              executed.push({ command, input: input as Record<string, unknown> });
              return { ok: true } as O;
            },
          },
          broker: FAKE_BROKER,
          store,
          extract,
          adapters: { google_meet: FAKE_ADAPTER },
          download: async () => ({
            fileId: FILE_ID,
            filename: 'Hop dong dich vu.pdf',
            mimeType,
            sourceKind,
            bytes: PDF_BYTES,
          }),
        },
        { orgId: ORG_ID, targetKind: 'sign_drive_import', jobId: JOB_ID, connectionId: CONN_ID, fileId: FILE_ID },
      );

      expect(res.status).toBe('completed');
      expect(executed).toHaveLength(1);
      expect(executed[0]?.command).toBe('sign.drive_import.complete');
      expect(executed[0]?.input).toMatchObject({
        jobId: JOB_ID,
        ok: true,
        sourceKind,
        pageCount: 3,
        pdfSha256: sha256Hex(PDF_BYTES),
      });
    }
  });

  it('converts DOCX via crove-extract docx_to_pdf and stages source DOCX when merge variables exist', async () => {
    const store = makeStore();
    const executed: Array<{ command: string; input: Record<string, unknown> }> = [];
    const extract = {
      extract: vi.fn(async (kind: string) => {
        expect(kind).toBe('docx_to_pdf');
        return {
          ok: true,
          kind: 'docx_to_pdf',
          pdfBase64: Buffer.from(PDF_BYTES).toString('base64'),
          pageCount: 2,
          warnings: ['headers_footers_simplified'],
          detectedVariables: ['ten_cong_ty'],
        };
      }),
    } as unknown as ExtractClient;

    const res = await runSignDriveImportJob(
      {
        runtime: {
          appOn: async () => true,
          query: async <O = unknown>() =>
            ({
              keyId: 'k1',
              envelope: Buffer.from('sealed').toString('base64'),
              provider: 'google_meet',
              externalAccount: 'user@example.test',
            }) as O,
          execute: async <O = unknown>(command: string, input: unknown) => {
            executed.push({ command, input: input as Record<string, unknown> });
            return { ok: true } as O;
          },
        },
        broker: FAKE_BROKER,
        store,
        extract,
        adapters: { google_meet: FAKE_ADAPTER },
        download: async () => ({
          fileId: FILE_ID,
          filename: 'Mau hop dong.docx',
          mimeType: GOOGLE_DRIVE_DOCX_MIME,
          sourceKind: 'docx',
          bytes: DOCX_BYTES,
        }),
      },
      { orgId: ORG_ID, targetKind: 'sign_drive_import', jobId: JOB_ID, connectionId: CONN_ID, fileId: FILE_ID },
    );

    expect(res.status).toBe('completed');
    expect(executed[0]?.input).toMatchObject({
      ok: true,
      sourceKind: 'docx',
      pageCount: 2,
      inputDocxSha256: sha256Hex(DOCX_BYTES),
      detectedVariables: ['ten_cong_ty'],
      warnings: ['headers_footers_simplified'],
    });
  });

  it('records SIGN_GOOGLE_NOT_CONNECTED when Google rejects the grant', async () => {
    const store = makeStore();
    const executed: Array<{ command: string; input: Record<string, unknown> }> = [];
    const res = await runSignDriveImportJob(
      {
        runtime: {
          appOn: async () => true,
          query: async <O = unknown>() =>
            ({
              keyId: 'k1',
              envelope: Buffer.from('sealed').toString('base64'),
              provider: 'google_meet',
              externalAccount: 'user@example.test',
            }) as O,
          execute: async <O = unknown>(command: string, input: unknown) => {
            executed.push({ command, input: input as Record<string, unknown> });
            return { ok: true } as O;
          },
        },
        broker: FAKE_BROKER,
        store,
        extract: { extract: vi.fn() } as unknown as ExtractClient,
        adapters: { google_meet: FAKE_ADAPTER },
        download: async () => {
          throw new GoogleDriveDocumentError('connection_expired');
        },
      },
      { orgId: ORG_ID, targetKind: 'sign_drive_import', jobId: JOB_ID, connectionId: CONN_ID, fileId: FILE_ID },
    );

    expect(res).toEqual({ status: 'failed', errorCode: 'SIGN_GOOGLE_NOT_CONNECTED' });
    expect(executed[0]?.input).toMatchObject({ ok: false, errorCode: 'SIGN_GOOGLE_NOT_CONNECTED' });
  });
});

describe('handleSignDriveImportStart / Status (RPC)', () => {
  it('returns SIGN_GOOGLE_NOT_CONNECTED (409) when caller has no active google_meet connection', async () => {
    const store = makeStore();
    await expect(
      handleSignDriveImportStart({
        runtime: {
          query: async <O = unknown>() => [] as O,
          execute: vi.fn(),
        },
        store,
        orgId: ORG_ID,
        actor: ACTOR,
        fileId: FILE_ID,
        waitMs: 0,
      }),
    ).rejects.toMatchObject({
      name: 'DomainError',
      code: 'SIGN_GOOGLE_NOT_CONNECTED',
      status: 409,
    });
  });

  it('finalizes a completed worker job by ingesting verified PDF as sign_document strictly as caller actor', async () => {
    const store = makeStore();
    const pdfSha = sha256Hex(PDF_BYTES);
    const metaBytes = new TextEncoder().encode(JSON.stringify({ filename: 'Hop dong Google Drive.pdf' }));
    const metaSha = sha256Hex(metaBytes);
    await store.put(signDriveImportBlobKey(ORG_ID, pdfSha), PDF_BYTES, 'application/pdf');
    await store.put(signDriveImportBlobKey(ORG_ID, metaSha), metaBytes, 'application/json');

    const executed: Array<{ command: string; input: Record<string, unknown> }> = [];
    const statusPayload: SignDriveImportStatus = {
      status: 'completed',
      jobId: JOB_ID,
      sourceKind: 'google_doc',
      pdfSha256: pdfSha,
      pdfStorageKey: signDriveImportBlobKey(ORG_ID, pdfSha),
      pdfSizeBytes: PDF_BYTES.byteLength,
      pageCount: 4,
      metaSha256: metaSha,
      metaStorageKey: signDriveImportBlobKey(ORG_ID, metaSha),
      inputDocxSha256: null,
      inputDocxStorageKey: null,
      warnings: [],
      detectedVariables: [],
      errorCode: null,
    };

    const result = await handleSignDriveImportStatus({
      runtime: {
        query: async <O = unknown>() => statusPayload as O,
        execute: async <O = unknown>(command: string, input: unknown) => {
          executed.push({ command, input: input as Record<string, unknown> });
          if (command === 'kernel.file.ingest') {
            return { fileId: '55555555-5555-4555-8555-555555555555', duplicate: false } as O;
          }
          return { ok: true } as O;
        },
      },
      store,
      orgId: ORG_ID,
      actor: ACTOR,
      jobId: JOB_ID,
    });

    expect(result).toEqual({
      status: 'completed',
      fileId: '55555555-5555-4555-8555-555555555555',
      filename: 'Hop dong Google Drive.pdf',
      pageCount: 4,
      sourceKind: 'google_doc',
      sourceDocxSha256: null,
      sourceDocxFileId: null,
      detectedVariables: [],
      warnings: [],
    });
    expect(executed.map((e) => e.command)).toEqual(['kernel.file.upload.admit', 'kernel.file.ingest']);
    expect(executed[1]?.input).toMatchObject({
      filename: 'Hop dong Google Drive.pdf',
      contentType: 'application/pdf',
      source: 'sign_document',
    });
  });

  it('rejects invalid file IDs before querying connections', async () => {
    const store = makeStore();
    const query = vi.fn();
    await expect(
      handleSignDriveImportStart({
        runtime: { query, execute: vi.fn() },
        store,
        orgId: ORG_ID,
        actor: ACTOR,
        fileId: '../bad',
        waitMs: 0,
      }),
    ).rejects.toBeInstanceOf(DomainError);
    expect(query).not.toHaveBeenCalled();
  });

  it('enforces kernel.file.upload.admit before putFile for source DOCX uploads with detected variables (#10561)', async () => {
    const store = makeStore();
    const pdfSha = sha256Hex(PDF_BYTES);
    const docxSha = sha256Hex(DOCX_BYTES);
    const metaBytes = new TextEncoder().encode(JSON.stringify({ filename: 'Mau hop dong.pdf' }));
    const metaSha = sha256Hex(metaBytes);
    await store.put(signDriveImportBlobKey(ORG_ID, pdfSha), PDF_BYTES, 'application/pdf');
    await store.put(signDriveImportBlobKey(ORG_ID, docxSha), DOCX_BYTES, GOOGLE_DRIVE_DOCX_MIME);
    await store.put(signDriveImportBlobKey(ORG_ID, metaSha), metaBytes, 'application/json');

    const executed: Array<{ command: string; input: Record<string, unknown> }> = [];
    const statusPayload: SignDriveImportStatus = {
      status: 'completed',
      jobId: '66666666-6666-4666-8666-666666666666',
      sourceKind: 'docx',
      pdfSha256: pdfSha,
      pdfStorageKey: signDriveImportBlobKey(ORG_ID, pdfSha),
      pdfSizeBytes: PDF_BYTES.byteLength,
      pageCount: 2,
      metaSha256: metaSha,
      metaStorageKey: signDriveImportBlobKey(ORG_ID, metaSha),
      inputDocxSha256: docxSha,
      inputDocxStorageKey: signDriveImportBlobKey(ORG_ID, docxSha),
      warnings: [],
      detectedVariables: ['ten_cong_ty'],
      errorCode: null,
    };

    const result = await handleSignDriveImportStatus({
      runtime: {
        query: async <O = unknown>() => statusPayload as O,
        execute: async <O = unknown>(command: string, input: unknown) => {
          executed.push({ command, input: input as Record<string, unknown> });
          if (command === 'kernel.file.ingest') {
            const inp = input as Record<string, unknown>;
            return {
              fileId:
                inp.source === 'sign_template_docx'
                  ? '77777777-7777-4777-8777-777777777777'
                  : '55555555-5555-4555-8555-555555555555',
              duplicate: false,
            } as O;
          }
          return { ok: true } as O;
        },
      },
      store,
      orgId: ORG_ID,
      actor: ACTOR,
      jobId: '66666666-6666-4666-8666-666666666666',
    });

    expect(result.status).toBe('completed');
    expect(executed.map((e) => e.command)).toEqual([
      'kernel.file.upload.admit',
      'kernel.file.ingest',
      'kernel.file.upload.admit',
      'kernel.file.ingest',
    ]);
    expect(executed[2]?.input).toEqual({
      sizeBytes: DOCX_BYTES.byteLength,
      sha256: docxSha,
    });
  });

  it('aborts openStream immediately when jobSignal is already aborted (#10561)', async () => {
    const store = makeStore();
    const controller = new AbortController();
    controller.abort(new DOMException('Job cancelled', 'AbortError'));
    let openStreamError: unknown = null;

    const res = await runSignDriveImportJob(
      {
        runtime: {
          appOn: async () => true,
          query: async <O = unknown>() =>
            ({
              keyId: 'k1',
              envelope: Buffer.from('sealed').toString('base64'),
              provider: 'google_meet',
              externalAccount: 'user@example.test',
            }) as O,
          execute: async <O = unknown>() => ({ ok: true }) as O,
        },
        broker: FAKE_BROKER,
        store,
        extract: { extract: vi.fn() } as unknown as ExtractClient,
        adapters: { google_meet: FAKE_ADAPTER },
        download: async (opts) => {
          try {
            await opts.openStream?.('https://www.googleapis.com/drive/v3/files/x', {}, 1024, opts.signal);
          } catch (err) {
            openStreamError = err;
            throw err;
          }
          throw new Error('should have aborted');
        },
      },
      { orgId: ORG_ID, targetKind: 'sign_drive_import', jobId: JOB_ID, connectionId: CONN_ID, fileId: FILE_ID },
      0,
      controller.signal,
    );

    expect(res.status).toBe('failed');
    expect(openStreamError).toBeInstanceOf(Error);
  });
});
