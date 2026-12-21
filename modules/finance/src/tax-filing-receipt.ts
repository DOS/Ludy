// SPDX-License-Identifier: AGPL-3.0-only
// Tax Filing Receipt Archive commands and queries (Wave 64b, #7930; Refs #7891):
// - finance.tax_filing_receipt.record (R1 internal command, user-only with finance.vat.file permission,
//   verifies ludy_kernel.file SHA-256 and MIME/size allowlist, append-only)
// - finance.tax_filing_receipt.list (read-only query, per-entity/period receipts + 3-state filing lifecycle)
// - finance.tax_filing_receipt.meta (read-only query returning blob metadata for readVerified download)
import { sql } from 'kysely';
import { z } from 'zod';
import { ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import type { MemberRole } from '@ludy/db';
import { readAccessibleOrgFile } from '@ludy/kernel';
import { zId } from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  readVerified,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  GNT_MAX_XML_BYTES,
  parseGntReceiptPdfText,
  parseGntReceiptXml,
  type GntReceiptParseResult,
} from './domain/gnt-receipt-parser.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  TAX_FILING_RECEIPT_CONTENT_TYPES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  TAX_FILING_RETURN_KINDS,
  computeSupersededReceiptMap,
  isAllowedReceiptContentType,
  isAllowedReceiptFileSource,
  isCompatibleReceiptContentType,
  isValidIsoDate,
  isValidSha256Hex,
  isValidTaxFilingPeriod,
  isVatReturnPeriod,
  matchesReceiptMagicBytes,
  resolveTaxFilingLifecycle,
  type TaxFilingLifecycleState,
  type TaxFilingReceiptContentType,
  type TaxFilingReturnKind,
} from './domain/tax-filing-receipt.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const FILERS: readonly MemberRole[] = ['owner', 'admin'];
const CTRL_RE = /\p{Cc}/u;

const zTaxFilingPeriod = z.string().refine(isValidTaxFilingPeriod, {
  message: 'Kỳ khai thuế phải theo định dạng YYYY-MM, YYYY-Qn hoặc YYYY',
});

const zReturnKind = z.enum(TAX_FILING_RETURN_KINDS);
const zReceiptContentType = z.enum(TAX_FILING_RECEIPT_CONTENT_TYPES);

export const zTaxFilingReceiptRecordInput = z.object({
  legalEntityId: zId.optional(),
  period: zTaxFilingPeriod,
  returnKind: zReturnKind,
  fileId: zId,
  fileSha256: z
    .string()
    .transform((v) => v.trim().toLowerCase())
    .refine(isValidSha256Hex, { message: 'Mã SHA-256 phải gồm đúng 64 ký tự thập lục phân' }),
  fileName: z
    .string()
    .transform((v) => v.trim())
    .refine((v) => v.length >= 1 && v.length <= 255 && !CTRL_RE.test(v), {
      message: 'Tên tệp biên nhận phải dài từ 1 đến 255 ký tự và không chứa ký tự điều khiển',
    }),
  contentType: zReceiptContentType,
  receiptNumber: z
    .string()
    .transform((v) => v.trim())
    .refine((v) => v.length === 0 || (v.length <= 120 && !CTRL_RE.test(v)), {
      message: 'Số thông báo tiếp nhận tối đa 120 ký tự và không chứa ký tự điều khiển',
    })
    .optional()
    .nullable(),
  submittedOn: z.string().refine(isValidIsoDate, {
    message: 'Ngày nộp phải theo định dạng YYYY-MM-DD',
  }),
  supersedesReceiptId: zId.optional().nullable(),
});
export type TaxFilingReceiptRecordInput = z.infer<typeof zTaxFilingReceiptRecordInput>;

export interface TaxFilingReceiptRecordResult {
  receiptId: string;
  legalEntityId: string;
  period: string;
  returnKind: TaxFilingReturnKind;
  fileId: string;
  fileSha256: string;
  fileName: string;
  contentType: TaxFilingReceiptContentType;
  receiptNumber: string | null;
  submittedOn: string;
  supersedesReceiptId: string | null;
  createdAt: string;
}

export const taxFilingReceiptRecord = defineCommand({
  name: 'finance.tax_filing_receipt.record',
  input: zTaxFilingReceiptRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: FILERS,
  permission: 'finance.vat.file',
  permissionScope: 'legal_entity',
  handler: async (ctx, input): Promise<TaxFilingReceiptRecordResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    ctx.permissionEntity(legalEntityId);

    // Enforce the same org file access gate as kernel.file.get (including sign-file access
    // 404 parity for sealed HR/eSign files and original_deleted_at) before checking source/creator/digest (#8257).
    const file = await readAccessibleOrgFile(ctx, input.fileId);
    if (file.id.toLowerCase() !== input.fileId.toLowerCase()) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp biên nhận trong kho lưu trữ');
    }
    if (!isAllowedReceiptFileSource(file.source)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được gắn tệp chứng từ đã tải lên trực tiếp làm biên nhận nộp thuế');
    }
    if (!file.created_by || file.created_by.toLowerCase() !== ctx.actor.userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người đã tải tệp lên mới được gắn tệp đó làm biên nhận nộp thuế');
    }
    if (file.upload_entity_id !== null && file.upload_entity_id !== legalEntityId) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp đã tải lên thuộc pháp nhân khác với biên nhận nộp thuế');
    }
    if (file.sha256.toLowerCase() !== input.fileSha256) {
      throw new DomainError('INVALID', 422, 'Mã băm SHA-256 của tệp biên nhận không khớp với bản đã tải lên');
    }
    const sizeBytes = Number(file.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
      throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận phải lớn hơn 0 và không vượt quá 10 MB');
    }
    if (!isCompatibleReceiptContentType(file.content_type, input.contentType)) {
      throw new DomainError('INVALID', 422, 'Định dạng tệp biên nhận chỉ hỗ trợ PDF hoặc XML và phải khớp với tệp đã tải lên');
    }

    const supersedesReceiptId = input.supersedesReceiptId ?? null;
    if (supersedesReceiptId) {
      const prior = await ctx.trx
        .selectFrom('ludy_finance.tax_filing_receipt')
        .select(['id', 'period', 'return_kind'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', '=', supersedesReceiptId)
        .executeTakeFirst();
      if (!prior) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên nhận gốc cần thay thế');
      }
      if (prior.period !== input.period || prior.return_kind !== input.returnKind) {
        throw new DomainError('INVALID', 422, 'Biên nhận bổ sung phải cùng kỳ và cùng loại tờ khai với biên nhận gốc');
      }
    }

    const receiptNumber = input.receiptNumber && input.receiptNumber.length > 0 ? input.receiptNumber : null;

    const inserted = await ctx.trx
      .insertInto('ludy_finance.tax_filing_receipt')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period: input.period,
        return_kind: input.returnKind,
        file_id: file.id,
        file_sha256: input.fileSha256,
        file_name: input.fileName,
        content_type: input.contentType,
        receipt_number: receiptNumber,
        submitted_on: input.submittedOn,
        supersedes_receipt_id: supersedesReceiptId,
        recorded_by: ctx.actor.userId,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();

    // Audit metadata keeps only IDs, period, returnKind, sha256, and receiptNumber (zero PII / no fileName).
    ctx.audit({
      receiptId: inserted.id,
      period: input.period,
      returnKind: input.returnKind,
      fileId: file.id,
      file_id: file.id,
      sha256: input.fileSha256,
      receiptNumber,
      legal_entity_id: legalEntityId,
    });

    return {
      receiptId: inserted.id,
      legalEntityId,
      period: input.period,
      returnKind: input.returnKind,
      fileId: file.id,
      fileSha256: input.fileSha256,
      fileName: input.fileName,
      contentType: input.contentType,
      receiptNumber,
      submittedOn: input.submittedOn,
      supersedesReceiptId,
      createdAt: inserted.created_at.toISOString(),
    };
  },
});

export const zTaxFilingReceiptListInput = z.object({
  legalEntityId: zId.optional(),
  period: zTaxFilingPeriod.optional(),
  returnKind: zReturnKind.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type TaxFilingReceiptListInput = z.infer<typeof zTaxFilingReceiptListInput>;

export interface TaxFilingReceiptListItem {
  id: string;
  legalEntityId: string;
  period: string;
  returnKind: TaxFilingReturnKind;
  fileId: string;
  fileSha256: string;
  fileName: string;
  contentType: TaxFilingReceiptContentType;
  receiptNumber: string | null;
  submittedOn: string;
  supersedesReceiptId: string | null;
  supersededByReceiptId: string | null;
  recordedBy: string;
  createdAt: string;
}

export interface TaxFilingReceiptListResult {
  legalEntityId: string;
  period: string | null;
  filingStatus: TaxFilingLifecycleState | null;
  receipts: TaxFilingReceiptListItem[];
}

export const taxFilingReceiptList = defineQuery({
  name: 'finance.tax_filing_receipt.list',
  input: zTaxFilingReceiptListInput,
  access: ALL,
  handler: async (ctx, input): Promise<TaxFilingReceiptListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const limit = input.limit ?? 50;

    let q = ctx.trx
      .selectFrom('ludy_finance.tax_filing_receipt as r')
      .innerJoin('ludy_kernel.file as f', (join) =>
        join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
      )
      .select([
        'r.id',
        'r.legal_entity_id',
        'r.period',
        'r.return_kind',
        'r.file_id',
        'r.file_sha256',
        'r.file_name',
        'r.content_type',
        'r.receipt_number',
        'r.submitted_on',
        'r.supersedes_receipt_id',
        'r.recorded_by',
        'r.created_at',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', legalEntityId)
      .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
      .where('f.created_by', 'is not', null)
      .where((eb) => eb('f.created_by', '=', eb.ref('r.recorded_by')))
      .where('f.original_deleted_at', 'is', null)
      .where(sql<boolean>`lower(f.sha256) = lower(r.file_sha256)`)
      .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${TAX_FILING_RECEIPT_MAX_BYTES}`)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('r.content_type', '=', 'application/pdf'),
            eb('f.content_type', '=', 'application/pdf'),
          ]),
          eb.and([
            eb('r.content_type', 'in', ['application/xml', 'text/xml']),
            eb('f.content_type', 'in', ['application/xml', 'text/xml']),
          ]),
        ]),
      )
      .where((eb) =>
        eb.or([
          eb('f.upload_entity_id', 'is', null),
          eb('f.upload_entity_id', '=', eb.ref('r.legal_entity_id')),
        ]),
      )
      .orderBy('r.created_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(limit);

    if (input.period) {
      q = q.where('r.period', '=', input.period);
    }
    if (input.returnKind) {
      q = q.where('r.return_kind', '=', input.returnKind);
    }

    const rows = await q.execute();
    const supersededBy = computeSupersededReceiptMap(
      rows.map((r) => ({ id: r.id, supersedesReceiptId: r.supersedes_receipt_id })),
    );

    let filingStatus: TaxFilingLifecycleState | null = null;
    if (input.period) {
      let hasFiledMark = false;
      if (isVatReturnPeriod(input.period) && (!input.returnKind || input.returnKind === 'vat_01_gtgt')) {
        const latestVat = await ctx.trx
          .selectFrom('ludy_finance.vat_return_filed')
          .select(['status'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('period', '=', input.period)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();
        hasFiledMark = latestVat?.status === 'filed';
      }
      filingStatus = resolveTaxFilingLifecycle({
        hasFiledMark,
        hasReceipt: rows.length > 0,
      });
    }

    return {
      legalEntityId,
      period: input.period ?? null,
      filingStatus,
      receipts: rows.map((r) => ({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        period: r.period,
        returnKind: r.return_kind,
        fileId: r.file_id,
        fileSha256: r.file_sha256,
        fileName: r.file_name,
        contentType: r.content_type,
        receiptNumber: r.receipt_number,
        submittedOn: r.submitted_on,
        supersedesReceiptId: r.supersedes_receipt_id,
        supersededByReceiptId: supersededBy.get(r.id) ?? null,
        recordedBy: r.recorded_by,
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const zTaxFilingReceiptMetaInput = z.object({
  receiptId: zId,
});
export type TaxFilingReceiptMetaInput = z.infer<typeof zTaxFilingReceiptMetaInput>;

export interface TaxFilingReceiptMeta {
  receiptId: string;
  legalEntityId: string;
  period: string;
  returnKind: TaxFilingReturnKind;
  fileId: string;
  fileName: string;
  contentType: TaxFilingReceiptContentType;
  sha256: string;
  storageKey: string;
  generation: string | null;
  sizeBytes: number;
}

export const taxFilingReceiptMeta = defineQuery({
  name: 'finance.tax_filing_receipt.meta',
  input: zTaxFilingReceiptMetaInput,
  access: ALL,
  handler: async (ctx, input): Promise<TaxFilingReceiptMeta> => {
    const receipt = await ctx.trx
      .selectFrom('ludy_finance.tax_filing_receipt')
      .select([
        'id',
        'legal_entity_id',
        'period',
        'return_kind',
        'file_id',
        'file_name',
        'content_type',
        'file_sha256',
        'recorded_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.receiptId)
      .executeTakeFirst();

    if (!receipt) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên nhận nộp thuế');
    }

    // Fail closed through the exact kernel.file.get gate (including sign-file access 404 parity)
    // and re-verify source/creator/entity/file-ID/SHA-256 binding so pre-existing restricted links never leak (#8257).
    const file = await readAccessibleOrgFile(ctx, receipt.file_id);
    if (file.id.toLowerCase() !== receipt.file_id.toLowerCase()) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp biên nhận nộp thuế');
    }
    if (
      !isAllowedReceiptFileSource(file.source) ||
      !file.created_by ||
      file.created_by.toLowerCase() !== receipt.recorded_by.toLowerCase()
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp gắn với biên nhận nộp thuế không thuộc phạm vi chứng từ hợp lệ');
    }
    if (file.upload_entity_id !== null && file.upload_entity_id !== receipt.legal_entity_id) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp biên nhận nộp thuế thuộc pháp nhân khác');
    }
    if (file.sha256.toLowerCase() !== receipt.file_sha256.toLowerCase()) {
      throw new DomainError('INVALID', 422, 'Mã băm SHA-256 của tệp biên nhận không khớp với bản lưu trữ');
    }
    if (!isCompatibleReceiptContentType(file.content_type, receipt.content_type)) {
      throw new DomainError('INVALID', 422, 'Định dạng tệp biên nhận chỉ hỗ trợ PDF hoặc XML và phải khớp với bản lưu trữ');
    }

    const sizeBytes = Number(file.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
      throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận không hợp lệ');
    }

    return {
      receiptId: receipt.id,
      legalEntityId: receipt.legal_entity_id,
      period: receipt.period,
      returnKind: receipt.return_kind,
      fileId: file.id,
      fileName: receipt.file_name,
      contentType: receipt.content_type,
      sha256: file.sha256.toLowerCase(),
      storageKey: file.storage_key,
      generation: file.generation,
      sizeBytes,
    };
  },
});

/**
 * Reads and verifies receipt bytes from BlobStore using SHA-256 (readVerified) and magic-byte validation.
 */
export async function readVerifiedTaxFilingReceipt(
  store: BlobStore,
  meta: TaxFilingReceiptMeta,
): Promise<Uint8Array> {
  if (meta.sizeBytes <= 0 || meta.sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
    throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận không hợp lệ');
  }
  const bytes = await readVerified(
    store,
    { key: meta.storageKey, generation: meta.generation, sha256: meta.sha256 },
    meta.sizeBytes,
  );
  if (!matchesReceiptMagicBytes(meta.contentType, bytes)) {
    throw new DomainError('INVALID', 422, 'Nội dung tệp biên nhận không khớp với định dạng PDF/XML đã khai báo');
  }
  return bytes;
}

export const zTaxFilingReceiptParseInput = z.object({
  fileId: zId,
  legalEntityId: zId.optional(),
});
export type TaxFilingReceiptParseInput = z.infer<typeof zTaxFilingReceiptParseInput>;

export interface TaxFilingReceiptParseTarget {
  legalEntityId: string;
  fileId: string;
  fileName: string;
  contentType: TaxFilingReceiptContentType;
  sha256: string;
  storageKey: string;
  generation: string | null;
  sizeBytes: number;
}

export interface TaxFilingReceiptParseResult {
  legalEntityId: string;
  fileId: string;
  fileSha256: string;
  fileName: string;
  contentType: TaxFilingReceiptContentType;
  parsed: GntReceiptParseResult;
}

// Read-only authorization and file-binding query for GNT tax receipt auto-parsing (Wave 7B-2A, #10904):
// enforces the exact same fail-closed RBAC (owner/admin or finance.vat.file on legalEntityId) + file
// access/source/creator/entity/size/MIME gate as finance.tax_filing_receipt.record without writing to the database.
export const taxFilingReceiptParseTarget = defineQuery({
  name: 'finance.tax_filing_receipt.parse',
  input: zTaxFilingReceiptParseInput,
  access: ALL,
  handler: async (ctx, input): Promise<TaxFilingReceiptParseTarget> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      const { rows } = await sql<{ entities: string[] | null }>`
        SELECT ludy_kernel.ctx_permission_entities('finance.vat.file') AS entities
      `.execute(ctx.trx);
      const entities = rows[0]?.entities ?? [];
      if (!entities.includes('*') && !entities.includes(legalEntityId)) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền đọc biên nhận nộp thuế cho pháp nhân này');
      }
    }

    const file = await readAccessibleOrgFile(ctx, input.fileId);
    if (file.id.toLowerCase() !== input.fileId.toLowerCase()) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp biên nhận trong kho lưu trữ');
    }
    if (!isAllowedReceiptFileSource(file.source)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được đọc tệp chứng từ đã tải lên trực tiếp làm biên nhận nộp thuế');
    }
    if (!file.created_by || file.created_by.toLowerCase() !== ctx.actor.userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người đã tải tệp lên mới được đọc biên nhận nộp thuế từ tệp này');
    }
    if (file.upload_entity_id !== null && file.upload_entity_id !== legalEntityId) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp đã tải lên thuộc pháp nhân khác với biên nhận nộp thuế');
    }
    const sizeBytes = Number(file.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
      throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận phải lớn hơn 0 và không vượt quá 10 MB');
    }
    if (!isAllowedReceiptContentType(file.content_type)) {
      throw new DomainError('INVALID', 422, 'Định dạng tệp biên nhận chỉ hỗ trợ PDF hoặc XML');
    }
    const fileName = (file.filename ?? 'gnt-receipt').trim().slice(0, 255) || 'gnt-receipt';

    return {
      legalEntityId,
      fileId: file.id,
      fileName,
      contentType: file.content_type,
      sha256: file.sha256.toLowerCase(),
      storageKey: file.storage_key,
      generation: file.generation,
      sizeBytes,
    };
  },
});

export interface ParseUploadedTaxFilingReceiptDeps {
  store: BlobStore;
  extract?: ExtractClient;
}

/**
 * Reads a verified uploaded PDF/XML tax receipt from BlobStore outside any DB transaction
 * and runs the deterministic GNT parser (XML or sandboxed PDF text) to prefill fields for human review.
 * Never persists or auto-saves any record.
 */
export async function parseUploadedTaxFilingReceipt(
  deps: ParseUploadedTaxFilingReceiptDeps,
  target: TaxFilingReceiptParseTarget,
): Promise<TaxFilingReceiptParseResult> {
  if (target.sizeBytes <= 0 || target.sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
    throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận không hợp lệ');
  }
  const bytes = await readVerified(
    deps.store,
    { key: target.storageKey, generation: target.generation, sha256: target.sha256 },
    target.sizeBytes,
  );
  if (!matchesReceiptMagicBytes(target.contentType, bytes)) {
    throw new DomainError('INVALID', 422, 'Nội dung tệp biên nhận không khớp với định dạng PDF/XML đã khai báo');
  }

  let parsed: GntReceiptParseResult;
  if (target.contentType === 'application/pdf') {
    if (!deps.extract) {
      throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Dịch vụ trích xuất PDF chưa sẵn sàng');
    }
    let pdfRead;
    try {
      pdfRead = await deps.extract.extract('pdf_text', bytes);
    } catch (error) {
      if (error instanceof ExtractServiceError) {
        throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Dịch vụ trích xuất PDF tạm thời không sẵn sàng');
      }
      throw error;
    }
    if (!pdfRead.ok) {
      throw new DomainError('INVALID', 422, pdfRead.message || 'Không thể đọc nội dung văn bản từ tệp PDF biên nhận');
    }
    parsed = parseGntReceiptPdfText(pdfRead.text);
  } else {
    if (bytes.byteLength > GNT_MAX_XML_BYTES) {
      throw new DomainError('INVALID', 422, 'Tệp XML biên nhận vượt quá giới hạn kích thước 2 MB');
    }
    const xmlText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    parsed = parseGntReceiptXml(xmlText);
  }

  return {
    legalEntityId: target.legalEntityId,
    fileId: target.fileId,
    fileSha256: target.sha256.toLowerCase(),
    fileName: target.fileName,
    contentType: target.contentType,
    parsed,
  };
}

export const taxFilingReceiptCommands = [taxFilingReceiptRecord] as const;
export const taxFilingReceiptQueries = [taxFilingReceiptList, taxFilingReceiptMeta, taxFilingReceiptParseTarget] as const;
