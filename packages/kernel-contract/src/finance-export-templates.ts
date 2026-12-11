// SPDX-License-Identifier: AGPL-3.0-only
// Custom Excel export templates for Finance (Wave 66c, Refs #7990, #7895):
// canonical closed voucher field registry, built-in presets (MISA SME, Fast Accounting, Bravo),
// and org-scoped custom profiles stored in ludy_finance.export_template.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const EXPORT_TEMPLATE_VOUCHER_KINDS = ['purchase', 'sale', 'cash'] as const;
export type ExportTemplateVoucherKind = (typeof EXPORT_TEMPLATE_VOUCHER_KINDS)[number];

export const EXPORT_TEMPLATE_DATE_FORMATS = ['DD/MM/YYYY', 'YYYY-MM-DD'] as const;
export type ExportTemplateDateFormat = (typeof EXPORT_TEMPLATE_DATE_FORMATS)[number];

export const EXPORT_TEMPLATE_BUILTIN_IDS = ['misa_sme', 'fast_accounting', 'bravo'] as const;
export type ExportTemplateBuiltinId = (typeof EXPORT_TEMPLATE_BUILTIN_IDS)[number];

export const EXPORT_TEMPLATE_MAX_COLUMNS = 60;

// Closed canonical voucher field catalog covering PurchaseVoucher, SalesVoucher, and CashVoucher.
export const CANONICAL_VOUCHER_FIELD_KEYS = [
  'entryDate',
  'voucherNo',
  'description',
  'invoice.series',
  'invoice.number',
  'invoice.date',
  'party.name',
  'party.taxCode',
  'party.address',
  'personName',
  'line.lineNo',
  'line.description',
  'line.unit',
  'line.quantity',
  'line.unitPrice',
  'line.amount',
  'line.debitAccount',
  'line.creditAccount',
  'vat.code',
  'vat.otherRate',
  'vatAmount',
  'vatAccount',
  'static',
] as const;
export type CanonicalVoucherFieldKey = (typeof CANONICAL_VOUCHER_FIELD_KEYS)[number];

export const zExportTemplateColumn = z.object({
  header: z.string().trim().min(1).max(120),
  fieldKey: z.enum(CANONICAL_VOUCHER_FIELD_KEYS),
  staticValue: z.string().max(120).optional(),
});
export type ExportTemplateColumn = z.infer<typeof zExportTemplateColumn>;

export const zExportTemplateColumns = z.array(zExportTemplateColumn).min(1).max(EXPORT_TEMPLATE_MAX_COLUMNS);

// Excel forbids : \ / ? * [ ] in worksheet names and caps them at 31 characters.
const SHEET_NAME_FORBIDDEN = /[:\\/?*[\]]/;
export const zExportSheetName = z
  .string()
  .trim()
  .min(1)
  .max(31)
  .refine((value) => !SHEET_NAME_FORBIDDEN.test(value), 'Tên sheet không được chứa ký tự : \\ / ? * [ ]');

export const zExportTemplatePreset = z.object({
  id: z.enum(EXPORT_TEMPLATE_BUILTIN_IDS),
  name: z.string(),
  voucherKind: z.enum(EXPORT_TEMPLATE_VOUCHER_KINDS),
  sheetName: z.string(),
  dateFormat: z.enum(EXPORT_TEMPLATE_DATE_FORMATS),
  columns: z.array(zExportTemplateColumn),
});
export type ExportTemplatePreset = z.infer<typeof zExportTemplatePreset>;

export const zExportTemplate = z.object({
  id: zId,
  legalEntityId: zId,
  name: z.string(),
  voucherKind: z.enum(EXPORT_TEMPLATE_VOUCHER_KINDS),
  sheetName: z.string(),
  dateFormat: z.enum(EXPORT_TEMPLATE_DATE_FORMATS),
  columns: z.array(zExportTemplateColumn),
  updatedBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExportTemplate = z.infer<typeof zExportTemplate>;

export const zExportTemplateListInput = z.object({
  legalEntityId: zId.nullable().optional(),
  voucherKind: z.enum(EXPORT_TEMPLATE_VOUCHER_KINDS).optional(),
});
export type ExportTemplateListInput = z.infer<typeof zExportTemplateListInput>;

export const zExportTemplateListResult = z.object({
  presets: z.array(zExportTemplatePreset),
  templates: z.array(zExportTemplate),
});
export type ExportTemplateListResult = z.infer<typeof zExportTemplateListResult>;

export const zExportTemplateCreate = z.object({
  legalEntityId: zId.nullable().optional(),
  name: z.string().trim().min(1).max(120),
  voucherKind: z.enum(EXPORT_TEMPLATE_VOUCHER_KINDS),
  sheetName: zExportSheetName,
  dateFormat: z.enum(EXPORT_TEMPLATE_DATE_FORMATS),
  columns: zExportTemplateColumns,
});
export type ExportTemplateCreate = z.infer<typeof zExportTemplateCreate>;

export const zExportTemplateUpdate = z.object({
  id: zId,
  name: z.string().trim().min(1).max(120),
  voucherKind: z.enum(EXPORT_TEMPLATE_VOUCHER_KINDS),
  sheetName: zExportSheetName,
  dateFormat: z.enum(EXPORT_TEMPLATE_DATE_FORMATS),
  columns: zExportTemplateColumns,
});
export type ExportTemplateUpdate = z.infer<typeof zExportTemplateUpdate>;

export const zExportTemplateDelete = z.object({
  id: zId,
});
export type ExportTemplateDelete = z.infer<typeof zExportTemplateDelete>;
