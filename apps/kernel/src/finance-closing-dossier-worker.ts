// SPDX-License-Identifier: AGPL-3.0-only
// Worker handler for Wave 33-2 Closing Dossier PDF rendering in split API/worker topologies (#13539).
// Runs strictly in the worker process (which holds EXTRACT_URL and BlobStore): queries the locked-month
// dossier source as system, renders deterministic PDF bytes via ludy-extract('closing_dossier_pdf'),
// verifies SHA-256 + byte length integrity, stages bytes at tmp/<orgId>/<sha256>, and records the
// write-once completion status in ludy_kernel.audit_event via finance.closing_dossier.complete.
import { EXTRACT_LIMITS, ExtractServiceError, type ClosingDossierPdfInput, type ExtractClient } from '@ludy/extract-contract';
import {
  DomainError,
  putFile,
  sha256Hex,
  tmpKey,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';

const SYSTEM = { type: 'system' as const, component: 'finance.closing_dossier' };
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

export const CLOSING_DOSSIER_RETRY_LIMIT = 1;

// Transient DomainError codes produced by toDomainError (packages/kernel-runtime/src/errors.ts)
// that warrant a pg-boss retry when !isFinal. Deterministic 4xx codes (403/404/422/MODULE_OFF/
// ARCHIVE_PERIOD_OPEN/CONFLICT/etc.) stay terminal to avoid wasted retries.
const TRANSIENT_DOMAIN_ERROR_CODES = new Set([
  'OVERLOADED', // 503 (53400)
  'RETRY', // 409 (40001 / 40P01)
  'INTERNAL', // 500 (default / 55000 / 25006 / etc.)
  'AUTH_NOT_READY', // 503 (55000 AUTH_GRANTS_MISSING)
  'RATE_LIMITED', // 429 (P0001 rate limits)
]);

function isTransientDomainError(error: unknown): boolean {
  return error instanceof DomainError && TRANSIENT_DOMAIN_ERROR_CODES.has(error.code);
}

export interface ClosingDossierPdfJob {
  orgId: string;
  targetKind: 'closing_dossier_pdf';
  jobId: string;
  period: string;
  legalEntityId: string;
}

export function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= PDF_MAGIC.length && PDF_MAGIC.every((b, idx) => bytes[idx] === b);
}

async function recordFailureBestEffort(
  runtime: Pick<Runtime, 'execute'>,
  orgId: string,
  jobId: string,
  errorCode: string,
): Promise<void> {
  try {
    await runtime.execute(
      'finance.closing_dossier.complete',
      {
        jobId,
        ok: false,
        storageKey: null,
        generation: null,
        sha256: null,
        pageCount: null,
        bytes: null,
        payloadSha256: null,
        errorCode,
      },
      { actor: SYSTEM, orgId },
    );
  } catch (err) {
    // Only swallow permanent terminal errors when the org/module/request is gone; rethrow transient failures so pg-boss retries and dead-letters.
    if (
      err instanceof DomainError &&
      (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN' || err.status === 404)
    ) {
      return;
    }
    throw err;
  }
}

export async function runClosingDossierPdfJob(
  deps: {
    runtime: Pick<Runtime, 'query' | 'execute'>;
    store: BlobStore;
    extract: ExtractClient;
  },
  job: ClosingDossierPdfJob,
  retryCount = 0,
): Promise<void> {
  const { runtime, store, extract } = deps;
  const isFinal = retryCount >= CLOSING_DOSSIER_RETRY_LIMIT;

  let source: ClosingDossierPdfInput;
  try {
    source = await runtime.query<ClosingDossierPdfInput>(
      'finance.closing_dossier.source_system',
      { period: job.period, legalEntityId: job.legalEntityId },
      { actor: SYSTEM, orgId: job.orgId },
    );
  } catch (error) {
    if ((error instanceof DomainError && !isTransientDomainError(error)) || isFinal) {
      await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_PDF_FAILED');
      return;
    }
    throw error;
  }

  const requestBytes = new TextEncoder().encode(JSON.stringify(source));
  if (requestBytes.byteLength > EXTRACT_LIMITS.maxClosingDossierRequestBytes) {
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_TOO_LARGE');
    return;
  }

  let result: Awaited<ReturnType<ExtractClient['extract']>>;
  try {
    result = await extract.extract('closing_dossier_pdf', requestBytes);
  } catch (error) {
    if (isFinal) {
      const code = error instanceof ExtractServiceError ? 'CLOSING_DOSSIER_PDF_BUSY' : 'CLOSING_DOSSIER_PDF_FAILED';
      await recordFailureBestEffort(runtime, job.orgId, job.jobId, code);
      return;
    }
    throw error;
  }

  if (!result.ok) {
    if (result.code === 'too_large') {
      await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_TOO_LARGE');
      return;
    }
    if ((result.code === 'busy' || result.code === 'timeout') && !isFinal) {
      throw new Error(`closing_dossier_pdf extract ${result.code}`);
    }
    const code =
      result.code === 'busy' || result.code === 'timeout'
        ? 'CLOSING_DOSSIER_PDF_BUSY'
        : 'CLOSING_DOSSIER_PDF_FAILED';
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, code);
    return;
  }

  if (result.kind !== 'closing_dossier_pdf') {
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_PDF_INVALID');
    return;
  }

  const pdfBytes = new Uint8Array(Buffer.from(result.pdfBase64, 'base64'));
  if (pdfBytes.byteLength > EXTRACT_LIMITS.maxClosingDossierPdfBytes) {
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_TOO_LARGE');
    return;
  }
  if (!hasPdfMagic(pdfBytes)) {
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_PDF_INVALID');
    return;
  }
  const computedSha256 = sha256Hex(pdfBytes);
  if (computedSha256 !== result.sha256 || pdfBytes.byteLength !== result.bytes) {
    await recordFailureBestEffort(runtime, job.orgId, job.jobId, 'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH');
    return;
  }

  const storageKey = tmpKey(job.orgId, computedSha256);
  const generation = await putFile(store, storageKey, pdfBytes, 'application/pdf', computedSha256);

  await runtime.execute(
    'finance.closing_dossier.complete',
    {
      jobId: job.jobId,
      ok: true,
      storageKey,
      generation,
      sha256: computedSha256,
      pageCount: result.pageCount,
      bytes: result.bytes,
      payloadSha256: source.payloadSha256,
      errorCode: null,
    },
    { actor: SYSTEM, orgId: job.orgId },
  );
}
