// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for Stage 7D (#5381):
// 1. Two-step bulk employee Excel/CSV import (template, preview, commit) & selectable-column export
// 2. PDPL-safe offline CCCD/BHXH OCR autofill proposal (memory-only, no persistence, manual fallback)
import { z } from 'zod';
import {
  HR_STATUSES,
  zHrAccountNumber,
  zHrBankCode,
  zHrBirthDate,
  zHrEmployeeInitialEmployment,
  zHrIdentityNumber,
  zHrInsuranceNumber,
  zHrJobTitle,
  zHrTaxCode,
  zHrWorkPermitNumber,
} from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_BULK_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const HR_BULK_IMPORT_MAX_ROWS = 500;
export const HR_BULK_EXPORT_MAX_ROWS = 5000;
export const HR_BULK_IMPORT_MAX_CSV_CHARS = 5 * 1024 * 1024;
export const HR_ID_OCR_MAX_BYTES = 5 * 1024 * 1024;
export const HR_ID_OCR_MAX_BASE64_CHARS = Math.ceil(HR_ID_OCR_MAX_BYTES / 3) * 4 + 128;

export const HR_BULK_FILE_FORMATS = ['xlsx', 'csv'] as const;
export type HrBulkFileFormat = (typeof HR_BULK_FILE_FORMATS)[number];

export const HR_ID_OCR_ALLOWED_MIMES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type HrIdOcrAllowedMime = (typeof HR_ID_OCR_ALLOWED_MIMES)[number];

export const HR_EMPLOYEE_EXPORT_COLUMNS = [
  'displayName',
  'status',
  'legalEntityName',
  'departmentName',
  'jobTitle',
  'hireDate',
  'endedOn',
  'contractType',
  'payBasis',
  'region',
  'baseWage',
  'hourlyRate',
  'pieceRate',
  'identityNumber',
  'taxCode',
  'insuranceNumber',
  'bankCode',
  'accountNumber',
  'birthDate',
  'address',
  'memberEmail',
] as const;
export type HrEmployeeExportColumn = (typeof HR_EMPLOYEE_EXPORT_COLUMNS)[number];

export const HR_EMPLOYEE_WAGE_COLUMNS: readonly HrEmployeeExportColumn[] = [
  'baseWage',
  'hourlyRate',
  'pieceRate',
] as const;

export const HR_EMPLOYEE_SENSITIVE_ID_COLUMNS: readonly HrEmployeeExportColumn[] = [
  'identityNumber',
  'taxCode',
  'insuranceNumber',
  'accountNumber',
  'birthDate',
  'address',
] as const;

export const HR_EMPLOYEE_DEFAULT_EXPORT_COLUMNS: readonly HrEmployeeExportColumn[] = [
  'displayName',
  'status',
  'legalEntityName',
  'departmentName',
  'jobTitle',
  'hireDate',
  'contractType',
  'payBasis',
  'region',
] as const;

export const zHrBulkTemplateAsk = z.strictObject({
  format: z.enum(HR_BULK_FILE_FORMATS).default('xlsx'),
});
export type HrBulkTemplateAsk = z.input<typeof zHrBulkTemplateAsk>;

export const zHrBulkFileExportResult = z.strictObject({
  fileName: z.string().min(1).max(200),
  mimeType: z.string().min(1).max(160),
  contentBase64: z.string().min(1).max(12 * 1024 * 1024),
  rowCount: z.number().int().min(0),
  exportedCount: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).optional(),
  truncated: z.boolean().default(false),
  columns: z.array(z.string().min(1).max(80)).min(1).max(40),
  redactedSensitiveColumns: z.array(z.enum(HR_EMPLOYEE_EXPORT_COLUMNS)).max(HR_EMPLOYEE_EXPORT_COLUMNS.length).default([]),
});
export type HrBulkFileExportResult = z.infer<typeof zHrBulkFileExportResult>;

const optCell = (maxLen: number) => z.string().max(maxLen).optional();

export const zHrBulkImportSourceRow = z.strictObject({
  rowNumber: z.number().int().min(1).max(HR_BULK_IMPORT_MAX_ROWS + 50).optional(),
  displayName: optCell(300),
  legalEntity: optCell(200),
  department: optCell(200),
  jobTitle: optCell(200),
  memberEmail: optCell(254),
  birthDate: optCell(40),
  address: optCell(600),
  identityNumber: optCell(60),
  taxCode: optCell(40),
  insuranceNumber: optCell(40),
  bankCode: optCell(30),
  accountNumber: optCell(60),
  contractType: optCell(40),
  contractForm: optCell(40),
  effectiveFrom: optCell(40),
  termMonths: z.union([z.number().int().min(1).max(360), z.string().max(20)]).optional(),
  contractEndOn: optCell(40),
  region: optCell(20),
  payFunction: optCell(40),
  payBasis: optCell(40),
  baseWage: optCell(40),
  hourlyRate: optCell(40),
  pieceRate: optCell(40),
  scheduledHoursPerDay: optCell(20),
  taxResident: z.union([z.boolean(), z.string().max(20)]).optional(),
  isForeign: z.union([z.boolean(), z.string().max(20)]).optional(),
  workPermitExempt: z.union([z.boolean(), z.string().max(20)]).optional(),
  workPermitNumber: optCell(60),
  workPermitExpiresOn: optCell(40),
});
export type HrBulkImportSourceRow = z.infer<typeof zHrBulkImportSourceRow>;

export const zHrBulkImportPreviewInput = z
  .strictObject({
    fileType: z.enum(HR_BULK_FILE_FORMATS),
    fileName: z.string().trim().min(1).max(200).optional(),
    byteLength: z.number().int().min(1).max(HR_BULK_IMPORT_MAX_BYTES).optional(),
    csvText: z.string().max(HR_BULK_IMPORT_MAX_CSV_CHARS).optional(),
    rows: z.array(zHrBulkImportSourceRow).max(HR_BULK_IMPORT_MAX_ROWS).optional(),
    defaultLegalEntityId: zId.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.fileType === 'csv') {
      if (value.csvText === undefined || value.csvText.trim().length === 0) {
        ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText is required for CSV import preview' });
      }
      if (value.rows !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['rows'], message: 'rows must not be passed together with csvText' });
      }
    } else {
      if (value.rows === undefined) {
        ctx.addIssue({ code: 'custom', path: ['rows'], message: 'rows parsed client-side are required for XLSX import preview' });
      }
      if (value.csvText !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText must not be passed for XLSX import preview' });
      }
    }
  });
export type HrBulkImportPreviewInput = z.infer<typeof zHrBulkImportPreviewInput>;

export const zHrBulkImportRowError = z.strictObject({
  rowNumber: z.number().int().min(1),
  field: z.string().min(1).max(60),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(300),
});
export type HrBulkImportRowError = z.infer<typeof zHrBulkImportRowError>;

export const zHrBulkCommitRow = z.strictObject({
  rowNumber: z.number().int().min(1).max(HR_BULK_IMPORT_MAX_ROWS + 50),
  displayName: z.string().trim().min(1).max(200),
  legalEntityId: zId,
  departmentId: zId.optional(),
  jobTitle: zHrJobTitle.optional(),
  linkUserId: zId.optional(),
  address: z.string().trim().min(1).max(500).optional(),
  identityNumber: zHrIdentityNumber.optional(),
  accountNumber: zHrAccountNumber.optional(),
  bankCode: zHrBankCode.optional(),
  birthDate: zHrBirthDate.optional(),
  taxCode: zHrTaxCode.optional(),
  insuranceNumber: zHrInsuranceNumber.optional(),
  isForeign: z.boolean().default(false),
  workPermitExempt: z.boolean().default(false),
  workPermitNumber: zHrWorkPermitNumber.optional(),
  workPermitExpiresOn: zLocalDate.optional(),
  employment: zHrEmployeeInitialEmployment,
});
export type HrBulkCommitRow = z.infer<typeof zHrBulkCommitRow>;

export const zHrBulkPreviewDisplayRow = z.strictObject({
  rowNumber: z.number().int().min(1),
  valid: z.boolean(),
  displayName: z.string().max(200),
  legalEntityName: z.string().max(200).nullable(),
  departmentName: z.string().max(200).nullable(),
  jobTitle: z.string().max(160).nullable(),
  contractType: z.string().max(30).nullable(),
  effectiveFrom: z.string().max(20).nullable(),
  payBasis: z.string().max(30).nullable(),
  baseWage: z.string().max(40).nullable(),
  identityMasked: z.string().max(40).nullable(),
  linkedMemberEmail: z.string().max(254).nullable(),
  errors: z.array(zHrBulkImportRowError),
});
export type HrBulkPreviewDisplayRow = z.infer<typeof zHrBulkPreviewDisplayRow>;

export const zHrBulkImportPreviewResult = z.strictObject({
  totalRows: z.number().int().min(0).max(HR_BULK_IMPORT_MAX_ROWS),
  validCount: z.number().int().min(0).max(HR_BULK_IMPORT_MAX_ROWS),
  errorCount: z.number().int().min(0).max(HR_BULK_IMPORT_MAX_ROWS),
  errors: z.array(zHrBulkImportRowError),
  previewRows: z.array(zHrBulkPreviewDisplayRow).max(HR_BULK_IMPORT_MAX_ROWS),
  commitRows: z.array(zHrBulkCommitRow).max(HR_BULK_IMPORT_MAX_ROWS),
});
export type HrBulkImportPreviewResult = z.infer<typeof zHrBulkImportPreviewResult>;

export const zHrBulkImportCommitInput = z.strictObject({
  rows: z.array(zHrBulkCommitRow).min(1).max(HR_BULK_IMPORT_MAX_ROWS),
});
export type HrBulkImportCommitInput = z.infer<typeof zHrBulkImportCommitInput>;

export const zHrBulkImportCommitResult = z.strictObject({
  importedCount: z.number().int().min(1).max(HR_BULK_IMPORT_MAX_ROWS),
  employeeIds: z.array(zId).min(1).max(HR_BULK_IMPORT_MAX_ROWS),
  employmentIds: z.array(zId).min(1).max(HR_BULK_IMPORT_MAX_ROWS),
  linkedMemberCount: z.number().int().min(0).max(HR_BULK_IMPORT_MAX_ROWS),
});
export type HrBulkImportCommitResult = z.infer<typeof zHrBulkImportCommitResult>;

export const zHrBulkExportInput = z.strictObject({
  format: z.enum(HR_BULK_FILE_FORMATS).default('xlsx'),
  legalEntityId: zId.optional(),
  status: z.enum(HR_STATUSES).optional(),
  columns: z.array(z.enum(HR_EMPLOYEE_EXPORT_COLUMNS)).min(1).max(HR_EMPLOYEE_EXPORT_COLUMNS.length),
});
export type HrBulkExportInput = z.input<typeof zHrBulkExportInput>;

export const zHrBulkMemberEmail = z.string().email();

export const zHrOcrAuthorizeAsk = z.strictObject({});

export const zHrOcrAuditInput = z.strictObject({
  docKind: z.enum(['cccd', 'bhxh', 'unknown']),
  format: z.enum(['pdf', 'png', 'jpeg', 'webp']),
  detectedFieldCount: z.number().int().min(0).max(5),
});
export type HrOcrAuditInput = z.infer<typeof zHrOcrAuditInput>;

export const zHrIdOcrAutofillInput = z.strictObject({
  mimeType: z.enum(HR_ID_OCR_ALLOWED_MIMES),
  fileBase64: z.string().min(1).max(HR_ID_OCR_MAX_BASE64_CHARS),
  fileName: z.string().trim().min(1).max(200).optional(),
});
export type HrIdOcrAutofillInput = z.infer<typeof zHrIdOcrAutofillInput>;

export const zHrIdOcrProposalDraft = z.strictObject({
  documentKind: z.enum(['cccd', 'bhxh', 'unknown']),
  format: z.enum(['pdf', 'png', 'jpeg', 'webp']),
  displayName: z.string().min(1).max(200).nullable(),
  idNumber: z.string().regex(/^\d{9}$|^\d{12}$/).nullable(),
  birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  address: z.string().min(1).max(300).nullable(),
  socialInsuranceNo: z.string().regex(/^\d{10}$/).nullable(),
  textDetected: z.boolean(),
  extractedChars: z.number().int().min(0),
  detectedFieldCount: z.number().int().min(0).max(5),
  tainted: z.literal(true),
  draftKind: z.literal('proposal'),
  autoSaved: z.literal(false),
  autonomousDecision: z.literal('none'),
});
export type HrIdOcrProposalDraftContract = z.infer<typeof zHrIdOcrProposalDraft>;

export const zHrIdOcrAutofillResult = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['ok', 'ocr_unavailable', 'no_embedded_text', 'invalid_document']).optional(),
  draft: zHrIdOcrProposalDraft.nullable(),
  persistedRawImage: z.literal(false),
  tainted: z.literal(true),
  autoSaved: z.literal(false),
});
export type HrIdOcrAutofillResult = z.infer<typeof zHrIdOcrAutofillResult>;
