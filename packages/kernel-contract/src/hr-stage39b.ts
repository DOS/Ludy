// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 39B (#10650, docs/plan/payroll.md section 39):
// Non-trip staff daily operating expenses and branch petty-cash reimbursement.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import {
  HR_RECEIPT_AI_REASONS,
  HR_RECEIPT_OCR_ALLOWED_MIMES,
  HR_RECEIPT_OCR_FORMATS,
  HR_RECEIPT_OCR_MAX_BASE64_CHARS,
  zHrReceiptAttachmentMeta,
} from './hr-stage8a.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_STAFF_EXPENSE_CATEGORY_VALUES = [
  'transport_grab',
  'delivery_courier',
  'stationery_supplies',
  'client_hospitality',
  'branch_petty_cash',
  'utilities_other',
] as const;
export type HrStaffExpenseCategoryValue = (typeof HR_STAFF_EXPENSE_CATEGORY_VALUES)[number];

export const HR_STAFF_EXPENSE_STATUS_VALUES = [
  'draft',
  'submitted',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type HrStaffExpenseStatusValue = (typeof HR_STAFF_EXPENSE_STATUS_VALUES)[number];

export const HR_STAFF_EXPENSE_SETTLEMENT_MODE_VALUES = [
  'payroll_reimbursement',
  'finance_voucher',
] as const;
export type HrStaffExpenseSettlementModeValue =
  (typeof HR_STAFF_EXPENSE_SETTLEMENT_MODE_VALUES)[number];

export const HR_STAFF_EXPENSE_DUPLICATE_REASONS = [
  'invoice_tuple',
  'receipt_sha256',
  'vendor_tuple',
] as const;
export type HrStaffExpenseDuplicateReason = (typeof HR_STAFF_EXPENSE_DUPLICATE_REASONS)[number];

export const HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND = '200000';
export const HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND = '2000000';

export const zHrStaffExpensePositiveMoney = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'positive decimal amount')
  .refine((v) => !/^0+(\.0+)?$/.test(v), 'amount must be greater than zero');

export const zHrStaffExpenseNonNegativeMoney = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'non-negative decimal amount');

export const zHrStaffExpensePolicyList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  includeInactive: z.boolean().default(false),
});
export type HrStaffExpensePolicyList = z.input<typeof zHrStaffExpensePolicyList>;

export const zHrStaffExpensePolicyView = z.object({
  id: zId.nullable(),
  legalEntityId: zId,
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  monthlySoftCapVnd: z.string().nullable(),
  branchManagerMaxApproveVnd: z.string(),
  vatInvoiceThresholdVnd: z.string(),
  requireReceipt: z.boolean(),
  active: z.boolean(),
  isDefault: z.boolean(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type HrStaffExpensePolicyView = z.infer<typeof zHrStaffExpensePolicyView>;

export const zHrStaffExpensePolicyListResult = z.object({
  legalEntityId: zId,
  usingDefaults: z.boolean(),
  items: z.array(zHrStaffExpensePolicyView),
});
export type HrStaffExpensePolicyListResult = z.infer<typeof zHrStaffExpensePolicyListResult>;

export const zHrStaffExpensePolicyUpsert = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.nullable().optional(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  monthlySoftCapVnd: zHrStaffExpensePositiveMoney.nullable().optional(),
  branchManagerMaxApproveVnd: zHrStaffExpensePositiveMoney.nullable().optional(),
  vatInvoiceThresholdVnd: zHrStaffExpenseNonNegativeMoney.default(
    HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  ),
  requireReceipt: z.boolean().default(false),
});
export type HrStaffExpensePolicyUpsert = z.input<typeof zHrStaffExpensePolicyUpsert>;

export const zHrStaffExpensePolicyRef = z.strictObject({
  policyId: zId,
});
export type HrStaffExpensePolicyRef = z.input<typeof zHrStaffExpensePolicyRef>;

export const zHrStaffExpensePolicyActionResult = z.object({
  policyId: zId,
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  workLocationId: zId.nullable(),
  active: z.boolean(),
});
export type HrStaffExpensePolicyActionResult = z.infer<typeof zHrStaffExpensePolicyActionResult>;

export const zHrStaffExpenseOcrAutofillInput = z.strictObject({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(HR_RECEIPT_OCR_ALLOWED_MIMES),
  fileBase64: z.string().min(1).max(HR_RECEIPT_OCR_MAX_BASE64_CHARS),
});
export type HrStaffExpenseOcrAutofillInput = z.infer<typeof zHrStaffExpenseOcrAutofillInput>;

export const zHrStaffExpenseOcrDraft = z.strictObject({
  format: z.enum(HR_RECEIPT_OCR_FORMATS),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  vendorName: z.string().min(1).max(200).nullable(),
  invoiceNumber: z.string().min(1).max(100).nullable(),
  expenseOn: zLocalDate.nullable(),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/).nullable(),
  description: z.string().min(1).max(300).nullable(),
  textDetected: z.boolean(),
  extractedChars: z.number().int().min(0),
  detectedFieldCount: z.number().int().min(0).max(5),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_RECEIPT_AI_REASONS),
  }),
  tainted: z.literal(true),
  draftKind: z.literal('proposal'),
  autoSaved: z.literal(false),
  autonomousDecision: z.literal('none'),
});
export type HrStaffExpenseOcrDraft = z.infer<typeof zHrStaffExpenseOcrDraft>;

export const zHrStaffExpenseOcrAutofillResult = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['ok', 'no_embedded_text', 'ocr_unavailable']),
  receiptMeta: zHrReceiptAttachmentMeta,
  draft: zHrStaffExpenseOcrDraft.nullable(),
  persistedRawImage: z.literal(false),
  tainted: z.literal(true),
  autoSaved: z.literal(false),
});
export type HrStaffExpenseOcrAutofillResult = z.infer<typeof zHrStaffExpenseOcrAutofillResult>;

export const zHrStaffExpenseOcrAuthorizeInput = z.strictObject({});
export type HrStaffExpenseOcrAuthorizeInput = z.infer<typeof zHrStaffExpenseOcrAuthorizeInput>;

export const zHrStaffExpenseOcrAuthorizeResult = z.strictObject({
  authorized: z.literal(true),
  employeeName: z.string().nullable(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrStaffExpenseOcrAuthorizeResult = z.infer<typeof zHrStaffExpenseOcrAuthorizeResult>;

export const zHrStaffExpenseOcrAuditInput = z.strictObject({
  format: z.enum(HR_RECEIPT_OCR_FORMATS),
  detectedFieldCount: z.number().int().min(0).max(5),
  aiReason: z.enum(HR_RECEIPT_AI_REASONS),
});
export type HrStaffExpenseOcrAuditInput = z.infer<typeof zHrStaffExpenseOcrAuditInput>;

export const zHrSelfStaffExpenseSubmit = z.strictObject({
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  expenseOn: zLocalDate,
  amount: zHrStaffExpensePositiveMoney,
  workLocationId: zId.nullable().optional(),
  vendorName: z.string().trim().min(1).max(200).optional(),
  invoiceNumber: z.string().trim().min(1).max(100).optional(),
  hasVatInvoice: z.boolean().default(false),
  description: z.string().trim().min(1).max(1000).optional(),
  receipt: zHrReceiptAttachmentMeta.optional(),
  ocrSuggested: z.boolean().default(false),
  saveAsDraft: z.boolean().default(false),
});
export type HrSelfStaffExpenseSubmit = z.input<typeof zHrSelfStaffExpenseSubmit>;

export const zHrSelfStaffExpenseUpdateDraft = z.strictObject({
  claimId: zId,
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES).optional(),
  expenseOn: zLocalDate.optional(),
  amount: zHrStaffExpensePositiveMoney.optional(),
  workLocationId: zId.nullable().optional(),
  vendorName: z.string().trim().min(1).max(200).nullable().optional(),
  invoiceNumber: z.string().trim().min(1).max(100).nullable().optional(),
  hasVatInvoice: z.boolean().optional(),
  description: z.string().trim().min(1).max(1000).nullable().optional(),
  receipt: zHrReceiptAttachmentMeta.nullable().optional(),
  ocrSuggested: z.boolean().optional(),
});
export type HrSelfStaffExpenseUpdateDraft = z.input<typeof zHrSelfStaffExpenseUpdateDraft>;

export const zHrStaffExpenseRef = z.strictObject({
  claimId: zId,
});
export type HrStaffExpenseRef = z.input<typeof zHrStaffExpenseRef>;

export const zHrStaffExpenseApprove = z.strictObject({
  claimId: zId,
  note: z.string().trim().min(1).max(1000).optional(),
});
export type HrStaffExpenseApprove = z.input<typeof zHrStaffExpenseApprove>;

export const zHrStaffExpenseReject = z.strictObject({
  claimId: zId,
  note: z.string().trim().min(1).max(1000).optional(),
});
export type HrStaffExpenseReject = z.input<typeof zHrStaffExpenseReject>;

export const zHrStaffExpenseWorkLocationOption = z.object({
  id: zId,
  code: z.string(),
  name: z.string(),
});
export type HrStaffExpenseWorkLocationOption = z.infer<typeof zHrStaffExpenseWorkLocationOption>;

export const zHrStaffExpenseView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable(),
  workLocationName: z.string().nullable(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES),
  expenseOn: zLocalDate,
  amount: z.string(),
  vendorName: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  hasVatInvoice: z.boolean(),
  description: z.string().nullable(),
  receipt: zHrReceiptAttachmentMeta.nullable(),
  ocrSuggested: z.boolean(),
  status: z.enum(HR_STAFF_EXPENSE_STATUS_VALUES),
  settlementMode: z.enum(HR_STAFF_EXPENSE_SETTLEMENT_MODE_VALUES).nullable(),
  settlementMonth: z.string().nullable(),
  payrollRunId: zId.nullable(),
  financeProposalId: zId.nullable(),
  settledAt: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canEditDraft: z.boolean(),
  canSubmitDraft: z.boolean(),
  canCancel: z.boolean(),
  canApprove: z.boolean(),
  canReject: z.boolean(),
  exceedsBranchCap: z.boolean(),
  branchCapVnd: z.string().nullable(),
  missingVatInvoiceWarning: z.boolean(),
  duplicateWarning: z.boolean().default(false),
  duplicateMatchCount: z.number().int().min(0).default(0),
  duplicateReasons: z.array(z.enum(HR_STAFF_EXPENSE_DUPLICATE_REASONS)).default([]),
});
export type HrStaffExpenseView = z.infer<typeof zHrStaffExpenseView>;

export const zHrStaffExpenseTotals = z.object({
  draftTotal: z.string(),
  submittedTotal: z.string(),
  approvedTotal: z.string(),
  rejectedTotal: z.string(),
});
export type HrStaffExpenseTotals = z.infer<typeof zHrStaffExpenseTotals>;

export const zHrSelfStaffExpenseList = z.strictObject({
  status: z.enum(HR_STAFF_EXPENSE_STATUS_VALUES).optional(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES).optional(),
  workLocationId: zId.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfStaffExpenseList = z.input<typeof zHrSelfStaffExpenseList>;

export const zHrSelfStaffExpenseListResult = z.object({
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  homeLocationId: zId.nullable(),
  workLocations: z.array(zHrStaffExpenseWorkLocationOption),
  policies: z.array(zHrStaffExpensePolicyView),
  items: z.array(zHrStaffExpenseView),
  totals: zHrStaffExpenseTotals,
});
export type HrSelfStaffExpenseListResult = z.infer<typeof zHrSelfStaffExpenseListResult>;

export const zHrSelfStaffExpenseDuplicateCheck = z.strictObject({
  expenseOn: zLocalDate,
  amount: zHrStaffExpensePositiveMoney,
  vendorName: z.string().trim().min(1).max(200).optional(),
  invoiceNumber: z.string().trim().min(1).max(100).optional(),
  receiptSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  excludeClaimId: zId.optional(),
});
export type HrSelfStaffExpenseDuplicateCheck = z.input<typeof zHrSelfStaffExpenseDuplicateCheck>;

export const zHrSelfStaffExpenseDuplicateCheckResult = z.object({
  duplicateWarning: z.boolean(),
  duplicateMatchCount: z.number().int().min(0),
  duplicateReasons: z.array(z.enum(HR_STAFF_EXPENSE_DUPLICATE_REASONS)),
});
export type HrSelfStaffExpenseDuplicateCheckResult = z.infer<
  typeof zHrSelfStaffExpenseDuplicateCheckResult
>;

export const zHrStaffExpenseList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES).optional(),
  status: z.enum(HR_STAFF_EXPENSE_STATUS_VALUES).optional(),
  month: zHrMonth.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrStaffExpenseList = z.input<typeof zHrStaffExpenseList>;

export const zHrStaffExpenseListResult = z.object({
  items: z.array(zHrStaffExpenseView),
  totals: zHrStaffExpenseTotals,
  scope: z.enum(['org', 'branch']),
  managedLocationIds: z.array(zId),
  canManagePolicies: z.boolean(),
});
export type HrStaffExpenseListResult = z.infer<typeof zHrStaffExpenseListResult>;

export const zHrStaffExpenseActionResult = z.object({
  claimId: zId,
  status: z.enum(HR_STAFF_EXPENSE_STATUS_VALUES),
  selfApproved: z.boolean().optional(),
  duplicateWarning: z.boolean().optional(),
  duplicateMatchCount: z.number().int().min(0).optional(),
  duplicateReasons: z.array(z.enum(HR_STAFF_EXPENSE_DUPLICATE_REASONS)).optional(),
});
export type HrStaffExpenseActionResult = z.infer<typeof zHrStaffExpenseActionResult>;

// ============================================================================
// Stage 39B Slice 2 (#10651): Payout Settlement, Formula-Safe XLSX, Ly Brief
// ============================================================================

export const HR_STAFF_EXPENSE_VOUCHER_TYPES = ['cash_payment', 'bank_debit'] as const;
export type HrStaffExpenseVoucherType = (typeof HR_STAFF_EXPENSE_VOUCHER_TYPES)[number];

export const zHrStaffExpenseSettlePayroll = z.strictObject({
  claimId: zId,
  settlementMonth: zHrMonth.optional(),
});
export type HrStaffExpenseSettlePayroll = z.input<typeof zHrStaffExpenseSettlePayroll>;

export const zHrStaffExpenseSettlePayrollResult = z.object({
  claimId: zId,
  status: z.literal('approved'),
  settlementMode: z.literal('payroll_reimbursement'),
  settlementMonth: zHrMonth,
  payrollRunId: zId.nullable(),
  settledAt: z.string(),
  payrollSynced: z.boolean(),
  skippedByManualOverride: z.boolean(),
});
export type HrStaffExpenseSettlePayrollResult = z.infer<typeof zHrStaffExpenseSettlePayrollResult>;

export const zHrStaffExpenseSettleVoucher = z.strictObject({
  claimId: zId,
  voucherType: z.enum(HR_STAFF_EXPENSE_VOUCHER_TYPES).default('bank_debit'),
  voucherDate: zLocalDate.optional(),
  cashAccount: z.string().trim().regex(/^[0-9]{3,8}$/, 'numeric account code').optional(),
  expenseAccount: z.string().trim().regex(/^[0-9]{3,8}$/, 'numeric account code').optional(),
});
export type HrStaffExpenseSettleVoucher = z.input<typeof zHrStaffExpenseSettleVoucher>;

export const zHrStaffExpenseSettleVoucherResult = z.object({
  claimId: zId,
  status: z.literal('approved'),
  settlementMode: z.literal('finance_voucher'),
  financeProposalId: zId,
  settledAt: z.string(),
  voucherType: z.enum(HR_STAFF_EXPENSE_VOUCHER_TYPES),
  cashAccount: z.string(),
  expenseAccount: z.string(),
});
export type HrStaffExpenseSettleVoucherResult = z.infer<typeof zHrStaffExpenseSettleVoucherResult>;

export const zHrStaffExpenseExportXlsxAsk = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  category: z.enum(HR_STAFF_EXPENSE_CATEGORY_VALUES).optional(),
  status: z.enum(HR_STAFF_EXPENSE_STATUS_VALUES).optional(),
  month: zHrMonth.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrStaffExpenseExportXlsxAsk = z.input<typeof zHrStaffExpenseExportXlsxAsk>;

export const zHrStaffExpenseExportXlsxResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  base64: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  claimCount: z.number().int().min(0),
  branchCount: z.number().int().min(0),
  categoryCount: z.number().int().min(0),
  totalApprovedVnd: z.string(),
});
export type HrStaffExpenseExportXlsxResult = z.infer<typeof zHrStaffExpenseExportXlsxResult>;

export const HR_STAFF_EXPENSE_CHECK_CODES = [
  'duplicate_receipt',
  'monthly_soft_cap_alert',
  'missing_vat_invoice',
] as const;
export type HrStaffExpenseCheckCode = (typeof HR_STAFF_EXPENSE_CHECK_CODES)[number];

export const zHrStaffExpenseDeterministicCheck = z.object({
  code: z.enum(HR_STAFF_EXPENSE_CHECK_CODES),
  severity: z.enum(['info', 'warn']),
  count: z.number().int().min(0),
  llmCost: z.literal(0),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrStaffExpenseDeterministicCheck = z.infer<typeof zHrStaffExpenseDeterministicCheck>;

export const HR_STAFF_EXPENSE_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
] as const;
export type HrStaffExpenseBriefAiReason = (typeof HR_STAFF_EXPENSE_BRIEF_AI_REASONS)[number];

export const zHrStaffExpenseBriefAsk = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  month: zHrMonth.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrStaffExpenseBriefAsk = z.input<typeof zHrStaffExpenseBriefAsk>;

export const zHrStaffExpenseBriefResult = z.object({
  legalEntityId: zId,
  month: zHrMonth,
  scope: z.enum(['org', 'branch']),
  checks: z.array(zHrStaffExpenseDeterministicCheck),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(HR_STAFF_EXPENSE_BRIEF_AI_REASONS),
  }),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrStaffExpenseBriefResult = z.infer<typeof zHrStaffExpenseBriefResult>;

export const zHrStaffExpenseBriefAiStatusAsk = z.strictObject({});
export type HrStaffExpenseBriefAiStatusAsk = z.input<typeof zHrStaffExpenseBriefAiStatusAsk>;

export const zHrStaffExpenseBriefAuditInput = z.strictObject({
  legalEntityId: zId,
  month: zHrMonth,
  scope: z.enum(['org', 'branch']),
  checkCount: z.number().int().min(0),
  aiReason: z.enum(HR_STAFF_EXPENSE_BRIEF_AI_REASONS),
});
export type HrStaffExpenseBriefAuditInput = z.infer<typeof zHrStaffExpenseBriefAuditInput>;
