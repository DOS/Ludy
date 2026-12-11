// SPDX-License-Identifier: AGPL-3.0-only
// Tax Filing Receipt Archive commands and queries (Wave 64b, #7930; Refs #7891):
// - finance.tax_filing_receipt.record (R1 internal command, user-only with finance.vat.file permission,
//   verifies ludy_kernel.file SHA-256 and MIME/size allowlist, append-only)
// - finance.tax_filing_receipt.list (read-only query, per-entity/period receipts + 3-state filing lifecycle)
// - finance.tax_filing_receipt.meta (read-only query returning blob metadata for readVerified download)
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  readVerified,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  TAX_FILING_RECEIPT_CONTENT_TYPES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  TAX_FILING_RETURN_KINDS,
  computeSupersededReceiptMap,
  isAllowedReceiptContentType,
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

    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'sha256', 'content_type', 'size_bytes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fileId)
      .executeTakeFirst();

    if (!file) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp biên nhận trong kho lưu trữ');
    }
    if (file.sha256.toLowerCase() !== input.fileSha256) {
      throw new DomainError('INVALID', 422, 'Mã băm SHA-256 của tệp biên nhận không khớp với bản đã tải lên');
    }
    const sizeBytes = Number(file.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > TAX_FILING_RECEIPT_MAX_BYTES) {
      throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận phải lớn hơn 0 và không vượt quá 10 MB');
    }
    if (file.content_type && !isAllowedReceiptContentType(file.content_type)) {
      throw new DomainError('INVALID', 422, 'Định dạng tệp biên nhận chỉ hỗ trợ PDF hoặc XML');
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
        file_id: input.fileId,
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
      fileId: input.fileId,
      file_id: input.fileId,
      sha256: input.fileSha256,
      receiptNumber,
      legal_entity_id: legalEntityId,
    });

    return {
      receiptId: inserted.id,
      legalEntityId,
      period: input.period,
      returnKind: input.returnKind,
      fileId: input.fileId,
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
      .selectFrom('ludy_finance.tax_filing_receipt')
      .select([
        'id',
        'legal_entity_id',
        'period',
        'return_kind',
        'file_id',
        'file_sha256',
        'file_name',
        'content_type',
        'receipt_number',
        'submitted_on',
        'supersedes_receipt_id',
        'recorded_by',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit);

    if (input.period) {
      q = q.where('period', '=', input.period);
    }
    if (input.returnKind) {
      q = q.where('return_kind', '=', input.returnKind);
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
    const row = await ctx.trx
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
        'r.file_name',
        'r.content_type',
        'r.file_sha256',
        'f.storage_key',
        'f.generation',
        'f.size_bytes',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.id', '=', input.receiptId)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên nhận nộp thuế');
    }

    const sizeBytes = Number(row.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      throw new DomainError('INVALID', 422, 'Kích thước tệp biên nhận không hợp lệ');
    }

    return {
      receiptId: row.id,
      legalEntityId: row.legal_entity_id,
      period: row.period,
      returnKind: row.return_kind,
      fileId: row.file_id,
      fileName: row.file_name,
      contentType: row.content_type,
      sha256: row.file_sha256,
      storageKey: row.storage_key,
      generation: row.generation,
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

export const taxFilingReceiptCommands = [taxFilingReceiptRecord] as const;
export const taxFilingReceiptQueries = [taxFilingReceiptList, taxFilingReceiptMeta] as const;
