// SPDX-License-Identifier: AGPL-3.0-only
// Background Contract Vault per-page text backfill & template-inheritance indexer (#6023, Slice 7c-4).
// Reads verified PDFs from object storage, extracts per-page text via crove-extract ('pdf_inspect'),
// and persists via sign.vault.backfill_page_text without modifying envelope frozen columns.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { EXTRACT_LIMITS, INPUT_ERROR_CODES, type ExtractClient } from '@ludy/extract-contract';
import {
  BlobIntegrityError,
  BlobNotFoundError,
  BlobTooLargeError,
  readVerified,
  type BlobStore,
  type Runtime,
  type SystemActor,
} from '@ludy/kernel-runtime';

export const SIGN_VAULT_BACKFILL_SWEEP_MS = 10 * 60_000;
const BATCH = 25;
const ROUND_PAUSE_MS = 60 * 60_000;
const ACTOR: SystemActor = { type: 'system', component: 'sign.vault_backfill' };

export interface SignVaultPageIndexJob {
  orgId: string;
  targetKind: 'vault_page_index';
  envelopeId: string;
  documentId?: string;
  docIndex: number;
}

export function isSignVaultPageIndexJob(job: unknown): job is SignVaultPageIndexJob {
  return (
    job !== null &&
    typeof job === 'object' &&
    'targetKind' in job &&
    (job as { targetKind?: unknown }).targetKind === 'vault_page_index'
  );
}

export interface SignVaultBackfillState {
  afterOrgId: string | null;
  afterEnvelopeId: string | null;
  afterDocIndex: number | null;
  pausedUntil: number;
}

async function indexSingleDocument(
  deps: { runtime: Pick<Runtime, 'execute' | 'appOn'>; store: BlobStore; extract: ExtractClient },
  item: {
    orgId: string;
    envelopeId: string;
    documentId: string | null;
    docIndex: number;
    storageKey: string;
    generation: string;
    sourceSha256: string;
  },
): Promise<'indexed' | 'skipped' | 'unreadable'> {
  if (!(await deps.runtime.appOn(item.orgId, 'sign', { fresh: true }))) {
    return 'skipped';
  }
  const pdfBytes = await readVerified(
    deps.store,
    { key: item.storageKey, generation: item.generation, sha256: item.sourceSha256 },
    EXTRACT_LIMITS.maxFileBytes,
  );
  const textRes = await deps.extract.extract('pdf_pages_text', pdfBytes);
  let pagesToIndex: Array<{ page: number; text: string }> | null = null;
  if (
    textRes.ok &&
    textRes.kind === 'pdf_pages_text' &&
    textRes.pages.length > 0 &&
    textRes.pages.every((p) => typeof p.text === 'string')
  ) {
    pagesToIndex = textRes.pages;
  } else if (!textRes.ok && INPUT_ERROR_CODES.includes(textRes.code)) {
    return 'unreadable';
  } else {
    const inspectRes = await deps.extract.extract('pdf_inspect', pdfBytes);
    if (!inspectRes.ok) {
      if (INPUT_ERROR_CODES.includes(inspectRes.code)) {
        return 'unreadable';
      }
      throw new Error(`crove-extract pdf_inspect ${inspectRes.code}: ${inspectRes.message}`);
    }
    if (
      Array.isArray(inspectRes.pages) &&
      inspectRes.pages.length > 0 &&
      inspectRes.pages.every((p) => typeof p.text === 'string')
    ) {
      pagesToIndex = inspectRes.pages.map((p) => ({ page: p.page, text: p.text }));
    }
  }
  if (!pagesToIndex || pagesToIndex.length === 0) {
    return 'skipped';
  }
  const out = await deps.runtime.execute<{ indexed: boolean }>(
    'sign.vault.backfill_page_text',
    {
      envelopeId: item.envelopeId,
      ...(item.documentId ? { documentId: item.documentId } : {}),
      docIndex: item.docIndex,
      sourceSha256: item.sourceSha256,
      pages: pagesToIndex,
    },
    { actor: ACTOR, orgId: item.orgId },
  );
  return out.indexed ? 'indexed' : 'skipped';
}

export async function runSignVaultPageIndexJob(
  deps: { runtime: Pick<Runtime, 'execute' | 'query' | 'appOn'>; store: BlobStore; extract: ExtractClient },
  job: SignVaultPageIndexJob,
): Promise<{ status: 'indexed' | 'skipped' | 'unreadable' }> {
  try {
    if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
      return { status: 'skipped' };
    }
    const jobData = await deps.runtime.query<{
      envelopeId: string;
      documentId: string | null;
      docIndex: number;
      storageKey: string;
      generation: string;
      sourceSha256: string;
    } | null>(
      'sign.vault.page_index_job_data',
      {
        envelopeId: job.envelopeId,
        ...(job.documentId ? { documentId: job.documentId } : {}),
        docIndex: job.docIndex,
      },
      { actor: ACTOR, orgId: job.orgId },
    );
    if (!jobData) {
      return { status: 'skipped' };
    }
    const status = await indexSingleDocument(deps, {
      orgId: job.orgId,
      envelopeId: jobData.envelopeId,
      documentId: jobData.documentId,
      docIndex: jobData.docIndex,
      storageKey: jobData.storageKey,
      generation: jobData.generation,
      sourceSha256: jobData.sourceSha256,
    });
    return { status };
  } catch (error: unknown) {
    if (error instanceof BlobNotFoundError || error instanceof BlobIntegrityError || error instanceof BlobTooLargeError) {
      return { status: 'unreadable' };
    }
    throw error;
  }
}

export async function backfillSignVaultPageText(
  deps: { runtime: Pick<Runtime, 'execute' | 'appOn'>; workerDb: Db; store: BlobStore; extract: ExtractClient },
  state: SignVaultBackfillState,
): Promise<{ indexed: number; unreadable: number }> {
  const now = Date.now();
  if (now < state.pausedUntil) return { indexed: 0, unreadable: 0 };

  const { rows } = await sql<{
    org_id: string;
    envelope_id: string;
    document_id: string | null;
    doc_index: number;
    storage_key: string;
    generation: string;
    source_sha256: string;
  }>`
    SELECT org_id, envelope_id, document_id, doc_index, storage_key, generation, source_sha256
    FROM ludy_sign.vault_page_text_backfill_due(
      ${BATCH}::int,
      ${state.afterOrgId}::uuid,
      ${state.afterEnvelopeId}::uuid,
      ${state.afterDocIndex}::int
    )
  `.execute(deps.workerDb);

  const out = { indexed: 0, unreadable: 0 };
  let failed = false;

  for (const row of rows) {
    try {
      const status = await indexSingleDocument(deps, {
        orgId: row.org_id,
        envelopeId: row.envelope_id,
        documentId: row.document_id,
        docIndex: Number(row.doc_index),
        storageKey: row.storage_key,
        generation: row.generation,
        sourceSha256: row.source_sha256,
      });
      if (status === 'indexed') out.indexed += 1;
      else if (status === 'unreadable') out.unreadable += 1;
    } catch (error: unknown) {
      out.unreadable += 1;
      if (!(error instanceof BlobNotFoundError || error instanceof BlobIntegrityError || error instanceof BlobTooLargeError)) {
        failed = true;
      }
      console.warn(
        `[sign-vault-backfill] env ${row.envelope_id.slice(0, 8)} doc ${row.doc_index}`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  if (failed) return out;
  if (rows.length < BATCH) {
    state.afterOrgId = null;
    state.afterEnvelopeId = null;
    state.afterDocIndex = null;
    state.pausedUntil = now + ROUND_PAUSE_MS;
  } else {
    const last = rows.at(-1);
    state.afterOrgId = last?.org_id ?? null;
    state.afterEnvelopeId = last?.envelope_id ?? null;
    state.afterDocIndex = last ? Number(last.doc_index) : null;
  }
  return out;
}
