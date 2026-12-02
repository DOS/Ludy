// SPDX-License-Identifier: AGPL-3.0-only
// Shared per-page extracted text persistence and global packet page-number synchronization
// for Contract Vault full-text search (#6023, Slice 7c-4).
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database } from '@ludy/db';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_SHA256_HEX_PATTERN,
  tableWrite,
  zId,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { signManifest } from './manifest.ts';

export const ENVELOPE_PAGE_TEXT_WRITE_COLS = [
  'org_id',
  'id',
  'envelope_id',
  'document_id',
  'doc_index',
  'page_number',
  'global_page_number',
  'source_sha256',
  'page_text',
  'created_at',
  'updated_at',
] as const;

export const ENVELOPE_PAGE_TEXT_TABLE_NAME = 'ludy_sign.envelope_page_text' as const;

// Helper exported so command `writes` stay aligned with manifest columns.
export const ENVELOPE_PAGE_TEXT_WRITE_SPEC = {
  tables: signManifest.tables,
  schema: 'ludy_sign' as const,
  table: 'envelope_page_text' as const,
  cols: ENVELOPE_PAGE_TEXT_WRITE_COLS,
};

export interface ExtractedPageTextInput {
  page: number;
  text: string;
}

export function sanitizeExtractedPageText(raw: string): string {
  // PostgreSQL text columns reject NUL (\x00) bytes; strip them deterministically.
  const noNul = raw.replaceAll('\0', '');
  return noNul.length <= 250_000 ? noNul : noNul.slice(0, 250_000);
}

/**
 * Recomputes unified packet global_page_number values on ludy_sign.envelope_page_text
 * from ordered ludy_sign.envelope_document rows (falling back to page_number for legacy single-doc envelopes).
 */
export async function syncEnvelopeGlobalPageNumbers(
  trx: Transaction<Database>,
  orgId: string,
  envelopeId: string,
  now: Date,
): Promise<void> {
  const docs = await trx
    .selectFrom('ludy_sign.envelope_document')
    .select(['id', 'doc_index', 'page_count'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('doc_index', 'asc')
    .orderBy('id', 'asc')
    .execute();

  if (docs.length === 0) {
    await trx
      .updateTable('ludy_sign.envelope_page_text')
      .set({
        global_page_number: sql`page_number`,
        updated_at: now,
      })
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .where('doc_index', '=', 1)
      .where(sql<boolean>`global_page_number <> page_number`)
      .execute();
    return;
  }

  let offset = 0;
  for (const doc of docs) {
    const startOffset = offset;
    await trx
      .updateTable('ludy_sign.envelope_page_text')
      .set({
        global_page_number: sql`LEAST(200, ${startOffset} + page_number)`,
        updated_at: now,
      })
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .where('doc_index', '=', doc.doc_index)
      .where(sql<boolean>`global_page_number <> LEAST(200, ${startOffset} + page_number)`)
      .execute();
    offset += doc.page_count ?? 0;
  }
}

/**
 * Idempotently persists extracted per-page text for one envelope (or packet document)
 * and keeps unified global_page_number synchronized across Docs 1..5.
 */
export async function upsertEnvelopeDocumentPageTexts(
  trx: Transaction<Database>,
  params: {
    orgId: string;
    envelopeId: string;
    documentId: string | null;
    docIndex: number;
    sourceSha256: string;
    pages: readonly ExtractedPageTextInput[];
    now: Date;
  },
): Promise<void> {
  const deduped = new Map<number, string>();
  for (const p of params.pages) {
    if (!Number.isInteger(p.page) || p.page < 1 || p.page > 200) continue;
    deduped.set(p.page, sanitizeExtractedPageText(p.text));
  }
  const ordered = [...deduped.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pageNumber, pageText]) => ({ pageNumber, pageText }));

  if (ordered.length === 0) return;

  const existingRows = await trx
    .selectFrom('ludy_sign.envelope_page_text')
    .select(['id', 'page_number'])
    .where('org_id', '=', params.orgId)
    .where('envelope_id', '=', params.envelopeId)
    .where('doc_index', '=', params.docIndex)
    .forUpdate()
    .execute();

  const existingByPage = new Map<number, string>();
  const staleIds: string[] = [];
  for (const row of existingRows) {
    if (deduped.has(row.page_number) && !existingByPage.has(row.page_number)) {
      existingByPage.set(row.page_number, row.id);
    } else {
      staleIds.push(row.id);
    }
  }

  if (staleIds.length > 0) {
    await trx
      .deleteFrom('ludy_sign.envelope_page_text')
      .where('org_id', '=', params.orgId)
      .where('id', 'in', staleIds)
      .execute();
  }

  const toInsert: Array<{
    org_id: string;
    envelope_id: string;
    document_id: string | null;
    doc_index: number;
    page_number: number;
    global_page_number: number;
    source_sha256: string;
    page_text: string;
    created_at: Date;
    updated_at: Date;
  }> = [];

  // Update existing page rows in place and insert missing rows cleanly without ON CONFLICT,
  // because envelope_page_text_envelope_doc_page_uq is DEFERRABLE for multi-doc reordering.
  for (const entry of ordered) {
    const existingId = existingByPage.get(entry.pageNumber);
    if (existingId) {
      await trx
        .updateTable('ludy_sign.envelope_page_text')
        .set({
          document_id: params.documentId,
          source_sha256: params.sourceSha256,
          page_text: entry.pageText,
          updated_at: params.now,
        })
        .where('org_id', '=', params.orgId)
        .where('id', '=', existingId)
        .execute();
    } else {
      toInsert.push({
        org_id: params.orgId,
        envelope_id: params.envelopeId,
        document_id: params.documentId,
        doc_index: params.docIndex,
        page_number: entry.pageNumber,
        global_page_number: entry.pageNumber,
        source_sha256: params.sourceSha256,
        page_text: entry.pageText,
        created_at: params.now,
        updated_at: params.now,
      });
    }
  }

  if (toInsert.length > 0) {
    await trx.insertInto('ludy_sign.envelope_page_text').values(toInsert).execute();
  }

  await syncEnvelopeGlobalPageNumbers(trx, params.orgId, params.envelopeId, params.now);
}

/**
 * Copies cached extracted pages for a matching (org_id, source_sha256) when instantiating
 * a pre-inspected template without re-running crove-extract. Returns true if copied.
 */
export async function copyPageTextsBySourceSha256(
  trx: Transaction<Database>,
  params: {
    orgId: string;
    envelopeId: string;
    documentId: string | null;
    docIndex: number;
    sourceSha256: string;
    expectedPageCount: number;
    now: Date;
  },
): Promise<boolean> {
  const sample = await trx
    .selectFrom('ludy_sign.envelope_page_text')
    .select(['envelope_id', 'doc_index'])
    .where('org_id', '=', params.orgId)
    .where('source_sha256', '=', params.sourceSha256)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!sample) return false;

  const pages = await trx
    .selectFrom('ludy_sign.envelope_page_text')
    .select(['page_number', 'page_text'])
    .where('org_id', '=', params.orgId)
    .where('envelope_id', '=', sample.envelope_id)
    .where('doc_index', '=', sample.doc_index)
    .where('source_sha256', '=', params.sourceSha256)
    .orderBy('page_number', 'asc')
    .execute();

  if (pages.length !== params.expectedPageCount) return false;

  await upsertEnvelopeDocumentPageTexts(trx, {
    orgId: params.orgId,
    envelopeId: params.envelopeId,
    documentId: params.documentId,
    docIndex: params.docIndex,
    sourceSha256: params.sourceSha256,
    pages: pages.map((p) => ({ page: p.page_number, text: p.page_text })),
    now: params.now,
  });
  return true;
}

const zVaultBackfillPageTextInput = z.strictObject({
  envelopeId: zId,
  documentId: zId.optional(),
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).default(1),
  sourceSha256: z.string().regex(SIGN_SHA256_HEX_PATTERN),
  pages: z
    .array(
      z.strictObject({
        page: z.number().int().min(1).max(SIGN_MAX_PAGES),
        text: z.string().max(EXTRACT_LIMITS.maxTextChars),
      }),
    )
    .min(1)
    .max(SIGN_MAX_PAGES),
});

/**
 * Idempotent system backfill command for indexing existing inspected envelopes and templates
 * without modifying any frozen columns on ludy_sign.envelope or ludy_sign.envelope_document.
 */
export const vaultBackfillPageText = defineCommand({
  name: 'sign.vault.backfill_page_text',
  input: zVaultBackfillPageTextInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'sign.envelope', id: input.envelopeId }),
  writes: [tableWrite(signManifest.tables, 'ludy_sign', 'envelope_page_text', ENVELOPE_PAGE_TEXT_WRITE_COLS)],
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only system workers can backfill Contract Vault page text');
    }

    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'title', 'inspect_status', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !env ||
      env.status === 'voided' ||
      (env.source_kind === 'meeting_minutes' && env.title === '[Erased meeting minutes]')
    ) {
      return { indexed: false, pageCount: 0 };
    }

    let resolvedDocId: string | null = null;
    let resolvedDocIndex = input.docIndex;
    let resolvedSha256 = input.sourceSha256;

    if (input.documentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'source_sha256', 'inspect_status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!doc || doc.inspect_status !== 'passed' || doc.source_sha256 !== input.sourceSha256) {
        return { indexed: false, pageCount: 0 };
      }
      resolvedDocId = doc.id;
      resolvedDocIndex = doc.doc_index;
      resolvedSha256 = doc.source_sha256;
    } else {
      const doc1 = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'source_sha256', 'inspect_status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('doc_index', '=', input.docIndex)
        .executeTakeFirst();
      if (doc1) {
        if (doc1.inspect_status !== 'passed' || doc1.source_sha256 !== input.sourceSha256) {
          return { indexed: false, pageCount: 0 };
        }
        resolvedDocId = doc1.id;
        resolvedDocIndex = doc1.doc_index;
        resolvedSha256 = doc1.source_sha256;
      } else if (input.docIndex !== 1 || env.inspect_status !== 'passed' || env.source_sha256 !== input.sourceSha256) {
        return { indexed: false, pageCount: 0 };
      }
    }

    await upsertEnvelopeDocumentPageTexts(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      documentId: resolvedDocId,
      docIndex: resolvedDocIndex,
      sourceSha256: resolvedSha256,
      pages: input.pages,
      now: ctx.now,
    });

    ctx.audit({
      envelopeId: env.id,
      ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
      docIndex: resolvedDocIndex,
      pageCount: input.pages.length,
    });
    return { indexed: true, pageCount: input.pages.length };
  },
});

export const signPageTextCommands = [vaultBackfillPageText];

const zVaultPageIndexJobDataInput = z.strictObject({
  envelopeId: zId,
  documentId: zId.optional(),
  docIndex: z.number().int().min(1).max(SIGN_MAX_PACKET_DOCS).default(1),
});

export interface SignVaultPageIndexJobData {
  envelopeId: string;
  documentId: string | null;
  docIndex: number;
  storageKey: string;
  generation: string;
  sourceSha256: string;
}

export const vaultPageIndexJobData = defineQuery({
  name: 'sign.vault.page_index_job_data',
  input: zVaultPageIndexJobDataInput,
  access: 'system',
  handler: async (ctx, input): Promise<SignVaultPageIndexJobData | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only system workers can read Contract Vault index job data');
    }
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'title', 'inspect_status', 'source_storage_key', 'source_generation', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (
      !env ||
      env.status === 'voided' ||
      (env.source_kind === 'meeting_minutes' && env.title === '[Erased meeting minutes]')
    ) {
      return null;
    }
    if (input.documentId) {
      const doc = await ctx.trx
        .selectFrom('ludy_sign.envelope_document')
        .select(['id', 'doc_index', 'storage_key', 'generation', 'source_sha256', 'inspect_status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!doc || doc.inspect_status !== 'passed') return null;
      return {
        envelopeId: env.id,
        documentId: doc.id,
        docIndex: Number(doc.doc_index),
        storageKey: doc.storage_key,
        generation: doc.generation,
        sourceSha256: doc.source_sha256,
      };
    }
    const doc = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'doc_index', 'storage_key', 'generation', 'source_sha256', 'inspect_status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('doc_index', '=', input.docIndex)
      .executeTakeFirst();
    if (doc) {
      if (doc.inspect_status !== 'passed') return null;
      return {
        envelopeId: env.id,
        documentId: doc.id,
        docIndex: Number(doc.doc_index),
        storageKey: doc.storage_key,
        generation: doc.generation,
        sourceSha256: doc.source_sha256,
      };
    }
    if (input.docIndex !== 1 || env.inspect_status !== 'passed') return null;
    return {
      envelopeId: env.id,
      documentId: null,
      docIndex: 1,
      storageKey: env.source_storage_key,
      generation: env.source_generation,
      sourceSha256: env.source_sha256,
    };
  },
});

export const signPageTextQueries = [vaultPageIndexJobData];

