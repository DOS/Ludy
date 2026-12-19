// SPDX-License-Identifier: AGPL-3.0-only
// Server-side Google Drive document import job state via ludy_kernel.audit_event (#10245, ADR-0025).
// Mirrors modules/sign/src/docx-convert.ts: API records sign.drive_import.request and emits sign.drive_import.queued;
// worker opens the caller's google_meet credential (ADR-0025 worker-only), downloads and validates the Drive file,
// runs crove-extract (pdf_inspect or docx_to_pdf), stages verified bytes to tmp/<orgId>/<sha256>, and records
// sign.drive_import.complete with closed non-PII fields only (no Drive fileId, no filename, no tokens in audit_event).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DOCX_TO_PDF_WARNINGS,
  EXTRACT_LIMITS,
  zDocxToPdfWarning,
  type DocxToPdfWarning,
} from '@ludy/extract-contract';
import {
  SIGN_DOCX_MAX_MERGE_VARS,
  SIGN_DOCX_VAR_KEY_PATTERN,
  SIGN_DRIVE_IMPORT_SOURCE_KINDS,
  SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN,
  SIGN_SHA256_HEX_PATTERN,
  type SignDriveImportSourceKind,
  zId,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, tmpKey } from '@ludy/kernel-runtime';
import { SIGN_WRITERS, assertSystemCommand, assertUserQuery, userIdOf, type SignCommandList, type SignQueryList } from './shared.ts';

const zSha256Hex = z.string().regex(SIGN_SHA256_HEX_PATTERN);

export function signDriveImportBlobKey(orgId: string, sha256: string): string {
  return tmpKey(orgId, sha256);
}

export const zSignDriveImportRequestInput = z.strictObject({
  jobId: zId,
  connectionId: zId,
  fileId: z.string().regex(SIGN_GOOGLE_DRIVE_FILE_ID_PATTERN),
});

export const zSignDriveImportCompleteInput = z.strictObject({
  jobId: zId,
  ok: z.boolean(),
  sourceKind: z.enum(SIGN_DRIVE_IMPORT_SOURCE_KINDS).nullable().optional(),
  pdfSha256: zSha256Hex.nullable().optional(),
  pdfSizeBytes: z.number().int().min(1).max(EXTRACT_LIMITS.maxFileBytes).nullable().optional(),
  pageCount: z.number().int().min(1).max(EXTRACT_LIMITS.maxPdfSignPages).nullable().optional(),
  metaSha256: zSha256Hex.nullable().optional(),
  inputDocxSha256: zSha256Hex.nullable().optional(),
  warnings: z.array(zDocxToPdfWarning).max(DOCX_TO_PDF_WARNINGS.length).optional(),
  detectedVariables: z.array(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN)).max(SIGN_DOCX_MAX_MERGE_VARS).optional(),
  errorCode: z.string().trim().min(1).max(120).optional(),
});

export const zSignDriveImportStatusQueryInput = z.strictObject({
  jobId: zId,
});

export interface SignDriveImportStatus {
  status: 'pending' | 'completed' | 'failed';
  jobId: string;
  sourceKind: SignDriveImportSourceKind | null;
  pdfSha256: string | null;
  pdfStorageKey: string | null;
  pdfSizeBytes: number | null;
  pageCount: number | null;
  metaSha256: string | null;
  metaStorageKey: string | null;
  inputDocxSha256: string | null;
  inputDocxStorageKey: string | null;
  warnings: DocxToPdfWarning[];
  detectedVariables: string[];
  errorCode: string | null;
}

function parseWarningsJson(raw: unknown): DocxToPdfWarning[] {
  const parsed = z.array(zDocxToPdfWarning).max(DOCX_TO_PDF_WARNINGS.length).safeParse(raw);
  return parsed.success ? [...new Set(parsed.data)] : [];
}

function parseDetectedVariablesJson(raw: unknown): string[] {
  const parsed = z
    .array(z.string().regex(SIGN_DOCX_VAR_KEY_PATTERN))
    .max(SIGN_DOCX_MAX_MERGE_VARS)
    .safeParse(raw);
  return parsed.success ? [...new Set(parsed.data)] : [];
}

function parsePositiveInt(raw: string | null, max: number): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : null;
}

function parseSourceKind(raw: string | null): SignDriveImportSourceKind | null {
  if (raw === 'pdf' || raw === 'docx' || raw === 'google_doc') return raw;
  return null;
}

const signDriveImportRequest = defineCommand({
  name: 'sign.drive_import.request',
  input: zSignDriveImportRequestInput,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  writes: [],
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập tệp từ Google Drive');
    }
    const requestedBy = userIdOf(ctx);

    const conn = await ctx.trx
      .selectFrom('ludy_kernel.meeting_platform_connection')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .where('user_id', '=', requestedBy)
      .where('provider', '=', 'google_meet')
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!conn) {
      throw new DomainError(
        'SIGN_GOOGLE_NOT_CONNECTED',
        409,
        'Bạn chưa kết nối Google Drive trong phần Cài đặt (Cuộc họp) hoặc kết nối đã hết hạn. Vui lòng kết nối lại Google rồi thử lại.',
      );
    }

    await ctx.emit('sign.drive_import.queued', {
      jobId: input.jobId,
      connectionId: input.connectionId,
      fileId: input.fileId,
    });

    // Audit holds jobId, requestedBy, and connectionId only: never a Drive fileId or filename.
    ctx.audit({
      jobId: input.jobId,
      requestedBy,
      connectionId: input.connectionId,
    });

    return {
      jobId: input.jobId,
      requestedBy,
      connectionId: input.connectionId,
    };
  },
});

const signDriveImportComplete = defineCommand({
  name: 'sign.drive_import.complete',
  input: zSignDriveImportCompleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    assertSystemCommand(ctx);

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sign.drive_import:${ctx.orgId}:${input.jobId}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await sql<{ id: string }>`
      SELECT id::text AS id
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'sign.drive_import.complete'
        AND detail ->> 'jobId' = ${input.jobId}
        AND outcome = 'ok'
        AND occurred_at >= pg_catalog.now() - interval '24 hours'
      ORDER BY id DESC
      LIMIT 1
    `.execute(ctx.trx);
    if (existing.rows.length > 0) {
      return { ok: true };
    }

    const warnings = input.warnings ? [...new Set(input.warnings)] : [];
    const detectedVariables = input.detectedVariables
      ? [...new Set(input.detectedVariables)].slice(0, SIGN_DOCX_MAX_MERGE_VARS)
      : [];
    ctx.audit({
      jobId: input.jobId,
      ok: input.ok,
      sourceKind: input.sourceKind ?? null,
      pdfSha256: input.pdfSha256 ?? null,
      pdfSizeBytes: input.pdfSizeBytes ?? null,
      pageCount: input.pageCount ?? null,
      metaSha256: input.metaSha256 ?? null,
      inputDocxSha256: input.inputDocxSha256 ?? null,
      warnings,
      detectedVariables,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    });
    return { ok: true };
  },
});

const signDriveImportStatus = defineQuery({
  name: 'sign.drive_import.status',
  input: zSignDriveImportStatusQueryInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignDriveImportStatus> => {
    assertUserQuery(ctx);
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : '';

    const eventsRes = await sql<{
      command: string;
      requested_by: string | null;
      complete_ok: string | null;
      source_kind: string | null;
      pdf_sha256: string | null;
      pdf_size_bytes: string | null;
      page_count: string | null;
      meta_sha256: string | null;
      input_docx_sha256: string | null;
      warnings_json: unknown;
      detected_variables_json: unknown;
      error_code: string | null;
    }>`
      SELECT
        command,
        detail ->> 'requestedBy' AS requested_by,
        detail ->> 'ok' AS complete_ok,
        detail ->> 'sourceKind' AS source_kind,
        detail ->> 'pdfSha256' AS pdf_sha256,
        detail ->> 'pdfSizeBytes' AS pdf_size_bytes,
        detail ->> 'pageCount' AS page_count,
        detail ->> 'metaSha256' AS meta_sha256,
        detail ->> 'inputDocxSha256' AS input_docx_sha256,
        detail -> 'warnings' AS warnings_json,
        detail -> 'detectedVariables' AS detected_variables_json,
        detail ->> 'errorCode' AS error_code
      FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND command IN ('sign.drive_import.request', 'sign.drive_import.complete')
        AND detail ->> 'jobId' = ${input.jobId}
        AND outcome = 'ok'
        AND occurred_at >= pg_catalog.now() - interval '24 hours'
      ORDER BY id DESC
      LIMIT 10
    `.execute(ctx.trx);

    const req = eventsRes.rows.find((row) => row.command === 'sign.drive_import.request');
    if (!req?.requested_by || req.requested_by.toLowerCase() !== actorUserId.toLowerCase()) {
      throw new DomainError('SIGN_DRIVE_IMPORT_NOT_FOUND', 404, 'Không tìm thấy tác vụ nhập tệp từ Google Drive này');
    }

    const completeRow = eventsRes.rows.find((row) => row.command === 'sign.drive_import.complete');
    if (!completeRow) {
      return {
        status: 'pending',
        jobId: input.jobId,
        sourceKind: null,
        pdfSha256: null,
        pdfStorageKey: null,
        pdfSizeBytes: null,
        pageCount: null,
        metaSha256: null,
        metaStorageKey: null,
        inputDocxSha256: null,
        inputDocxStorageKey: null,
        warnings: [],
        detectedVariables: [],
        errorCode: null,
      };
    }

    const sourceKind = parseSourceKind(completeRow.source_kind);
    const validPdfSha =
      completeRow.pdf_sha256 && SIGN_SHA256_HEX_PATTERN.test(completeRow.pdf_sha256)
        ? completeRow.pdf_sha256
        : null;
    const validMetaSha =
      completeRow.meta_sha256 && SIGN_SHA256_HEX_PATTERN.test(completeRow.meta_sha256)
        ? completeRow.meta_sha256
        : null;
    const validDocxSha =
      completeRow.input_docx_sha256 && SIGN_SHA256_HEX_PATTERN.test(completeRow.input_docx_sha256)
        ? completeRow.input_docx_sha256
        : null;
    const pageCount = parsePositiveInt(completeRow.page_count, EXTRACT_LIMITS.maxPdfSignPages);
    const pdfSizeBytes = parsePositiveInt(completeRow.pdf_size_bytes, EXTRACT_LIMITS.maxFileBytes);
    const warnings = parseWarningsJson(completeRow.warnings_json);
    const detectedVariables = parseDetectedVariablesJson(completeRow.detected_variables_json);

    if (completeRow.complete_ok === 'true' && sourceKind && validPdfSha && pageCount !== null && pdfSizeBytes !== null) {
      return {
        status: 'completed',
        jobId: input.jobId,
        sourceKind,
        pdfSha256: validPdfSha,
        pdfStorageKey: signDriveImportBlobKey(ctx.orgId, validPdfSha),
        pdfSizeBytes,
        pageCount,
        metaSha256: validMetaSha,
        metaStorageKey: validMetaSha ? signDriveImportBlobKey(ctx.orgId, validMetaSha) : null,
        inputDocxSha256: validDocxSha,
        inputDocxStorageKey: validDocxSha ? signDriveImportBlobKey(ctx.orgId, validDocxSha) : null,
        warnings,
        detectedVariables,
        errorCode: null,
      };
    }

    return {
      status: 'failed',
      jobId: input.jobId,
      sourceKind,
      pdfSha256: null,
      pdfStorageKey: null,
      pdfSizeBytes: null,
      pageCount: null,
      metaSha256: null,
      metaStorageKey: null,
      inputDocxSha256: null,
      inputDocxStorageKey: null,
      warnings,
      detectedVariables: [],
      errorCode: completeRow.error_code ?? 'SIGN_DRIVE_IMPORT_FAILED',
    };
  },
});

export const signDriveImportCommands: SignCommandList = [signDriveImportRequest, signDriveImportComplete];
export const signDriveImportQueries: SignQueryList = [signDriveImportStatus];
