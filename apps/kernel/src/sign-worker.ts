// SPDX-License-Identifier: AGPL-3.0-only
// Worker handlers and scheduled sweeps for @ludy/mod-sign (#3323, ADR-0053).
// Inspect and seal jobs check runtime.appOn(orgId, 'sign', { fresh: true }) (ADR-0053 'work'); expiry and
// cleanup sweeps run across all active orgs (ADR-0053 'keeping') so sent envelopes expire and stale secrets prune when disabled.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  EXTRACT_LIMITS,
  INPUT_ERROR_CODES,
  encodePdfEmbedCmsInput,
  type ExtractClient,
  type PdfSealCertificateDocument,
} from '@ludy/extract-contract';
import {
  BlobIntegrityError,
  BlobTooLargeError,
  CredentialError,
  DomainError,
  EgressError,
  fileKey,
  putFile,
  readVerified,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  SIGN_ATTACHMENT_MAX_BYTES,
  SIGN_SCHEDULE_GRACE_HOURS,
  SIGN_SCHEDULED_SEND_FAILURE_CODES,
  type SignEnvelopeScheduledSendFailResult,
  type SignEnvelopeScheduledSendRunResult,
  type SignInstallmentRemindSweepResult,
  type SignScheduledSendFailureCode,
} from '@ludy/kernel-contract';
import {
  DEFAULT_OTP_RETENTION_HOURS,
  DEFAULT_RETENTION_DAYS,
  buildCanonicalCertificateArtifact,
  buildPdfSealCertificate,
  buildPdfSealInputBytes,
  generateCertificateCode,
  isScheduleMissed,
  verifyEventChain,
  withScheduledSendClock,
  type SealedCaConnectionSecret,
  type SignCaJobBeginResult,
  type SignCaJobRecordResult,
  type SignCadenceSweepResult,
  type SignFieldForSeal,
  type SignInspectJobData,
  type SignKycInspectJobData,
  type SignPreExpirySweepResult,
  type SignSealConfigSystemRecord,
  type SignSealJobData,
} from '@ludy/mod-sign';
import {
  CaProviderError,
  SANDBOX_CA_SECRET,
  createSandboxCaAdapter,
  type CaProviderId,
  type CaSignSession,
  type CaSigningAdapter,
} from '@ludy/sign';
import { sweepSignPendingBulkWork } from './sign-bulk-worker.ts';
import {
  openOrgSealCredential,
  signDigestWithCscCloudHsm,
  signDigestWithLocalSealKey,
} from './sign-seal-config.ts';

export const SIGN_ACTOR = { type: 'system' as const, component: 'sign.worker' };
export const SIGN_EXPIRE_SWEEP_CRON = '*/5 * * * *';
export const SIGN_CLEANUP_CRON = '20 3 * * *';
export const SIGN_JOB_RETRY_LIMIT = 3;
const SWEEP_ORG_BATCH = 100;

export interface SignEnvelopeJob {
  orgId: string;
  envelopeId: string;
}

export interface SignCaReconcileJob {
  orgId: string;
  requestId: string;
}

export interface SignTemplateInspectJob {
  orgId: string;
  targetKind: 'template';
  templateId: string;
}

export interface SignTemplateDocumentInspectJob {
  orgId: string;
  targetKind: 'template_document';
  templateId: string;
  documentId: string;
}

export interface SignKycAttachmentInspectJob {
  orgId: string;
  targetKind: 'kyc_attachment';
  envelopeId: string;
  fieldId: string;
}

export interface SignEnvelopeDocumentInspectJob {
  orgId: string;
  targetKind: 'envelope_document';
  envelopeId: string;
  documentId: string;
}

export type SignPdfInspectJob =
  | SignEnvelopeJob
  | SignTemplateInspectJob
  | SignTemplateDocumentInspectJob
  | SignKycAttachmentInspectJob
  | SignEnvelopeDocumentInspectJob;

export function isSignTemplateInspectJob(job: SignPdfInspectJob): job is SignTemplateInspectJob {
  return 'targetKind' in job && job.targetKind === 'template';
}

export function isSignTemplateDocumentInspectJob(job: SignPdfInspectJob): job is SignTemplateDocumentInspectJob {
  return 'targetKind' in job && job.targetKind === 'template_document';
}

export function isSignKycAttachmentInspectJob(job: SignPdfInspectJob): job is SignKycAttachmentInspectJob {
  return 'targetKind' in job && job.targetKind === 'kyc_attachment';
}

export function isSignEnvelopeDocumentInspectJob(job: SignPdfInspectJob): job is SignEnvelopeDocumentInspectJob {
  return 'targetKind' in job && job.targetKind === 'envelope_document';
}

export interface SignWorkerDeps {
  workerDb: Db;
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
  broker?: CredentialBroker | undefined;
  publicUrl?: string | undefined;
  finalAttempt?: boolean | undefined;
  enqueueCscSeal?: ((orgId: string, envelopeId: string) => Promise<void>) | undefined;
  cscFetchImpl?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined;
}

export interface SignCaWorkerDeps extends SignWorkerDeps {
  broker?: CredentialBroker | undefined;
  caAdapters?: Partial<Record<CaProviderId, CaSigningAdapter>> | undefined;
}

const defaultSandboxCaAdapter = createSandboxCaAdapter().adapter;

export type SignSweepDeps = Pick<SignWorkerDeps, 'workerDb' | 'runtime'> & {
  log?: Pick<Console, 'error'>;
  now?: Date;
};

function safeArtifactBase(title: string): string {
  const cleaned = title
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned || 'document';
}

async function inspectPdfTarget(
  deps: Pick<SignWorkerDeps, 'runtime' | 'store' | 'extract'>,
  options: { actor: typeof SIGN_ACTOR; orgId: string },
  completeCommand: 'sign.template.inspect_complete' | 'sign.envelope.inspect_complete',
  targetField: { templateId: string; documentId?: string } | { envelopeId: string; documentId?: string },
  source: { key: string; generation: string; sha256: string },
): Promise<{ status: 'passed' | 'failed'; pageCount?: number }> {
  let pdfBytes: Uint8Array;
  try {
    pdfBytes = await readVerified(deps.store, source, EXTRACT_LIMITS.maxFileBytes);
  } catch (error) {
    if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
      await deps.runtime.execute(
        completeCommand,
        { ...targetField, outcome: 'failed', error: error.message.slice(0, 500) },
        options,
      );
      return { status: 'failed' };
    }
    throw error;
  }

  const res = await deps.extract.extract('pdf_inspect', pdfBytes);
  if (!res.ok) {
    if (INPUT_ERROR_CODES.includes(res.code)) {
      await deps.runtime.execute(
        completeCommand,
        { ...targetField, outcome: 'failed', error: res.message.slice(0, 500) },
        options,
      );
      return { status: 'failed' };
    }
    throw new Error(`crove-extract pdf_inspect ${res.code}: ${res.message}`);
  }

  const rawPages = Array.isArray(res.pages) ? res.pages : [];
  let inspectPages: Array<{ page: number; text: string }> | undefined =
    rawPages.length > 0 && rawPages.every((p) => typeof p.text === 'string')
      ? rawPages.map((p) => ({
          page: p.page,
          text: p.text,
        }))
      : undefined;
  if (completeCommand === 'sign.envelope.inspect_complete' && inspectPages) {
    const inspectTextBytes = inspectPages.reduce(
      (sum, entry) => sum + Buffer.byteLength(entry.text, 'utf8'),
      0,
    );
    if (inspectTextBytes >= EXTRACT_LIMITS.maxPdfInspectTextBytes - 256) {
      const fullTextRes = await deps.extract.extract('pdf_pages_text', pdfBytes).catch(() => null);
      if (
        fullTextRes &&
        fullTextRes.ok &&
        fullTextRes.kind === 'pdf_pages_text' &&
        fullTextRes.pages.length > 0 &&
        fullTextRes.pages.every((p) => typeof p.text === 'string')
      ) {
        inspectPages = fullTextRes.pages;
      } else {
        // Leave vault indexing unset so background backfill retries full-text extraction instead of storing a truncated preview.
        inspectPages = undefined;
      }
    }
  }

  await deps.runtime.execute(
    completeCommand,
    {
      ...targetField,
      outcome: 'passed',
      pageCount: res.pageCount,
      pageDimensions: res.pages.map((p) => ({
        page: p.page,
        widthPt: p.widthPt,
        heightPt: p.heightPt,
        rotation: p.rotation,
      })),
      detectedTags: res.detectedTags ?? [],
      ...(completeCommand === 'sign.envelope.inspect_complete' && inspectPages
        ? { pages: inspectPages }
        : {}),
    },
    options,
  );
  return { status: 'passed', pageCount: res.pageCount };
}

export async function runSignPdfInspectJob(
  deps: SignWorkerDeps,
  job: SignPdfInspectJob,
): Promise<{ status: 'skipped_app_off' | 'skipped_not_pending' | 'passed' | 'failed'; pageCount?: number }> {
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return { status: 'skipped_app_off' };
  }

  const options = { actor: SIGN_ACTOR, orgId: job.orgId };

  if (isSignKycAttachmentInspectJob(job)) {
    const kycData = await deps.runtime.query<SignKycInspectJobData | null>(
      'sign.kyc.inspect_job_data',
      { envelopeId: job.envelopeId, fieldId: job.fieldId },
      options,
    );
    if (!kycData) {
      return { status: 'skipped_not_pending' };
    }

    let pdfBytes: Uint8Array;
    try {
      pdfBytes = await readVerified(
        deps.store,
        { key: kycData.storageKey, generation: kycData.generation, sha256: kycData.fileSha256 },
        Math.min(SIGN_ATTACHMENT_MAX_BYTES, EXTRACT_LIMITS.maxFileBytes),
      );
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
        await deps.runtime.execute(
          'sign.kyc.inspect_complete',
          {
            envelopeId: job.envelopeId,
            fieldId: job.fieldId,
            fileId: kycData.fileId,
            fileSha256: kycData.fileSha256,
            outcome: 'failed',
            error: error.message.slice(0, 500),
          },
          options,
        );
        return { status: 'failed' };
      }
      throw error;
    }

    const res = await deps.extract.extract('pdf_inspect', pdfBytes);
    if (!res.ok) {
      if (INPUT_ERROR_CODES.includes(res.code)) {
        await deps.runtime.execute(
          'sign.kyc.inspect_complete',
          {
            envelopeId: job.envelopeId,
            fieldId: job.fieldId,
            fileId: kycData.fileId,
            fileSha256: kycData.fileSha256,
            outcome: 'failed',
            error: res.message.slice(0, 500),
          },
          options,
        );
        return { status: 'failed' };
      }
      throw new Error(`crove-extract pdf_inspect ${res.code}: ${res.message}`);
    }

    await deps.runtime.execute(
      'sign.kyc.inspect_complete',
      {
        envelopeId: job.envelopeId,
        fieldId: job.fieldId,
        fileId: kycData.fileId,
        fileSha256: kycData.fileSha256,
        outcome: 'passed',
        pages: res.pages.map((p) => ({ page: p.page, text: p.text })),
      },
      options,
    );
    return { status: 'passed', pageCount: res.pageCount };
  }

  if (isSignTemplateDocumentInspectJob(job)) {
    const docData = await deps.runtime.query<SignInspectJobData | null>(
      'sign.template.inspect_job_data',
      { templateId: job.templateId, documentId: job.documentId },
      options,
    );
    const validStatus = docData?.status === 'draft' || docData?.status === 'active';
    if (!docData || !validStatus || docData.inspectStatus !== 'pending') {
      return { status: 'skipped_not_pending' };
    }
    return inspectPdfTarget(
      deps,
      options,
      'sign.template.inspect_complete',
      { templateId: job.templateId, documentId: job.documentId },
      { key: docData.sourceStorageKey, generation: docData.sourceGeneration, sha256: docData.sourceSha256 },
    );
  }

  if (isSignEnvelopeDocumentInspectJob(job)) {
    const docData = await deps.runtime.query<SignInspectJobData | null>(
      'sign.envelope.inspect_job_data',
      { envelopeId: job.envelopeId, documentId: job.documentId },
      options,
    );
    const validDocStatus =
      docData?.status === 'draft' ||
      (docData?.status === 'completed' && docData?.sourceKind === 'external_archived');
    if (!docData || !validDocStatus || docData.inspectStatus !== 'pending') {
      return { status: 'skipped_not_pending' };
    }
    return inspectPdfTarget(
      deps,
      options,
      'sign.envelope.inspect_complete',
      { envelopeId: job.envelopeId, documentId: job.documentId },
      { key: docData.sourceStorageKey, generation: docData.sourceGeneration, sha256: docData.sourceSha256 },
    );
  }

  const isTemplate = isSignTemplateInspectJob(job);
  const targetField = isSignTemplateInspectJob(job) ? { templateId: job.templateId } : { envelopeId: job.envelopeId };
  const queryName = isTemplate ? 'sign.template.inspect_job_data' : 'sign.envelope.inspect_job_data';
  const completeCommand = isTemplate ? 'sign.template.inspect_complete' : 'sign.envelope.inspect_complete';
  const data = await deps.runtime.query<SignInspectJobData | null>(queryName, targetField, options);
  const validStatus = isTemplate
    ? data?.status === 'draft' || data?.status === 'active'
    : data?.status === 'draft' ||
      (data?.status === 'completed' && data?.sourceKind === 'external_archived');
  if (!data || !validStatus) {
    return { status: 'skipped_not_pending' };
  }

  if (data.pendingDocuments && data.pendingDocuments.length > 0) {
    let totalPageCount = 0;
    let anyFailed = false;
    for (const doc of data.pendingDocuments) {
      if (doc.inspectStatus !== 'pending') continue;
      const docTarget = isSignTemplateInspectJob(job)
        ? { templateId: job.templateId, documentId: doc.id }
        : { envelopeId: job.envelopeId, documentId: doc.id };
      const docRes = await inspectPdfTarget(
        deps,
        options,
        completeCommand,
        docTarget,
        { key: doc.sourceStorageKey, generation: doc.sourceGeneration, sha256: doc.sourceSha256 },
      );
      if (docRes.status === 'failed') {
        anyFailed = true;
      } else if (docRes.pageCount !== undefined) {
        totalPageCount += docRes.pageCount;
      }
    }
    return anyFailed ? { status: 'failed' } : { status: 'passed', pageCount: totalPageCount };
  }

  if (data.inspectStatus !== 'pending') {
    return { status: 'skipped_not_pending' };
  }

  return inspectPdfTarget(
    deps,
    options,
    completeCommand,
    targetField,
    { key: data.sourceStorageKey, generation: data.sourceGeneration, sha256: data.sourceSha256 },
  );
}

type CscDigestSigner = (input: {
  cscBaseUrl: string;
  cscCredentialId: string;
  cscApiSecret: string;
  digestSha256: string;
  certPem: string;
}) => Promise<{
  cmsDer: Uint8Array;
  subFilter: 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached';
}>;

async function executeSignPdfSealJob(
  deps: SignWorkerDeps,
  job: SignEnvelopeJob,
  cscSigner?: CscDigestSigner,
): Promise<{ status: 'skipped_app_off' | 'skipped' | 'delegated_csc' | 'sealed' | 'failed'; certificateCode?: string }> {
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return { status: 'skipped_app_off' };
  }

  const options = { actor: SIGN_ACTOR, orgId: job.orgId };
  const data = await deps.runtime.query<SignSealJobData | null>(
    'sign.envelope.seal_job_data',
    { envelopeId: job.envelopeId },
    options,
  );
  if (!data) return { status: 'skipped' };

  const { envelope, signers, fields, events } = data;
  const documents = data.documents ?? [];
  if (envelope.status !== 'completed' || envelope.sealStatus === 'sealed' || envelope.pageCount === null) {
    return { status: 'skipped' };
  }

  // Wave 37D (#11286, #11801): sign-pdf-seal (egress: 'none') delegates CSC-mode envelopes to
  // sign-pdf-seal-csc (egress: ['tenant_url']) before doing any PDF work, making zero HTTP calls.
  const initialSealConfig = await deps.runtime.query<SignSealConfigSystemRecord | null>(
    'sign.seal_config.system_get',
    {},
    options,
  );
  if (!cscSigner && initialSealConfig?.enabled && initialSealConfig.mode === 'csc') {
    if (!deps.enqueueCscSeal) {
      throw new Error('CSC PDF sealing requires enqueueCscSeal delegation from sign-pdf-seal');
    }
    await deps.enqueueCscSeal(job.orgId, job.envelopeId);
    return { status: 'delegated_csc' };
  }

  const chain = verifyEventChain(events);
  if (!chain.valid || !chain.tipHash) {
    await deps.runtime.execute(
      'sign.envelope.seal_complete',
      {
        envelopeId: job.envelopeId,
        outcome: 'failed',
        error: (chain.reason ?? 'Event hash chain verification failed before sealing').slice(0, 500),
      },
      options,
    );
    return { status: 'failed' };
  }

  if (!envelope.completedAtIso) {
    throw new Error(`Completed envelope ${envelope.id} is missing completed_at timestamp`);
  }
  const completedAtIso = envelope.completedAtIso;
  const certificateCode = generateCertificateCode(envelope.id, completedAtIso, chain.tipHash);

  let certDocuments: PdfSealCertificateDocument[] | undefined;
  let sealDocumentsInput: Array<{ title: string; pdfBytes: Uint8Array; sourceSha256: string }> | undefined;
  let singleSourcePdfBytes: Uint8Array | undefined;
  let fieldsForSeal: readonly SignFieldForSeal[] = fields;

  if (documents.length > 0) {
    let cursor = 1;
    const docMap = new Map<string, { startPage: number; pageCount: number }>();
    const certDocs: PdfSealCertificateDocument[] = [];
    for (const doc of documents) {
      if (doc.pageCount === null || doc.pageCount < 1) {
        await deps.runtime.execute(
          'sign.envelope.seal_complete',
          {
            envelopeId: job.envelopeId,
            outcome: 'failed',
            error: `Packet document ${doc.docIndex} is missing inspected page count`,
          },
          options,
        );
        return { status: 'failed' };
      }
      const startPage = cursor;
      const endPage = cursor + doc.pageCount - 1;
      docMap.set(doc.id, { startPage, pageCount: doc.pageCount });
      certDocs.push({
        index: doc.docIndex,
        title: doc.title.trim().slice(0, 300) || `Document ${doc.docIndex}`,
        startPage,
        endPage,
        pageCount: doc.pageCount,
        sourceSha256: doc.sourceSha256,
      });
      cursor = endPage + 1;
    }
    if (cursor - 1 !== envelope.pageCount) {
      await deps.runtime.execute(
        'sign.envelope.seal_complete',
        {
          envelopeId: job.envelopeId,
          outcome: 'failed',
          error: `Packet page count ${cursor - 1} does not match envelope page count ${envelope.pageCount}`,
        },
        options,
      );
      return { status: 'failed' };
    }

    const loadedDocs: Array<{ title: string; pdfBytes: Uint8Array; sourceSha256: string }> = [];
    let totalByteLength = 0;
    try {
      for (const doc of documents) {
        const docBytes = await readVerified(
          deps.store,
          { key: doc.storageKey, generation: doc.generation, sha256: doc.sourceSha256 },
          EXTRACT_LIMITS.maxFileBytes,
        );
        totalByteLength += docBytes.byteLength;
        if (totalByteLength > EXTRACT_LIMITS.maxFileBytes) {
          await deps.runtime.execute(
            'sign.envelope.seal_complete',
            {
              envelopeId: job.envelopeId,
              outcome: 'failed',
              error: `Combined packet PDF bytes exceed limit (${EXTRACT_LIMITS.maxFileBytes})`,
            },
            options,
          );
          return { status: 'failed' };
        }
        loadedDocs.push({ title: doc.title, pdfBytes: docBytes, sourceSha256: doc.sourceSha256 });
      }
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
        await deps.runtime.execute(
          'sign.envelope.seal_complete',
          { envelopeId: job.envelopeId, outcome: 'failed', error: error.message.slice(0, 500) },
          options,
        );
        return { status: 'failed' };
      }
      throw error;
    }

    const doc1 = documents[0]!;
    try {
      fieldsForSeal = fields.map((f) => {
        const docId = f.document_id ?? doc1.id;
        const layout = docMap.get(docId);
        if (!layout) {
          throw new Error(`Field ${f.id} references unknown packet document ${docId}`);
        }
        if (f.page_number < 1 || f.page_number > layout.pageCount) {
          throw new Error(
            `Field ${f.id} references page ${f.page_number}, outside document page count ${layout.pageCount}`,
          );
        }
        return {
          ...f,
          page_number: layout.startPage + f.page_number - 1,
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid packet field layout';
      await deps.runtime.execute(
        'sign.envelope.seal_complete',
        { envelopeId: job.envelopeId, outcome: 'failed', error: message.slice(0, 500) },
        options,
      );
      return { status: 'failed' };
    }
    certDocuments = certDocs;
    sealDocumentsInput = loadedDocs;
  } else {
    try {
      singleSourcePdfBytes = await readVerified(
        deps.store,
        {
          key: envelope.sourceStorageKey,
          generation: envelope.sourceGeneration,
          sha256: envelope.sourceSha256,
        },
        EXTRACT_LIMITS.maxFileBytes,
      );
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
        await deps.runtime.execute(
          'sign.envelope.seal_complete',
          { envelopeId: job.envelopeId, outcome: 'failed', error: error.message.slice(0, 500) },
          options,
        );
        return { status: 'failed' };
      }
      throw error;
    }
  }

  const effectiveSourceSha256 = certDocuments?.[0]?.sourceSha256 ?? envelope.sourceSha256;

  let certificate;
  let sealInputBytes: Uint8Array;
  try {
    certificate = buildPdfSealCertificate({
      certificateCode,
      envelopeTitle: envelope.title,
      sourceSha256: effectiveSourceSha256,
      completedAtIso,
      eventChainTipHash: chain.tipHash,
      ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}),
      ...(certDocuments ? { documents: certDocuments } : {}),
      signers,
      events,
      fields: fieldsForSeal,
    });
    sealInputBytes = sealDocumentsInput
      ? buildPdfSealInputBytes({
          documents: sealDocumentsInput,
          pageCount: envelope.pageCount,
          fields: fieldsForSeal,
          certificate,
        })
      : buildPdfSealInputBytes({
          sourcePdfBytes: singleSourcePdfBytes!,
          pageCount: envelope.pageCount,
          fields: fieldsForSeal,
          certificate,
        });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid seal payload';
    await deps.runtime.execute(
      'sign.envelope.seal_complete',
      { envelopeId: job.envelopeId, outcome: 'failed', error: message.slice(0, 500) },
      options,
    );
    return { status: 'failed' };
  }

  const res = await deps.extract.extract('pdf_seal', sealInputBytes);
  if (!res.ok) {
    if (INPUT_ERROR_CODES.includes(res.code)) {
      await deps.runtime.execute(
        'sign.envelope.seal_complete',
        { envelopeId: job.envelopeId, outcome: 'failed', error: res.message.slice(0, 500) },
        options,
      );
      return { status: 'failed' };
    }
    throw new Error(`crove-extract pdf_seal ${res.code}: ${res.message}`);
  }

  let sealedBytes: Uint8Array = Buffer.from(res.sealedPdfBase64, 'base64');
  if (sealedBytes.byteLength === 0) {
    await deps.runtime.execute(
      'sign.envelope.seal_complete',
      { envelopeId: job.envelopeId, outcome: 'failed', error: 'pdf_seal returned empty PDF bytes' },
      options,
    );
    return { status: 'failed' };
  }

  // Wave 37D (#11286): re-read BYO seal config right before signing so a mid-job disable, credential
  // revocation, or mode switch is respected before touching credentials or external CSC endpoints.
  const sealConfig = await deps.runtime.query<SignSealConfigSystemRecord | null>(
    'sign.seal_config.system_get',
    {},
    options,
  );
  if (!cscSigner && sealConfig?.enabled && sealConfig.mode === 'csc') {
    if (!deps.enqueueCscSeal) {
      throw new Error('CSC PDF sealing requires enqueueCscSeal delegation from sign-pdf-seal');
    }
    await deps.enqueueCscSeal(job.orgId, job.envelopeId);
    return { status: 'delegated_csc' };
  }
  if (
    sealConfig &&
    sealConfig.enabled &&
    sealConfig.mode !== 'self_signed' &&
    sealConfig.credentialKeyId &&
    sealConfig.credentialEnvelopeBase64 &&
    deps.broker &&
    deps.broker.id !== 'none'
  ) {
    try {
      if (sealConfig.certValidUntil && new Date(sealConfig.certValidUntil).getTime() <= Date.now()) {
        throw new DomainError('SIGN_SEAL_CERT_EXPIRED', 422, 'Configured BYO sealing certificate has expired');
      }
      const secretPayload = openOrgSealCredential(
        deps.broker,
        job.orgId,
        sealConfig.credentialKeyId,
        sealConfig.credentialEnvelopeBase64,
      );
      const canSignLocal =
        sealConfig.mode === 'pkcs12' && Boolean(secretPayload.certPem && secretPayload.privateKeyPem);
      const canSignCsc =
        sealConfig.mode === 'csc' &&
        Boolean(
          sealConfig.cscBaseUrl &&
            sealConfig.cscCredentialId &&
            secretPayload.cscApiSecret &&
            secretPayload.certPem,
        );
      if (!canSignLocal && !canSignCsc) {
        throw new DomainError(
          'SIGN_SEAL_CREDENTIAL_INCOMPLETE',
          422,
          'Active BYO PDF seal configuration is missing signing key, X.509 certificate, or CSC Cloud HSM credentials',
        );
      }
      const signerName = sealConfig.label?.trim() || 'Ludy eSign BYO Seal';
      const reason = `Document seal for ${envelope.title.slice(0, 120)}`;
      const fieldName = `LudySeal_${envelope.id.replace(/-/g, '').slice(0, 16)}`;
      const expectedSubFilter = 'ETSI.CAdES.detached' as const;
      const prepPayload = encodePdfEmbedCmsInput({
        pdfBase64: Buffer.from(sealedBytes).toString('base64'),
        cmsDerBase64: PLACEHOLDER_DER_SEQUENCE_BASE64,
        placeholderBytes: PADES_PLACEHOLDER_BYTES,
        signerName,
        reason,
        signedAtIso: completedAtIso,
        fieldName,
        subFilter: expectedSubFilter,
      });
      const prepRes = await deps.extract.extract('pdf_embed_cms', prepPayload);
      if (!prepRes.ok) {
        if (INPUT_ERROR_CODES.includes(prepRes.code)) {
          throw new DomainError(
            `PDF_EMBED_${prepRes.code.toUpperCase()}`,
            422,
            `pdf_embed_cms placeholder rejected PDF (${prepRes.code}): ${prepRes.message}`,
          );
        }
        throw new Error(`pdf_embed_cms placeholder transient failure (${prepRes.code}): ${prepRes.message}`);
      }
      const prepBytes = Uint8Array.from(Buffer.from(prepRes.pdfBase64, 'base64'));
      const digestSha256 = byteRangeSha256Hex(prepBytes, prepRes.byteRange);
      const signed = canSignLocal
        ? signDigestWithLocalSealKey({
            digestSha256,
            certPem: secretPayload.certPem!,
            privateKeyPem: secretPayload.privateKeyPem!,
            ...(secretPayload.pkcs12Passphrase ? { passphrase: secretPayload.pkcs12Passphrase } : {}),
          })
        : await cscSigner!({
            cscBaseUrl: sealConfig.cscBaseUrl!,
            cscCredentialId: sealConfig.cscCredentialId!,
            cscApiSecret: secretPayload.cscApiSecret!,
            digestSha256,
            certPem: secretPayload.certPem!,
          });
      if (signed.subFilter !== expectedSubFilter) {
        throw new DomainError(
          'SIGN_SEAL_SUBFILTER_MISMATCH',
          422,
          `BYO seal subFilter mismatch (expected ${expectedSubFilter}, got ${signed.subFilter})`,
        );
      }
      const finalPayload = encodePdfEmbedCmsInput({
        pdfBase64: Buffer.from(sealedBytes).toString('base64'),
        cmsDerBase64: Buffer.from(signed.cmsDer).toString('base64'),
        placeholderBytes: PADES_PLACEHOLDER_BYTES,
        signerName,
        reason,
        signedAtIso: completedAtIso,
        fieldName,
        subFilter: expectedSubFilter,
      });
      const finalRes = await deps.extract.extract('pdf_embed_cms', finalPayload);
      if (!finalRes.ok) {
        if (INPUT_ERROR_CODES.includes(finalRes.code)) {
          throw new DomainError(
            `PDF_EMBED_${finalRes.code.toUpperCase()}`,
            422,
            `pdf_embed_cms final embed rejected PDF (${finalRes.code}): ${finalRes.message}`,
          );
        }
        throw new Error(`pdf_embed_cms final embed transient failure (${finalRes.code}): ${finalRes.message}`);
      }
      const byoSealedBytes = Uint8Array.from(Buffer.from(finalRes.pdfBase64, 'base64'));
      const verifiedDigest = byteRangeSha256Hex(byoSealedBytes, finalRes.byteRange);
      if (verifiedDigest !== digestSha256) {
        throw new DomainError(
          'SIGN_SEAL_DIGEST_MISMATCH',
          422,
          'BYO seal ByteRange digest mismatch after CMS embedding',
        );
      }
      if (byoSealedBytes.byteLength > EXTRACT_LIMITS.maxFileBytes) {
        throw new DomainError('SIGN_SEAL_PDF_TOO_LARGE', 422, 'BYO sealed PDF exceeds maximum allowed file size');
      }
      sealedBytes = byoSealedBytes;
    } catch (error) {
      // On permanent 4xx BYO configuration/certificate/auth/egress-policy/key errors,
      // preserve the valid $0 self-signed sealedBytes so a lapsed org cert never fails a fully signed contract.
      // Transient 5xx/429/timeout/network errors rethrow so pg-boss retries the job.
      const isPermanentDomain = error instanceof DomainError && error.status >= 400 && error.status < 500;
      const isPermanentCa =
        error instanceof CaProviderError &&
        (error.kind === 'credentials' ||
          error.kind === 'unsafe_url' ||
          error.kind === 'invalid_request');
      const isPermanentEgress =
        error instanceof EgressError &&
        (error.code === 'blocked' ||
          error.code === 'invalid_url' ||
          error.code === 'redirects' ||
          error.code === 'too_large');
      const isPermanentCred = error instanceof CredentialError;
      if (isPermanentDomain || isPermanentCa || isPermanentEgress || isPermanentCred || deps.finalAttempt) {
        const reasonCode =
          error instanceof DomainError
            ? error.code
            : error instanceof CaProviderError
              ? `CSC_${error.kind.toUpperCase()}`
              : error instanceof EgressError
                ? `EGRESS_${error.code.toUpperCase()}`
                : error instanceof CredentialError
                  ? 'CREDENTIAL_OPEN_FAILED'
                  : 'BYO_TRANSIENT_EXHAUSTED';
        console.warn(
          `[sign-seal] BYO seal skipped (${reasonCode}) for org ${job.orgId.slice(0, 8)}; preserving $0 self-signed seal`,
        );
      } else {
        throw error;
      }
    }
  }

  const sealedSha256 = sha256Hex(sealedBytes);
  const sealedStorageKey = fileKey(job.orgId, sealedSha256);
  const sealedGeneration = await putFile(deps.store, sealedStorageKey, sealedBytes, 'application/pdf', sealedSha256);

  const certArtifact = buildCanonicalCertificateArtifact({
    envelopeId: envelope.id,
    orgId: job.orgId,
    certificateCode,
    envelopeTitle: envelope.title,
    sourceSha256: effectiveSourceSha256,
    sealedSha256,
    completedAtIso,
    eventChainTipHash: chain.tipHash,
    ...(certDocuments ? { documents: certDocuments } : {}),
    signers: certificate.signers,
    events: events.map((ev) => ({
      seq: ev.seq,
      eventType: ev.event_type,
      signerId: ev.signer_id,
      ...(ev.host_user_id ? { hostUserId: ev.host_user_id } : {}),
      actorType: ev.actor_type,
      documentSha256: ev.document_sha256,
      prevEventHash: ev.prev_event_hash,
      eventHash: ev.event_hash,
      occurredAtIso: new Date(ev.occurred_at).toISOString(),
    })),
  });

  const certStorageKey = fileKey(job.orgId, certArtifact.sha256);
  const certGeneration = await putFile(
    deps.store,
    certStorageKey,
    certArtifact.bytes,
    'application/json',
    certArtifact.sha256,
  );

  const base = safeArtifactBase(envelope.title);
  const sealedIngest = await deps.runtime.execute<{ fileId: string }>(
    'kernel.file.ingest',
    {
      filename: `${base}-signed.pdf`,
      contentType: 'application/pdf',
      sizeBytes: sealedBytes.byteLength,
      sha256: sealedSha256,
      storageKey: sealedStorageKey,
      generation: sealedGeneration,
      source: 'sign_sealed',
    },
    options,
  );
  const certIngest = await deps.runtime.execute<{ fileId: string }>(
    'kernel.file.ingest',
    {
      filename: `${base}-certificate.json`,
      contentType: 'application/json',
      sizeBytes: certArtifact.bytes.byteLength,
      sha256: certArtifact.sha256,
      storageKey: certStorageKey,
      generation: certGeneration,
      source: 'sign_certificate',
    },
    options,
  );
  await deps.runtime.execute(
    'sign.envelope.seal_complete',
    {
      envelopeId: job.envelopeId,
      outcome: 'sealed',
      certificateCode,
      sealedFileId: sealedIngest.fileId,
      certificateFileId: certIngest.fileId,
    },
    options,
  );

  return { status: 'sealed', certificateCode };
}

export async function runSignPdfSealJob(
  deps: SignWorkerDeps,
  job: SignEnvelopeJob,
): Promise<{ status: 'skipped_app_off' | 'skipped' | 'delegated_csc' | 'sealed' | 'failed'; certificateCode?: string }> {
  return executeSignPdfSealJob(deps, job);
}

export async function runSignPdfSealCscJob(
  deps: SignWorkerDeps,
  job: SignEnvelopeJob,
): Promise<{ status: 'skipped_app_off' | 'skipped' | 'sealed' | 'failed'; certificateCode?: string }> {
  const signer: CscDigestSigner = (input) =>
    signDigestWithCscCloudHsm({
      ...input,
      ...(deps.cscFetchImpl ? { fetchImpl: deps.cscFetchImpl } : {}),
    });
  const result = await executeSignPdfSealJob(deps, job, signer);
  return result as { status: 'skipped_app_off' | 'skipped' | 'sealed' | 'failed'; certificateCode?: string };
}

function sweepErrorLabel(error: unknown): string {
  return error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';
}

export async function sweepSignExpire(deps: SignSweepDeps): Promise<number> {
  const log = deps.log ?? console;
  const { rows: orgs } = await sql<{ org_id: string }>`
    SELECT org_id FROM ludy_sign.expire_sweep_due_orgs(${SWEEP_ORG_BATCH}) ORDER BY org_id ASC
  `.execute(deps.workerDb);
  let total = 0;
  for (const row of orgs) {
    try {
      const res = await deps.runtime.execute<{ expiredCount: number }>(
        'sign.envelope.expire_sweep',
        {},
        { actor: SIGN_ACTOR, orgId: row.org_id },
      );
      total += res.expiredCount;
    } catch (error) {
      log.error(`[sign-expire-sweep] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
    }
  }
  return total;
}

export interface SignPreExpirySweepTotals {
  orgs: number;
  envelopes: number;
  remindedSigners: number;
  queuedEmails: number;
  suppressedEmails: number;
}

// ADR-0053 'work': sends at most one 24h pre-expiry reminder email per eligible active email signer
// when org_app_on(org_id, 'sign') is true. Unlike sweepSignExpire ('keeping'), disabled orgs never send mail.
export async function sweepSignPreExpiryReminders(deps: SignSweepDeps): Promise<SignPreExpirySweepTotals> {
  const log = deps.log ?? console;
  const { rows: orgs } = await sql<{ org_id: string }>`
    SELECT org_id
    FROM ludy_sign.pre_expiry_remind_due_orgs(${SWEEP_ORG_BATCH}, ${deps.now ?? null}::timestamptz)
    ORDER BY org_id ASC
  `.execute(deps.workerDb);
  const totals: SignPreExpirySweepTotals = {
    orgs: 0,
    envelopes: 0,
    remindedSigners: 0,
    queuedEmails: 0,
    suppressedEmails: 0,
  };
  for (const row of orgs) {
    try {
      if (!(await deps.runtime.appOn(row.org_id, 'sign', { fresh: true }))) {
        continue;
      }
      const res = await deps.runtime.execute<SignPreExpirySweepResult>(
        'sign.envelope.pre_expiry_remind_sweep',
        deps.now ? { now: deps.now.toISOString() } : {},
        { actor: SIGN_ACTOR, orgId: row.org_id },
      );
      totals.orgs += 1;
      totals.envelopes += res.envelopesReminded;
      totals.remindedSigners += res.remindedSigners;
      totals.queuedEmails += res.queuedEmails;
      totals.suppressedEmails += res.suppressedEmails;
    } catch (error) {
      log.error(`[sign-pre-expiry-remind] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
    }
  }
  return totals;
}

export interface SignInstallmentRemindSweepTotals {
  orgs: number;
  installmentsReminded: number;
  preDueSent: number;
  overdueSent: number;
  queuedEmails: number;
  suppressedEmails: number;
}

// ADR-0053 'work': zero-AI cron sweep sending at most one 3-day pre-due email and one overdue email
// per opted-in pending installment when org_app_on(org_id, 'sign') is true.
export async function sweepSignInstallmentReminders(
  deps: SignSweepDeps,
): Promise<SignInstallmentRemindSweepTotals> {
  const log = deps.log ?? console;
  const { rows: orgs } = await sql<{ org_id: string }>`
    SELECT org_id
    FROM ludy_sign.installment_remind_due_orgs(${deps.now ?? null}::timestamptz)
    ORDER BY org_id ASC
  `.execute(deps.workerDb);
  const totals: SignInstallmentRemindSweepTotals = {
    orgs: 0,
    installmentsReminded: 0,
    preDueSent: 0,
    overdueSent: 0,
    queuedEmails: 0,
    suppressedEmails: 0,
  };
  for (const row of orgs) {
    try {
      if (!(await deps.runtime.appOn(row.org_id, 'sign', { fresh: true }))) {
        continue;
      }
      const res = await deps.runtime.execute<SignInstallmentRemindSweepResult>(
        'sign.installment.remind_sweep',
        deps.now ? { now: deps.now.toISOString() } : {},
        { actor: SIGN_ACTOR, orgId: row.org_id },
      );
      totals.orgs += 1;
      totals.installmentsReminded += res.installmentsReminded;
      totals.preDueSent += res.preDueSent;
      totals.overdueSent += res.overdueSent;
      totals.queuedEmails += res.queuedEmails;
      totals.suppressedEmails += res.suppressedEmails;
    } catch (error) {
      log.error(`[sign-installment-remind] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
    }
  }
  return totals;
}

export type SignCadenceSweepTotals = SignPreExpirySweepTotals;

// ADR-0053 'work': sends configured auto-reminder cadence emails when org_app_on(org_id, 'sign') is true.
export async function sweepSignCadenceReminders(deps: SignSweepDeps): Promise<SignCadenceSweepTotals> {
  const log = deps.log ?? console;
  const { rows: orgs } = await sql<{ org_id: string }>`
    SELECT org_id
    FROM ludy_sign.cadence_remind_due_orgs(${SWEEP_ORG_BATCH}, ${deps.now ?? null}::timestamptz)
    ORDER BY org_id ASC
  `.execute(deps.workerDb);
  const totals: SignCadenceSweepTotals = {
    orgs: 0,
    envelopes: 0,
    remindedSigners: 0,
    queuedEmails: 0,
    suppressedEmails: 0,
  };
  for (const row of orgs) {
    try {
      if (!(await deps.runtime.appOn(row.org_id, 'sign', { fresh: true }))) {
        continue;
      }
      const res = await deps.runtime.execute<SignCadenceSweepResult>(
        'sign.envelope.cadence_remind_sweep',
        deps.now ? { now: deps.now.toISOString() } : {},
        { actor: SIGN_ACTOR, orgId: row.org_id },
      );
      totals.orgs += 1;
      totals.envelopes += res.envelopesReminded;
      totals.remindedSigners += res.remindedSigners;
      totals.queuedEmails += res.queuedEmails;
      totals.suppressedEmails += res.suppressedEmails;
    } catch (error) {
      log.error(`[sign-cadence-remind] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
    }
  }
  return totals;
}

/** Most scheduled sends one sweep tick sends; the rest wait for the next tick (every 5 minutes). */
export const SIGN_SCHEDULED_SEND_BATCH = 50;
/**
 * Due candidates fetched per sweep tick (matching ludy_sign.scheduled_send_due's 200 cap) so up to
 * 50 envelopes failing transiently inside the 24 h grace window never starve newly due envelopes.
 */
export const SIGN_SCHEDULED_SEND_CANDIDATE_LIMIT = 200;
const SCHEDULED_SEND_TRANSIENT_TRACKER_MAX = 1000;
const SCHEDULED_SEND_GRACE_MS = SIGN_SCHEDULE_GRACE_HOURS * 3_600_000;

export interface ScheduledSendTransientState {
  count: number;
  lastFailedAtMs: number;
}

const defaultScheduledSendTransientFailures = new Map<string, ScheduledSendTransientState>();

/** Clears the in-memory transient retry counter map (for isolated unit test runs). */
export function resetScheduledSendTransientFailures(): void {
  defaultScheduledSendTransientFailures.clear();
}

function scheduledSendRetryKey(orgId: string, envelopeId: string): string {
  return `${orgId}:${envelopeId}`;
}

function pruneTransientFailures(
  tracker: Map<string, ScheduledSendTransientState>,
  nowMs: number,
): void {
  for (const [key, state] of tracker) {
    if (nowMs < state.lastFailedAtMs || nowMs - state.lastFailedAtMs > SCHEDULED_SEND_GRACE_MS) {
      tracker.delete(key);
    }
  }
}

function recordTransientFailure(
  tracker: Map<string, ScheduledSendTransientState>,
  key: string,
  nowMs: number,
): void {
  const prev = tracker.get(key);
  tracker.delete(key);
  if (tracker.size >= SCHEDULED_SEND_TRANSIENT_TRACKER_MAX) {
    const oldest = tracker.keys().next().value;
    if (oldest !== undefined) tracker.delete(oldest);
  }
  tracker.set(key, { count: (prev?.count ?? 0) + 1, lastFailedAtMs: nowMs });
}

/**
 * Orders due candidates so fresh rows (0 prior transient failures) run before rows that failed
 * transiently on earlier ticks, and rows with fewer failures run before rows with more failures
 * (round-robin fairness when > 50 rows fail transiently), preserving SQL due order within each tier.
 */
export function orderScheduledSendCandidates<T extends { org_id: string; envelope_id: string }>(
  rows: readonly T[],
  tracker: ReadonlyMap<string, ScheduledSendTransientState>,
): T[] {
  if (rows.length <= 1 || tracker.size === 0) return [...rows];
  return rows
    .map((row, index) => ({
      row,
      index,
      failures: tracker.get(scheduledSendRetryKey(row.org_id, row.envelope_id))?.count ?? 0,
    }))
    .sort((a, b) => a.failures - b.failures || a.index - b.index)
    .map((entry) => entry.row);
}

export interface SignScheduledSendSweepTotals {
  due: number;
  sent: number;
  failed: number;
  skipped: number;
  errors: number;
}

const SCHEDULED_SEND_FAILURE_CODES: ReadonlySet<string> = new Set(SIGN_SCHEDULED_SEND_FAILURE_CODES);

/**
 * Whether a failed scheduled send should wait for the next tick instead of being recorded as refused.
 * Runtime.execute wraps every error in a DomainError (a deadlock or serialization failure is RETRY 409,
 * an overload is OVERLOADED 503, a connection blip is INTERNAL 500), so only a handler refusal (a 4xx
 * domain code) cancels the schedule the member approved.
 */
export function isTransientScheduledSendError(error: unknown): boolean {
  if (!(error instanceof DomainError)) return true;
  if (error.code === 'RETRY' || error.code === 'MODULE_OFF') return true;
  return error.status === 429 || error.status >= 500;
}

/** Maps a refused send to the code recorded on the envelope and shown to the sender. */
export function scheduledSendFailureCode(error: DomainError): SignScheduledSendFailureCode {
  return SCHEDULED_SEND_FAILURE_CODES.has(error.code)
    ? (error.code as SignScheduledSendFailureCode)
    : 'SIGN_SEND_REJECTED';
}

// Slice 81 (#8503), ADR-0053 'work': sends drafts whose scheduled send time is due, only for orgs with
// the sign app on. Each envelope is its own command (own transaction) through the same send path as a
// member's send; the run command locks the row with SKIP LOCKED and clears the schedule in the send's
// transaction, so two sweeps never send twice. A refused send (a 4xx DomainError) is recorded once by
// sign.envelope.scheduled_send_fail, which clears the schedule and tells the member who scheduled it.
// A transient error (RETRY, MODULE_OFF, 429 or 5xx) leaves the schedule for the next tick (deprioritized
// behind newly due drafts so transient failures never starve the queue), until it is too late and counts
// as missed.
export async function sweepSignScheduledSends(
  deps: SignSweepDeps & { transientFailures?: Map<string, ScheduledSendTransientState> | undefined },
): Promise<SignScheduledSendSweepTotals> {
  const log = deps.log ?? console;
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const tracker = deps.transientFailures ?? defaultScheduledSendTransientFailures;
  pruneTransientFailures(tracker, nowMs);

  const { rows } = await sql<{ org_id: string; envelope_id: string; scheduled_send_at: Date | string }>`
    SELECT org_id, envelope_id, scheduled_send_at
    FROM ludy_sign.scheduled_send_due(${SIGN_SCHEDULED_SEND_CANDIDATE_LIMIT}, ${deps.now ?? null}::timestamptz)
  `.execute(deps.workerDb);
  const candidates = orderScheduledSendCandidates(rows, tracker);
  const totals: SignScheduledSendSweepTotals = { due: rows.length, sent: 0, failed: 0, skipped: 0, errors: 0 };
  const appOnByOrg = new Map<string, boolean>();
  const executeRun = (envelopeId: string, options: { actor: typeof SIGN_ACTOR; orgId: string }) => {
    const invokeRun = () =>
      deps.runtime.execute<SignEnvelopeScheduledSendRunResult>(
        'sign.envelope.scheduled_send_run',
        { envelopeId },
        options,
      );
    return deps.now ? withScheduledSendClock(() => now, invokeRun) : invokeRun();
  };

  let attempted = 0;
  for (const row of candidates) {
    if (attempted >= SIGN_SCHEDULED_SEND_BATCH) break;
    const retryKey = scheduledSendRetryKey(row.org_id, row.envelope_id);
    const scheduledAt = new Date(row.scheduled_send_at);
    const options = { actor: SIGN_ACTOR, orgId: row.org_id };
    const recordFailure = async (errorCode: SignScheduledSendFailureCode): Promise<void> => {
      tracker.delete(retryKey);
      const res = await deps.runtime.execute<SignEnvelopeScheduledSendFailResult>(
        'sign.envelope.scheduled_send_fail',
        { envelopeId: row.envelope_id, scheduledSendAt: scheduledAt.toISOString(), errorCode },
        options,
      );
      if (res.status === 'failed') totals.failed += 1;
      else totals.skipped += 1;
    };
    try {
      let appOn = appOnByOrg.get(row.org_id);
      if (appOn === undefined) {
        appOn = await deps.runtime.appOn(row.org_id, 'sign', { fresh: true });
        appOnByOrg.set(row.org_id, appOn);
      }
      if (!appOn) {
        totals.skipped += 1;
        continue;
      }
      attempted += 1;
      const res = await executeRun(row.envelope_id, options);
      tracker.delete(retryKey);
      if (res.status === 'sent') totals.sent += 1;
      else totals.skipped += 1;
    } catch (error) {
      try {
        if (error instanceof DomainError && !isTransientScheduledSendError(error)) {
          await recordFailure(scheduledSendFailureCode(error));
        } else {
          totals.errors += 1;
          log.error(
            `[sign-scheduled-send] envelope ${row.envelope_id.slice(0, 8)} failed`,
            sweepErrorLabel(error),
          );
          if (isScheduleMissed(scheduledAt, now)) {
            await recordFailure('SIGN_SCHEDULE_MISSED');
          } else {
            recordTransientFailure(tracker, retryKey, nowMs);
          }
        }
      } catch (failError) {
        totals.errors += 1;
        log.error(
          `[sign-scheduled-send] envelope ${row.envelope_id.slice(0, 8)} could not record the failure`,
          sweepErrorLabel(failError),
        );
      }
    }
  }
  return totals;
}

export async function sweepSignCleanup(deps: SignSweepDeps): Promise<{
  orgs: number;
  otps: number;
  tokens: number;
  drafts: number;
  draftEvents: number;
  bulkCleared: number;
}> {
  const log = deps.log ?? console;
  const nowMs = (deps.now ?? new Date()).getTime();
  const otpCutoff = new Date(nowMs - DEFAULT_OTP_RETENTION_HOURS * 3_600_000);
  const tokenCutoff = new Date(nowMs - DEFAULT_RETENTION_DAYS * 86_400_000);
  const { rows: orgs } = await sql<{ org_id: string }>`
    SELECT org_id FROM ludy_sign.cleanup_due_orgs_secrets(${otpCutoff}::timestamptz, ${tokenCutoff}::timestamptz, ${SWEEP_ORG_BATCH}) ORDER BY org_id ASC
  `.execute(deps.workerDb);
  const totals = { orgs: 0, otps: 0, tokens: 0, drafts: 0, draftEvents: 0, bulkCleared: 0 };
  for (const row of orgs) {
    try {
      const res = await deps.runtime.execute<{ otps: number; tokens: number; drafts: number; draftEvents: number }>(
        'sign.org.cleanup',
        { tokenRetentionDays: DEFAULT_RETENTION_DAYS, otpRetentionHours: DEFAULT_OTP_RETENTION_HOURS },
        { actor: SIGN_ACTOR, orgId: row.org_id },
      );
      totals.orgs += 1;
      totals.otps += res.otps;
      totals.tokens += res.tokens;
      totals.drafts += res.drafts;
      totals.draftEvents += res.draftEvents;
    } catch (error) {
      log.error(`[sign-cleanup] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
    }
  }
  try {
    const { rows: bulkDueOrgs } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_sign.cleanup_due_orgs_bulk_sends(${tokenCutoff}::timestamptz, ${SWEEP_ORG_BATCH})
      ORDER BY org_id ASC
    `.execute(deps.workerDb);
    for (const row of bulkDueOrgs) {
      try {
        const res = await deps.runtime.execute<{ cleared: number }>(
          'sign.bulk.cleanup_stale',
          { cutoffIso: tokenCutoff.toISOString() },
          { actor: SIGN_ACTOR, orgId: row.org_id },
        );
        totals.bulkCleared += res.cleared;
      } catch (error) {
        log.error(`[sign-cleanup] bulk_send org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
      }
    }
  } catch (error) {
    log.error('[sign-cleanup] bulk_send due org lookup failed', sweepErrorLabel(error));
  }
  return totals;
}

const MAX_RECOVERY_PAGES = 100;
export const DEFAULT_KYC_PENDING_TIMEOUT_MS = 30 * 60_000;

interface RecoveryCursor {
  updatedAt: string;
  orgId: string;
  envelopeId: string;
}

interface TemplateRecoveryCursor {
  updatedAt: string;
  orgId: string;
  templateId: string;
}

interface CaRecoveryCursor {
  dueAt: string;
  orgId: string;
  requestId: string;
}

interface KycRecoveryCursor {
  updatedAt: string;
  orgId: string;
  id: string;
}

const PADES_PLACEHOLDER_BYTES = 32_768;
const PLACEHOLDER_DER_SEQUENCE_BASE64 = 'MAA=';

function padesSubFilterForProvider(provider: CaProviderId): 'ETSI.CAdES.detached' | 'adbe.pkcs7.detached' {
  return provider === 'sandbox' ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached';
}

function byteRangeSha256Hex(pdfBytes: Uint8Array, byteRange: readonly [number, number, number, number]): string {
  const [b0, len0, b2, len2] = byteRange;
  return createHash('sha256')
    .update(pdfBytes.subarray(b0, b0 + len0))
    .update(pdfBytes.subarray(b2, b2 + len2))
    .digest('hex');
}

function resolveCaAdapter(
  provider: CaProviderId,
  overrides?: Partial<Record<CaProviderId, CaSigningAdapter>>,
): CaSigningAdapter {
  const custom = overrides?.[provider];
  if (custom) return custom;
  if (provider === 'sandbox') return defaultSandboxCaAdapter;
  throw new DomainError(
    'SIGN_LIVE_CA_GATED',
    422,
    'Live external Vietnam CA signing is gated pending #62 legal review and worker egress wiring',
  );
}

export async function runSignCaReconcileJob(
  deps: SignCaWorkerDeps,
  job: SignCaReconcileJob,
): Promise<{
  status: 'skipped_app_off' | 'skipped' | 'pending' | 'signed' | 'failed';
  reason?: string;
  padesFileId?: string;
  pollAttempts?: number;
  nextPollAt?: string | null;
}> {
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return { status: 'skipped_app_off' };
  }

  const options = { actor: SIGN_ACTOR, orgId: job.orgId };
  let begin = await deps.runtime.execute<SignCaJobBeginResult>(
    'sign.ca.request.job_begin',
    { requestId: job.requestId, prepareOnly: true },
    options,
  );
  if (begin.action === 'none') {
    return { status: 'skipped', reason: begin.reason };
  }

  const recordTerminalFailure = async (errorCode: string, txId?: string | null): Promise<{ status: 'failed'; reason: string }> => {
    if (begin.action === 'none') return { status: 'failed', reason: errorCode };
    await deps.runtime.execute(
      'sign.ca.request.job_record',
      {
        requestId: begin.requestId,
        callKey: begin.callKey,
        outcome: 'terminal_failure',
        status: 'failed',
        errorCode: errorCode.slice(0, 128),
        ...(txId ? { externalTxId: txId } : {}),
      },
      options,
    );
    return { status: 'failed', reason: errorCode };
  };

  let cachedSealedPdfBytes: Uint8Array | null = null;
  const loadSealedPdfBytes = async (): Promise<Uint8Array> => {
    if (cachedSealedPdfBytes) return cachedSealedPdfBytes;
    if (begin.action === 'none') throw new Error('unreachable');
    cachedSealedPdfBytes = await readVerified(
      deps.store,
      {
        key: begin.sealedStorageKey,
        generation: begin.sealedGeneration,
        sha256: begin.sealedSha256,
      },
      EXTRACT_LIMITS.maxFileBytes,
    );
    return cachedSealedPdfBytes;
  };

  if (begin.action === 'prepare') {
    let sealedPdfBytes: Uint8Array;
    try {
      sealedPdfBytes = await loadSealedPdfBytes();
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
        return recordTerminalFailure(error instanceof BlobTooLargeError ? 'BLOB_TOO_LARGE' : 'BLOB_INTEGRITY_ERROR');
      }
      throw error;
    }
    const subFilter = padesSubFilterForProvider(begin.provider);
    const signerName = `Ludy eSign (${begin.provider})`;
    const reason = `PAdES seal for ${begin.envelopeTitle.slice(0, 120)}`;
    const fieldName = `CroveCA_${begin.requestId.replace(/-/g, '').slice(0, 16)}`;
    const prepPayload = encodePdfEmbedCmsInput({
      pdfBase64: Buffer.from(sealedPdfBytes).toString('base64'),
      cmsDerBase64: PLACEHOLDER_DER_SEQUENCE_BASE64,
      placeholderBytes: PADES_PLACEHOLDER_BYTES,
      signerName,
      reason,
      signedAtIso: begin.requestCreatedAtIso,
      fieldName,
      subFilter,
    });
    const prepResult = await deps.extract.extract('pdf_embed_cms', prepPayload);
    if (!prepResult.ok) {
      if (INPUT_ERROR_CODES.includes(prepResult.code)) {
        return recordTerminalFailure(`PDF_EMBED_${prepResult.code}`);
      }
      throw new Error(`pdf_embed_cms placeholder transient failure (${prepResult.code}): ${prepResult.message}`);
    }
    const prepBytes = Uint8Array.from(Buffer.from(prepResult.pdfBase64, 'base64'));
    const computedByteRangeSha256 = byteRangeSha256Hex(prepBytes, prepResult.byteRange);
    begin = await deps.runtime.execute<SignCaJobBeginResult>(
      'sign.ca.request.job_begin',
      { requestId: job.requestId, byteRangeDigestSha256: computedByteRangeSha256 },
      options,
    );
    if (begin.action === 'none') {
      return { status: 'skipped', reason: begin.reason };
    }
  }

  let secret = SANDBOX_CA_SECRET;
  if (begin.provider !== 'sandbox') {
    if (!deps.broker) {
      const rec = await deps.runtime.execute<SignCaJobRecordResult>(
        'sign.ca.request.job_record',
        {
          requestId: begin.requestId,
          callKey: begin.callKey,
          outcome: 'transient_retry',
          errorCode: 'BROKER_NOT_CONFIGURED',
        },
        options,
      );
      return rec.status === 'failed'
        ? { status: 'failed', reason: 'broker_unavailable' }
        : { status: 'pending', reason: 'broker_unavailable', pollAttempts: rec.pollAttempts, nextPollAt: rec.nextPollAt };
    }
    try {
      const isMemberScope = begin.caScope === 'member';
      const secretQueryName = isMemberScope ? 'sign.ca.member.secret' : 'sign.ca.connection.secret';
      const connectionId = isMemberScope ? begin.memberCaConnectionId : begin.caConnectionId;
      if (!connectionId) {
        throw new DomainError('SIGN_CA_CONNECTION_NOT_FOUND', 404, 'CA connection not found');
      }
      const sealed = await deps.runtime.query<SealedCaConnectionSecret>(
        secretQueryName,
        { connectionId },
        options,
      );
      secret = deps.broker.open(
        {
          keyId: sealed.keyId,
          envelope: Buffer.from(sealed.secretEnvelope, 'base64'),
        },
        {
          orgId: job.orgId,
          provider: `${isMemberScope ? 'sign_member_ca' : 'sign_ca'}:${sealed.provider}`,
          externalAccountId: sealed.id,
        },
      );
    } catch (error: unknown) {
      if (
        error instanceof DomainError &&
        (error.code === 'SIGN_CA_CONNECTION_OWNER_LEFT' ||
          error.code === 'SIGN_CA_CONNECTION_DISABLED' ||
          error.code === 'SIGN_CA_CONNECTION_NOT_FOUND')
      ) {
        if (begin.action !== 'ask') {
          await deps.runtime.execute(
            'sign.ca.request.job_record',
            {
              requestId: begin.requestId,
              callKey: begin.callKey,
              outcome: 'terminal_failure',
              status: 'failed',
              errorCode: error.code,
            },
            options,
          );
          return { status: 'failed', reason: error.code };
        }
        const rec = await deps.runtime.execute<SignCaJobRecordResult>(
          'sign.ca.request.job_record',
          {
            requestId: begin.requestId,
            callKey: begin.callKey,
            outcome: 'transient_retry',
            errorCode: error.code,
          },
          options,
        );
        return rec.status === 'failed'
          ? { status: 'failed', reason: error.code }
          : { status: 'pending', reason: error.code, pollAttempts: rec.pollAttempts, nextPollAt: rec.nextPollAt };
      }
      if (error instanceof CredentialError) {
        await deps.runtime.execute(
          'sign.ca.request.job_record',
          {
            requestId: begin.requestId,
            callKey: begin.callKey,
            outcome: 'terminal_failure',
            status: 'failed',
            errorCode: 'CREDENTIAL_UNSEAL_FAILED',
          },
          options,
        );
        return { status: 'failed', reason: 'CREDENTIAL_UNSEAL_FAILED' };
      }
      throw error;
    }
  }

  const adapter = resolveCaAdapter(begin.provider, deps.caAdapters);
  let externalTxId = begin.externalTxId;
  let signedAtIso: string | undefined;

  if (begin.action !== 'embed') {
    let session: CaSignSession;
    try {
      if (begin.action === 'initiate') {
        session = await adapter.initiateSign(secret, {
          idempotencyKey: begin.idempotencyKey,
          digestSha256: begin.digestSha256,
          certRef: begin.certRef,
          documentName: begin.envelopeTitle,
          signerReason: 'Ludy eSign PAdES seal',
        });
      } else if (begin.action === 'ask') {
        session = await adapter.pollStatus(secret, { idempotencyKey: begin.idempotencyKey });
      } else {
        session = await adapter.pollStatus(secret, {
          externalTxId: begin.externalTxId,
          idempotencyKey: begin.idempotencyKey,
        });
      }
    } catch (error: unknown) {
      if (error instanceof CaProviderError) {
        if (error.kind === 'lost_answer' || error.kind === 'timeout' || error.kind === 'unreachable' || error.kind === 'unavailable') {
          const rec = await deps.runtime.execute<SignCaJobRecordResult>(
            'sign.ca.request.job_record',
            {
              requestId: begin.requestId,
              callKey: begin.callKey,
              outcome: error.kind === 'lost_answer' ? 'lost_answer' : 'transient_retry',
              errorCode: `CA_${error.kind.toUpperCase()}`,
            },
            options,
          );
          return rec.status === 'failed'
            ? { status: 'failed', reason: error.kind }
            : { status: 'pending', reason: error.kind, pollAttempts: rec.pollAttempts, nextPollAt: rec.nextPollAt };
        }
        await deps.runtime.execute(
          'sign.ca.request.job_record',
          {
            requestId: begin.requestId,
            callKey: begin.callKey,
            outcome: 'terminal_failure',
            status: 'failed',
            errorCode: `CA_${error.kind.toUpperCase()}`,
          },
          options,
        );
        return { status: 'failed', reason: error.kind };
      }
      throw error;
    }

    if (session.status === 'pending') {
      const rec = await deps.runtime.execute<SignCaJobRecordResult>(
        'sign.ca.request.job_record',
        {
          requestId: begin.requestId,
          callKey: begin.callKey,
          outcome: 'pending',
          externalTxId: session.externalTxId,
          challengeCode: session.challengeCode ?? null,
        },
        options,
      );
      return rec.status === 'expired'
        ? { status: 'failed', reason: 'expired' }
        : { status: 'pending', pollAttempts: rec.pollAttempts, nextPollAt: rec.nextPollAt };
    }

    if (session.status === 'rejected' || session.status === 'expired' || session.status === 'failed') {
      await deps.runtime.execute(
        'sign.ca.request.job_record',
        {
          requestId: begin.requestId,
          callKey: begin.callKey,
          outcome: 'terminal_failure',
          status: session.status,
          errorCode: session.errorCode ?? `CA_${session.status.toUpperCase()}`,
          externalTxId: session.externalTxId,
        },
        options,
      );
      return { status: 'failed', reason: session.status };
    }

    externalTxId = session.externalTxId;
    signedAtIso = session.signedAt ?? new Date().toISOString();
    await deps.runtime.execute(
      'sign.ca.request.job_record',
      {
        requestId: begin.requestId,
        callKey: begin.callKey,
        outcome: 'signed_session',
        externalTxId,
        signedAtIso,
      },
      options,
    );
  }

  if (!externalTxId) {
    return { status: 'failed', reason: 'missing_external_tx_id' };
  }

  let signedCms: Awaited<ReturnType<CaSigningAdapter['fetchSignedCms']>>;
  try {
    signedCms = await adapter.fetchSignedCms(secret, {
      externalTxId,
      certRef: begin.certRef,
    });
  } catch (error: unknown) {
    if (error instanceof CaProviderError) {
      if (error.kind === 'timeout' || error.kind === 'unreachable' || error.kind === 'unavailable' || error.kind === 'not_signed') {
        const rec = await deps.runtime.execute<SignCaJobRecordResult>(
          'sign.ca.request.job_record',
          {
            requestId: begin.requestId,
            callKey: begin.callKey,
            outcome: 'transient_retry',
            errorCode: `CA_CMS_${error.kind.toUpperCase()}`,
          },
          options,
        );
        return rec.status === 'failed'
          ? { status: 'failed', reason: error.kind }
          : { status: 'pending', reason: error.kind, pollAttempts: rec.pollAttempts, nextPollAt: rec.nextPollAt };
      }
      await deps.runtime.execute(
        'sign.ca.request.job_record',
        {
          requestId: begin.requestId,
          callKey: begin.callKey,
          outcome: 'terminal_failure',
          status: 'failed',
          errorCode: `CA_CMS_${error.kind.toUpperCase()}`,
          externalTxId,
        },
        options,
      );
      return { status: 'failed', reason: error.kind };
    }
    throw error;
  }

  const subFilter = padesSubFilterForProvider(begin.provider);
  let sealedPdfBytes: Uint8Array;
  try {
    sealedPdfBytes = await loadSealedPdfBytes();
  } catch (error) {
    if (error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
      return recordTerminalFailure(
        error instanceof BlobTooLargeError ? 'BLOB_TOO_LARGE' : 'BLOB_INTEGRITY_ERROR',
        externalTxId,
      );
    }
    throw error;
  }

  let embedPayload: Uint8Array;
  try {
    embedPayload = encodePdfEmbedCmsInput({
      pdfBase64: Buffer.from(sealedPdfBytes).toString('base64'),
      cmsDerBase64: Buffer.from(signedCms.cmsDer).toString('base64'),
      placeholderBytes: PADES_PLACEHOLDER_BYTES,
      signerName: `Ludy eSign (${begin.provider})`,
      reason: `PAdES seal for ${begin.envelopeTitle.slice(0, 120)}`,
      signedAtIso: begin.requestCreatedAtIso,
      fieldName: `CroveCA_${begin.requestId.replace(/-/g, '').slice(0, 16)}`,
      subFilter,
      ...(signedCms.timestampTokenDer
        ? { timestampTokenBase64: Buffer.from(signedCms.timestampTokenDer).toString('base64') }
        : {}),
      ...(signedCms.ocspResponsesDer && signedCms.ocspResponsesDer.length > 0
        ? { ocspResponsesBase64: signedCms.ocspResponsesDer.map((item) => Buffer.from(item).toString('base64')) }
        : {}),
    });
  } catch (error) {
    if (error instanceof BlobTooLargeError) {
      return recordTerminalFailure('BLOB_TOO_LARGE', externalTxId);
    }
    throw error;
  }

  const embedResult = await deps.extract.extract('pdf_embed_cms', embedPayload);
  if (!embedResult.ok) {
    if (INPUT_ERROR_CODES.includes(embedResult.code)) {
      return recordTerminalFailure(`PDF_EMBED_${embedResult.code}`, externalTxId);
    }
    throw new Error(`pdf_embed_cms transient failure (${embedResult.code}): ${embedResult.message}`);
  }

  const padesBytes = Uint8Array.from(Buffer.from(embedResult.pdfBase64, 'base64'));
  const padesSha256 = sha256Hex(padesBytes);
  if (padesSha256 !== embedResult.signedSha256) {
    throw new Error(`pdf_embed_cms sha256 mismatch: computed ${padesSha256}, reported ${embedResult.signedSha256}`);
  }
  const actualByteRangeSha256 = byteRangeSha256Hex(padesBytes, embedResult.byteRange);
  if (actualByteRangeSha256 !== begin.digestSha256) {
    throw new Error(
      `pdf_embed_cms ByteRange digest mismatch: embedded ${actualByteRangeSha256}, signed ${begin.digestSha256}`,
    );
  }
  if (padesBytes.byteLength > EXTRACT_LIMITS.maxFileBytes) {
    return recordTerminalFailure('PADES_BLOB_TOO_LARGE', externalTxId);
  }

  const padesStorageKey = fileKey(job.orgId, padesSha256);
  const padesGeneration = await putFile(
    deps.store,
    padesStorageKey,
    padesBytes,
    'application/pdf',
    padesSha256,
  );

  const base = safeArtifactBase(begin.envelopeTitle);
  const padesIngest = await deps.runtime.execute<{ fileId: string }>(
    'kernel.file.ingest',
    {
      filename: `${base}-pades.pdf`,
      contentType: 'application/pdf',
      sizeBytes: padesBytes.byteLength,
      sha256: padesSha256,
      storageKey: padesStorageKey,
      generation: padesGeneration,
      source: 'sign_sealed',
    },
    options,
  );

  const completedSignedAtIso = signedCms.signedAt ?? signedAtIso ?? begin.requestCreatedAtIso;
  await deps.runtime.execute(
    'sign.ca.request.job_complete',
    {
      requestId: begin.requestId,
      externalTxId,
      subFilter,
      padesFileId: padesIngest.fileId,
      padesStorageKey,
      padesGeneration,
      padesSha256,
      signedAtIso: completedSignedAtIso,
    },
    options,
  );

  return { status: 'signed', padesFileId: padesIngest.fileId };
}

async function fetchSignRecoveryPage(
  workerDb: Db,
  olderThan: Date,
  batchSize: number,
  orgId: string | null,
  after: RecoveryCursor | null,
) {
  const { rows } = await sql<{
    work_kind: 'inspect' | 'seal';
    org_id: string;
    envelope_id: string;
    updated_at_cursor: string;
  }>`
    SELECT work_kind, org_id, envelope_id, updated_at::text AS updated_at_cursor
    FROM ludy_sign.work_recovery_candidates(
      ${olderThan}::timestamptz,
      ${batchSize},
      ${orgId}::uuid,
      ${after?.updatedAt ?? null}::timestamptz,
      ${after?.orgId ?? null}::uuid,
      ${after?.envelopeId ?? null}::uuid
    )
  `.execute(workerDb);
  return rows;
}

async function fetchTemplateRecoveryPage(
  workerDb: Db,
  olderThan: Date,
  batchSize: number,
  orgId: string | null,
  after: TemplateRecoveryCursor | null,
) {
  const { rows } = await sql<{
    org_id: string;
    template_id: string;
    updated_at_cursor: string;
  }>`
    SELECT org_id, template_id, updated_at::text AS updated_at_cursor
    FROM ludy_sign.template_work_recovery_candidates(
      ${olderThan}::timestamptz,
      ${batchSize},
      ${orgId}::uuid,
      ${after?.updatedAt ?? null}::timestamptz,
      ${after?.orgId ?? null}::uuid,
      ${after?.templateId ?? null}::uuid
    )
  `.execute(workerDb);
  return rows;
}

async function fetchCaRecoveryPage(
  workerDb: Db,
  olderThan: Date,
  batchSize: number,
  orgId: string | null,
  after: CaRecoveryCursor | null,
) {
  const { rows } = await sql<{
    org_id: string;
    request_id: string;
    due_at_cursor: string;
  }>`
    SELECT org_id, request_id, due_at::text AS due_at_cursor
    FROM ludy_sign.ca_work_recovery_candidates(
      ${olderThan}::timestamptz,
      ${batchSize},
      ${orgId}::uuid,
      ${after?.dueAt ?? null}::timestamptz,
      ${after?.orgId ?? null}::uuid,
      ${after?.requestId ?? null}::uuid
    )
  `.execute(workerDb);
  return rows;
}

export interface SignPendingWorkDeps {
  workerDb: Db;
  appOn?: (orgId: string) => Promise<boolean>;
  enqueueInspect: (orgId: string, envelopeId: string) => Promise<void>;
  enqueueSeal: (orgId: string, envelopeId: string) => Promise<void>;
  enqueueTemplateInspect?: (orgId: string, templateId: string) => Promise<void>;
  enqueueCaReconcile?: (orgId: string, requestId: string) => Promise<void>;
  enqueueBulkDispatch?: (orgId: string, bulkSendId: string) => Promise<void>;
  orgId?: string;
  olderThan?: Date;
  batchSize?: number;
  maxPages?: number;
  log?: Pick<Console, 'error'>;
}

function createAppEnabledCache(appOn?: (orgId: string) => Promise<boolean>) {
  const cache = new Map<string, boolean>();
  return async (orgId: string): Promise<boolean> => {
    if (!appOn) return true;
    const cached = cache.get(orgId);
    if (cached !== undefined) return cached;
    const enabled = await appOn(orgId);
    cache.set(orgId, enabled);
    return enabled;
  };
}

async function fetchKycRecoveryPage(
  workerDb: Db,
  olderThan: Date,
  batchSize: number,
  orgId: string | null,
  after: KycRecoveryCursor | null,
) {
  const { rows } = await sql<{
    org_id: string;
    id: string;
    envelope_id: string;
    field_id: string;
    file_id: string;
    file_sha256: string;
    updated_at_cursor: string;
  }>`
    SELECT org_id, id, envelope_id, field_id, file_id, file_sha256, updated_at::text AS updated_at_cursor
    FROM ludy_sign.kyc_work_recovery_candidates(
      ${olderThan}::timestamptz,
      ${batchSize},
      ${orgId}::uuid,
      ${after?.updatedAt ?? null}::timestamptz,
      ${after?.orgId ?? null}::uuid,
      ${after?.id ?? null}::uuid
    )
  `.execute(workerDb);
  return rows;
}

export interface SignKycPendingWorkDeps {
  workerDb: Db;
  runtime: Pick<Runtime, 'execute'> & Partial<Pick<Runtime, 'appOn'>>;
  appOn?: (orgId: string) => Promise<boolean>;
  enqueueKycInspect: (orgId: string, envelopeId: string, fieldId: string) => Promise<void>;
  orgId?: string;
  olderThan?: Date;
  timeoutBefore?: Date;
  bumpUpdatedAtOnRequeue?: boolean;
  batchSize?: number;
  maxPages?: number;
  log?: Pick<Console, 'error'>;
}

async function touchPendingKycChecks(
  runtime: Pick<Runtime, 'execute'>,
  orgId: string,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await runtime.execute('sign.kyc.touch_pending', { ids: [...ids] }, { actor: SIGN_ACTOR, orgId });
}

export async function sweepSignPendingKycWork(
  deps: SignKycPendingWorkDeps,
): Promise<{ requeued: number; timedOut: number }> {
  const log = deps.log ?? console;
  const nowMs = Date.now();
  const olderThan = deps.olderThan ?? new Date(nowMs - 60_000);
  const timeoutBefore = deps.timeoutBefore ?? new Date(nowMs - DEFAULT_KYC_PENDING_TIMEOUT_MS);
  const expectedUpdatedAtBefore = timeoutBefore.toISOString();
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? SWEEP_ORG_BATCH), 1), 500);
  const maxPages = Math.max(Math.trunc(deps.maxPages ?? MAX_RECOVERY_PAGES), 1);
  const resolvedAppOn =
    deps.appOn ??
    (deps.runtime.appOn ? (orgId: string) => deps.runtime.appOn!(orgId, 'sign', { fresh: true }) : undefined);
  const isEnabled = createAppEnabledCache(resolvedAppOn);
  const pendingSignEnableByOrg = new Map<string, boolean>();
  const hasPendingSignEnable = async (orgId: string): Promise<boolean> => {
    const cached = pendingSignEnableByOrg.get(orgId);
    if (cached !== undefined) return cached;
    const { rows } = await sql<{ pending: boolean }>`
      SELECT ludy_sign.kyc_has_pending_sign_enable(${orgId}::uuid) AS pending
    `.execute(deps.workerDb);
    const pending = Boolean(rows[0]?.pending);
    pendingSignEnableByOrg.set(orgId, pending);
    return pending;
  };
  let requeued = 0;
  let timedOut = 0;
  let after: KycRecoveryCursor | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchKycRecoveryPage(deps.workerDb, olderThan, batchSize, deps.orgId ?? null, after);
    const requeueByOrg = new Map<string, typeof rows>();
    for (const row of rows) {
      try {
        if (!(await isEnabled(row.org_id))) continue;
        const updatedMs = new Date(row.updated_at_cursor).getTime();
        if (Number.isFinite(updatedMs) && updatedMs <= timeoutBefore.getTime()) {
          if (!deps.bumpUpdatedAtOnRequeue && (await hasPendingSignEnable(row.org_id))) continue;
          const completed = await deps.runtime.execute<unknown>(
            'sign.kyc.inspect_complete',
            {
              envelopeId: row.envelope_id,
              fieldId: row.field_id,
              fileId: row.file_id,
              fileSha256: row.file_sha256,
              outcome: 'failed',
              error: 'KYC attachment inspection timed out after repeated worker sweeps',
              expectedUpdatedAtBefore,
            },
            { actor: SIGN_ACTOR, orgId: row.org_id },
          );
          if (completed) {
            timedOut += 1;
          }
        } else {
          const list = requeueByOrg.get(row.org_id) ?? [];
          list.push(row);
          requeueByOrg.set(row.org_id, list);
        }
      } catch (error) {
        log.error(`[sign-kyc-pending-work] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
        if (deps.orgId !== undefined) throw error;
      }
    }
    for (const [touchOrgId, orgRows] of requeueByOrg) {
      if (deps.bumpUpdatedAtOnRequeue) {
        try {
          // Commit updated_at renewal before enqueueing jobs so neither workers nor timeout sweeps race stale timestamps.
          await touchPendingKycChecks(
            deps.runtime,
            touchOrgId,
            orgRows.map((row) => row.id),
          );
        } catch (error) {
          log.error(`[sign-kyc-pending-work] touch org ${touchOrgId.slice(0, 8)} failed`, sweepErrorLabel(error));
          if (deps.orgId !== undefined) throw error;
          continue;
        }
      }
      for (const row of orgRows) {
        try {
          await deps.enqueueKycInspect(row.org_id, row.envelope_id, row.field_id);
          requeued += 1;
        } catch (error) {
          log.error(`[sign-kyc-pending-work] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
          if (deps.orgId !== undefined) throw error;
        }
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < batchSize) break;
    after = { updatedAt: last.updated_at_cursor, orgId: last.org_id, id: last.id };
  }
  return { requeued, timedOut };
}

export async function sweepSignPendingWork(
  deps: SignPendingWorkDeps,
): Promise<{ inspect: number; seal: number; caReconcile: number; bulk: number }> {
  const log = deps.log ?? console;
  const olderThan = deps.olderThan ?? new Date(Date.now() - 60_000);
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? SWEEP_ORG_BATCH), 1), 500);
  const maxPages = Math.max(Math.trunc(deps.maxPages ?? MAX_RECOVERY_PAGES), 1);
  const isEnabled = createAppEnabledCache(deps.appOn);
  let inspect = 0;
  let seal = 0;
  let caReconcile = 0;
  let bulk = 0;
  let after: RecoveryCursor | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchSignRecoveryPage(deps.workerDb, olderThan, batchSize, deps.orgId ?? null, after);
    for (const row of rows) {
      try {
        if (!(await isEnabled(row.org_id))) continue;
        if (row.work_kind === 'inspect') {
          await deps.enqueueInspect(row.org_id, row.envelope_id);
          inspect += 1;
        } else {
          await deps.enqueueSeal(row.org_id, row.envelope_id);
          seal += 1;
        }
      } catch (error) {
        log.error(`[sign-pending-work] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < batchSize) break;
    after = { updatedAt: last.updated_at_cursor, orgId: last.org_id, envelopeId: last.envelope_id };
  }
  if (deps.enqueueTemplateInspect) {
    let tplAfter: TemplateRecoveryCursor | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const tplRows = await fetchTemplateRecoveryPage(deps.workerDb, olderThan, batchSize, deps.orgId ?? null, tplAfter);
      for (const row of tplRows) {
        try {
          if (!(await isEnabled(row.org_id))) continue;
          await deps.enqueueTemplateInspect(row.org_id, row.template_id);
          inspect += 1;
        } catch (error) {
          log.error(`[sign-pending-work] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
        }
      }
      const last = tplRows.at(-1);
      if (!last || tplRows.length < batchSize) break;
      tplAfter = { updatedAt: last.updated_at_cursor, orgId: last.org_id, templateId: last.template_id };
    }
  }
  if (deps.enqueueCaReconcile) {
    let caAfter: CaRecoveryCursor | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const caRows = await fetchCaRecoveryPage(deps.workerDb, olderThan, batchSize, deps.orgId ?? null, caAfter);
      for (const row of caRows) {
        try {
          if (!(await isEnabled(row.org_id))) continue;
          await deps.enqueueCaReconcile(row.org_id, row.request_id);
          caReconcile += 1;
        } catch (error) {
          log.error(`[sign-pending-work] org ${row.org_id.slice(0, 8)} failed`, sweepErrorLabel(error));
        }
      }
      const last = caRows.at(-1);
      if (!last || caRows.length < batchSize) break;
      caAfter = { dueAt: last.due_at_cursor, orgId: last.org_id, requestId: last.request_id };
    }
  }
  if (deps.enqueueBulkDispatch) {
    bulk = await sweepSignPendingBulkWork({
      workerDb: deps.workerDb,
      appOn: isEnabled,
      enqueueBulkDispatch: deps.enqueueBulkDispatch,
      ...(deps.orgId !== undefined ? { orgId: deps.orgId } : {}),
      olderThan,
      batchSize,
      maxPages,
      log,
    });
  }
  return { inspect, seal, caReconcile, bulk };
}

const SIGN_BLOB_SWEEP_MS = 60_000;
const SIGN_BLOB_SWEEP_BATCH = 200;
let lastSignBlobSweep = 0;

/**
 * Deletes doomed sign storage objects queued in ludy_sign.blob_doomed after
 * double-checking ludy_kernel.org_referenced_blobs. Keys are never logged.
 */
export async function sweepSignBlobs(deps: {
  workerDb: Db;
  store: BlobStore;
  now?: () => number;
  force?: boolean;
}): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastSignBlobSweep < SIGN_BLOB_SWEEP_MS) return 0;
  lastSignBlobSweep = now;
  let deleted = 0;
  for (let pass = 0; pass < 10; pass++) {
    const { rows } = await sql<{ blob_key: string }>`
      SELECT blob_key FROM ludy_sign.blob_claim(${SIGN_BLOB_SWEEP_BATCH}::int)
    `.execute(deps.workerDb);
    if (rows.length === 0) break;
    const keys = rows.map((r) => r.blob_key);
    const { rows: refRows } = await sql<{ key: string }>`
      SELECT ludy_kernel.org_referenced_blobs(${keys}::text[]) AS key
    `.execute(deps.workerDb);
    const referenced = new Set(refRows.map((r) => r.key));
    const done: string[] = [];
    let failedDeletes = 0;
    for (const key of keys) {
      if (referenced.has(key)) {
        done.push(key);
        continue;
      }
      try {
        await deps.store.delete(key, { retention: 'expire' });
        done.push(key);
        deleted += 1;
      } catch {
        // Left to its 5-minute lease; keys are never logged.
        failedDeletes += 1;
      }
    }
    if (done.length > 0) {
      await sql`SELECT ludy_sign.blob_done(${done}::text[])`.execute(deps.workerDb);
    }
    if (failedDeletes > 0) {
      console.error(`[sign] ${failedDeletes} blob(s) not deleted; claimed again after the lease`);
    }
    if (rows.length < SIGN_BLOB_SWEEP_BATCH) break;
  }
  return deleted;
}
