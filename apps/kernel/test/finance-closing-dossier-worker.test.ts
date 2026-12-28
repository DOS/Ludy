// SPDX-License-Identifier: AGPL-3.0-only
// Real unit tests for runClosingDossierPdfJob (worker-side Closing Dossier PDF rendering, #13539).
// Exercises success, busy retry vs final attempt, too_large, invalid PDF magic, SHA-256 mismatch,
// ExtractServiceError, transient failure rethrow vs permanent swallow, and source DomainError.
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ExtractServiceError, type ClosingDossierPdfInput, type ExtractClient } from '@ludy/extract-contract';
import { DomainError, contentGeneration, sha256Hex, tmpKey, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import {
  CLOSING_DOSSIER_RETRY_LIMIT,
  runClosingDossierPdfJob,
  type ClosingDossierPdfJob,
} from '../src/finance-closing-dossier-worker.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ENTITY_ID = '00000000-0000-4000-8000-000000000002';
const SAMPLE_HASH = 'a'.repeat(64);
const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-1.7\nclosing-dossier-worker\n'));
const PDF_SHA = createHash('sha256').update(PDF_BYTES).digest('hex');

function makeSource(): ClosingDossierPdfInput {
  return {
    period: '2026-11',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    lockedThrough: '2026-11-30',
    orgSlug: 'acme-vn',
    legalEntityName: 'Cong ty TNHH ACME',
    legalEntityTaxCode: '0312345678',
    crossAudit: {
      score: 95,
      riskBand: 'low_risk',
      hardBlockers: 0,
      highCount: 0,
      mediumCount: 0,
      lowCount: 1,
    },
    findings: [],
    receipts: [],
    archiveHashes: [],
    payloadSha256: SAMPLE_HASH,
  };
}

function makeJob(): ClosingDossierPdfJob {
  return {
    orgId: ORG_ID,
    targetKind: 'closing_dossier_pdf',
    jobId: randomUUID(),
    period: '2026-11',
    legalEntityId: ENTITY_ID,
  };
}

function memoryStore(): BlobStore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, bytes) {
      blobs.set(key, new Uint8Array(bytes));
      return contentGeneration(sha256Hex(bytes));
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new Error(`missing blob ${key}`);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

function asRuntime(query: ReturnType<typeof vi.fn>, execute: ReturnType<typeof vi.fn>): Pick<Runtime, 'query' | 'execute'> {
  return { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>;
}

function asExtract(extract: ReturnType<typeof vi.fn>): ExtractClient {
  return { extract } as unknown as ExtractClient;
}

describe('runClosingDossierPdfJob (#13539)', () => {
  it('renders PDF via ludy-extract, stores verified bytes in tmp/<orgId>/<sha256>, and completes with system actor', async () => {
    const job = makeJob();
    const store = memoryStore();
    const query = vi.fn(async () => makeSource());
    const execute = vi.fn(async () => ({ ok: true }));
    const extractFn = vi.fn(async () => ({
      ok: true as const,
      kind: 'closing_dossier_pdf' as const,
      pdfBase64: Buffer.from(PDF_BYTES).toString('base64'),
      sha256: PDF_SHA,
      pageCount: 2,
      bytes: PDF_BYTES.byteLength,
    }));

    await runClosingDossierPdfJob({ runtime: asRuntime(query, execute), store, extract: asExtract(extractFn) }, job, 0);

    const expectedKey = tmpKey(ORG_ID, PDF_SHA);
    expect(store.blobs.get(expectedKey)).toEqual(PDF_BYTES);
    expect(query).toHaveBeenCalledWith(
      'finance.closing_dossier.source_system',
      { period: '2026-11', legalEntityId: ENTITY_ID },
      { actor: { type: 'system', component: 'finance.closing_dossier' }, orgId: ORG_ID },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.closing_dossier.complete',
      {
        jobId: job.jobId,
        ok: true,
        storageKey: expectedKey,
        generation: contentGeneration(PDF_SHA),
        sha256: PDF_SHA,
        pageCount: 2,
        bytes: PDF_BYTES.byteLength,
        payloadSha256: SAMPLE_HASH,
        errorCode: null,
      },
      { actor: { type: 'system', component: 'finance.closing_dossier' }, orgId: ORG_ID },
    );
  });

  it('rethrows busy on retryable attempt and records CLOSING_DOSSIER_PDF_BUSY on final attempt', async () => {
    const job = makeJob();
    const store = memoryStore();
    const query = vi.fn(async () => makeSource());
    const execute = vi.fn(async () => ({ ok: true }));
    const busyExtract = asExtract(
      vi.fn(async () => ({ ok: false as const, code: 'busy' as const, message: 'busy' })),
    );

    await expect(
      runClosingDossierPdfJob({ runtime: asRuntime(query, execute), store, extract: busyExtract }, job, 0),
    ).rejects.toThrow(/busy/);
    expect(execute).not.toHaveBeenCalled();

    await runClosingDossierPdfJob(
      { runtime: asRuntime(query, execute), store, extract: busyExtract },
      job,
      CLOSING_DOSSIER_RETRY_LIMIT,
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.closing_dossier.complete',
      expect.objectContaining({ jobId: job.jobId, ok: false, errorCode: 'CLOSING_DOSSIER_PDF_BUSY' }),
      expect.any(Object),
    );
  });

  it('rethrows transient DB errors when recording failure, but swallows MODULE_OFF/FORBIDDEN/404', async () => {
    const job = makeJob();
    const store = memoryStore();
    const query = vi.fn(async () => makeSource());
    const tooLarge = asExtract(
      vi.fn(async () => ({ ok: false as const, code: 'too_large' as const, message: 'too large' })),
    );

    const transientExec = vi.fn(async () => {
      throw new Error('db connection reset');
    });
    await expect(
      runClosingDossierPdfJob(
        { runtime: asRuntime(query, transientExec), store, extract: tooLarge },
        job,
        CLOSING_DOSSIER_RETRY_LIMIT,
      ),
    ).rejects.toThrow('db connection reset');

    for (const err of [
      new DomainError('MODULE_OFF', 404, 'Module off'),
      new DomainError('FORBIDDEN', 403, 'Org closed'),
      new DomainError('CLOSING_DOSSIER_PDF_FAILED', 404, 'Missing request'),
    ]) {
      const swallowExec = vi.fn(async () => {
        throw err;
      });
      await expect(
        runClosingDossierPdfJob(
          { runtime: asRuntime(query, swallowExec), store, extract: tooLarge },
          job,
          CLOSING_DOSSIER_RETRY_LIMIT,
        ),
      ).resolves.toBeUndefined();
    }
  });

  it('records typed failures for ExtractServiceError, too_large, invalid PDF magic, SHA mismatch, and source DomainError', async () => {
    const cases: Array<{
      name: string;
      query?: () => Promise<ClosingDossierPdfInput>;
      extractFn: ReturnType<typeof vi.fn>;
      expectedCode: string;
    }> = [
      {
        name: 'ExtractServiceError on final attempt',
        extractFn: vi.fn(async () => { throw new ExtractServiceError('unreachable', 'down'); }),
        expectedCode: 'CLOSING_DOSSIER_PDF_BUSY',
      },
      {
        name: 'too_large',
        extractFn: vi.fn(async () => ({ ok: false as const, code: 'too_large' as const, message: 'too large' })),
        expectedCode: 'CLOSING_DOSSIER_TOO_LARGE',
      },
      {
        name: 'invalid magic bytes',
        extractFn: vi.fn(async () => ({
          ok: true as const,
          kind: 'closing_dossier_pdf' as const,
          pdfBase64: Buffer.from('not-a-pdf').toString('base64'),
          sha256: sha256Hex('not-a-pdf'),
          pageCount: 1,
          bytes: 9,
        })),
        expectedCode: 'CLOSING_DOSSIER_PDF_INVALID',
      },
      {
        name: 'sha256 mismatch',
        extractFn: vi.fn(async () => ({
          ok: true as const,
          kind: 'closing_dossier_pdf' as const,
          pdfBase64: Buffer.from(PDF_BYTES).toString('base64'),
          sha256: 'b'.repeat(64),
          pageCount: 1,
          bytes: PDF_BYTES.byteLength,
        })),
        expectedCode: 'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH',
      },
      {
        name: 'source DomainError',
        query: async () => { throw new DomainError('ARCHIVE_PERIOD_OPEN', 422, 'open'); },
        extractFn: vi.fn(),
        expectedCode: 'CLOSING_DOSSIER_PDF_FAILED',
      },
    ];

    for (const c of cases) {
      const job = makeJob();
      const store = memoryStore();
      const query = vi.fn(c.query ?? (async () => makeSource()));
      const execute = vi.fn(async () => ({ ok: true }));
      await runClosingDossierPdfJob(
        { runtime: asRuntime(query, execute), store, extract: asExtract(c.extractFn) },
        job,
        CLOSING_DOSSIER_RETRY_LIMIT,
      );
      expect(execute, c.name).toHaveBeenCalledWith(
        'finance.closing_dossier.complete',
        expect.objectContaining({ jobId: job.jobId, ok: false, errorCode: c.expectedCode }),
        expect.any(Object),
      );
      expect(store.blobs.size, c.name).toBe(0);
    }
  });

  it('rethrows transient DomainError codes on retryable attempt and records failure on final attempt', async () => {
    const transientErrors = [
      new DomainError('OVERLOADED', 503, 'overloaded'),
      new DomainError('RETRY', 409, 'serialization failure'),
      new DomainError('INTERNAL', 500, 'internal db error'),
      new DomainError('AUTH_NOT_READY', 503, 'auth grants missing'),
      new DomainError('RATE_LIMITED', 429, 'rate limited'),
    ];

    for (const transientErr of transientErrors) {
      const job = makeJob();
      const store = memoryStore();
      const query = vi.fn(async () => { throw transientErr; });
      const execute = vi.fn(async () => ({ ok: true }));
      const extractFn = vi.fn();

      await expect(
        runClosingDossierPdfJob({ runtime: asRuntime(query, execute), store, extract: asExtract(extractFn) }, job, 0),
        transientErr.code,
      ).rejects.toBe(transientErr);
      expect(execute, transientErr.code).not.toHaveBeenCalled();

      await runClosingDossierPdfJob(
        { runtime: asRuntime(query, execute), store, extract: asExtract(extractFn) },
        job,
        CLOSING_DOSSIER_RETRY_LIMIT,
      );
      expect(execute, transientErr.code).toHaveBeenCalledWith(
        'finance.closing_dossier.complete',
        expect.objectContaining({ jobId: job.jobId, ok: false, errorCode: 'CLOSING_DOSSIER_PDF_FAILED' }),
        expect.any(Object),
      );
      expect(store.blobs.size, transientErr.code).toBe(0);
    }
  });

  it('keeps deterministic 4xx DomainError codes terminal without retrying on first attempt', async () => {
    const terminalErrors = [
      new DomainError('FORBIDDEN', 403, 'forbidden'),
      new DomainError('NOT_FOUND', 404, 'missing'),
      new DomainError('INVALID', 422, 'invalid input'),
      new DomainError('MODULE_OFF', 404, 'module off'),
      new DomainError('ARCHIVE_PERIOD_OPEN', 422, 'period open'),
    ];

    for (const terminalErr of terminalErrors) {
      const job = makeJob();
      const store = memoryStore();
      const query = vi.fn(async () => { throw terminalErr; });
      const execute = vi.fn(async () => ({ ok: true }));
      const extractFn = vi.fn();

      await expect(
        runClosingDossierPdfJob({ runtime: asRuntime(query, execute), store, extract: asExtract(extractFn) }, job, 0),
        terminalErr.code,
      ).resolves.toBeUndefined();
      expect(execute, terminalErr.code).toHaveBeenCalledWith(
        'finance.closing_dossier.complete',
        expect.objectContaining({ jobId: job.jobId, ok: false, errorCode: 'CLOSING_DOSSIER_PDF_FAILED' }),
        expect.any(Object),
      );
      expect(store.blobs.size, terminalErr.code).toBe(0);
    }
  });
});
