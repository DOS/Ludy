// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for HR Stage 8A (#5420, B1):
// 1. Post-trip expense reimbursement (`ludy_hr.business_trip_expense`) linked to Stage 6B `business_trip_request`
// 2. Sandboxed receipt/invoice OCR draft suggestions by `Ly` (`tainted: true`, manual entry works 100% with AI off)
// 3. Decimal-exact reimbursement approval & settlement via payroll (`expenseReimbursement`, non-taxable) or finance cash/bank voucher proposal
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zAccountCode, zId, zLocalDate } from './schemas.ts';

export const HR_TRIP_EXPENSE_CATEGORIES = [
  'transport',
  'lodging',
  'meal',
  'client_hospitality',
  'other',
] as const;
export type HrTripExpenseCategory = (typeof HR_TRIP_EXPENSE_CATEGORIES)[number];

export const HR_TRIP_EXPENSE_STATUSES = [
  'draft',
  'submitted',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type HrTripExpenseStatus = (typeof HR_TRIP_EXPENSE_STATUSES)[number];

export const HR_TRIP_EXPENSE_SETTLEMENT_MODES = ['payroll', 'voucher'] as const;
export type HrTripExpenseSettlementMode = (typeof HR_TRIP_EXPENSE_SETTLEMENT_MODES)[number];

export const HR_TRIP_EXPENSE_DUPLICATE_REASONS = ['invoice_tuple', 'receipt_sha256'] as const;
export type HrTripExpenseDuplicateReason = (typeof HR_TRIP_EXPENSE_DUPLICATE_REASONS)[number];

export const HR_RECEIPT_OCR_ALLOWED_MIMES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type HrReceiptOcrAllowedMime = (typeof HR_RECEIPT_OCR_ALLOWED_MIMES)[number];

export const HR_RECEIPT_OCR_FORMATS = ['pdf', 'png', 'jpeg', 'webp'] as const;
export type HrReceiptOcrFormat = (typeof HR_RECEIPT_OCR_FORMATS)[number];

export const HR_RECEIPT_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'no_text',
  'refused',
  'unavailable',
] as const;
export type HrReceiptAiReason = (typeof HR_RECEIPT_AI_REASONS)[number];

export const HR_RECEIPT_OCR_MAX_BYTES = 5 * 1024 * 1024;
export const HR_RECEIPT_OCR_MAX_BASE64_CHARS = Math.ceil(HR_RECEIPT_OCR_MAX_BYTES / 3) * 4 + 128;

export const zHrTripExpensePositiveMoney = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,2})?$/, 'positive decimal amount')
  .refine((v) => !/^0+(\.0+)?$/.test(v), 'amount must be greater than zero');

export const zHrReceiptAttachmentMeta = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.enum(HR_RECEIPT_OCR_ALLOWED_MIMES),
  sizeBytes: z.number().int().min(1).max(HR_RECEIPT_OCR_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type HrReceiptAttachmentMeta = z.infer<typeof zHrReceiptAttachmentMeta>;

export const zHrReceiptOcrAutofillInput = z.strictObject({
  tripRequestId: zId.optional(),
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(HR_RECEIPT_OCR_ALLOWED_MIMES),
  fileBase64: z.string().min(1).max(HR_RECEIPT_OCR_MAX_BASE64_CHARS),
});
export type HrReceiptOcrAutofillInput = z.infer<typeof zHrReceiptOcrAutofillInput>;

export const zHrReceiptOcrDraft = z.strictObject({
  format: z.enum(HR_RECEIPT_OCR_FORMATS),
  category: z.enum(HR_TRIP_EXPENSE_CATEGORIES),
  vendorName: z.string().min(1).max(200).nullable(),
  invoiceNumber: z.string().min(1).max(100).nullable(),
  expenseOn: zLocalDate.nullable(),
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).nullable(),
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
export type HrReceiptOcrDraft = z.infer<typeof zHrReceiptOcrDraft>;

export const zHrReceiptOcrAutofillResult = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['ok', 'no_embedded_text', 'ocr_unavailable']),
  receiptMeta: zHrReceiptAttachmentMeta,
  draft: zHrReceiptOcrDraft.nullable(),
  persistedRawImage: z.literal(false),
  tainted: z.literal(true),
  autoSaved: z.literal(false),
});
export type HrReceiptOcrAutofillResult = z.infer<typeof zHrReceiptOcrAutofillResult>;

export const zHrReceiptOcrAuthorizeInput = z.strictObject({
  tripRequestId: zId.optional(),
});
export type HrReceiptOcrAuthorizeInput = z.infer<typeof zHrReceiptOcrAuthorizeInput>;

export const zHrReceiptOcrAuthorizeResult = z.strictObject({
  authorized: z.literal(true),
  employeeName: z.string().nullable(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrReceiptOcrAuthorizeResult = z.infer<typeof zHrReceiptOcrAuthorizeResult>;

export const zHrReceiptOcrAuditInput = z.strictObject({
  format: z.enum(HR_RECEIPT_OCR_FORMATS),
  detectedFieldCount: z.number().int().min(0).max(5),
  aiReason: z.enum(HR_RECEIPT_AI_REASONS),
});
export type HrReceiptOcrAuditInput = z.infer<typeof zHrReceiptOcrAuditInput>;

export const zHrSelfTripExpenseSubmit = z.strictObject({
  tripRequestId: zId,
  category: z.enum(HR_TRIP_EXPENSE_CATEGORIES),
  expenseOn: zLocalDate,
  amount: zHrTripExpensePositiveMoney,
  vendorName: z.string().trim().min(1).max(200).optional(),
  invoiceNumber: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().min(1).max(1000).optional(),
  receipt: zHrReceiptAttachmentMeta.optional(),
  ocrSuggested: z.boolean().default(false),
  saveAsDraft: z.boolean().default(false),
});
export type HrSelfTripExpenseSubmit = z.input<typeof zHrSelfTripExpenseSubmit>;

export const zHrTripExpenseRef = z.strictObject({
  expenseId: zId,
});
export type HrTripExpenseRef = z.input<typeof zHrTripExpenseRef>;

export const zHrTripExpenseApprove = z.strictObject({
  expenseId: zId,
  settlementMode: z.enum(HR_TRIP_EXPENSE_SETTLEMENT_MODES).default('payroll'),
  settlementMonth: zHrMonth.optional(),
  voucherType: z.enum(['cash_payment', 'bank_debit']).optional(),
  voucherDate: zLocalDate.optional(),
  cashAccount: zAccountCode.optional(),
  expenseAccount: zAccountCode.optional(),
  note: z.string().trim().min(1).max(1000).optional(),
});
export type HrTripExpenseApprove = z.input<typeof zHrTripExpenseApprove>;

export const zHrTripExpenseReject = z.strictObject({
  expenseId: zId,
  note: z.string().trim().min(1).max(1000).optional(),
});
export type HrTripExpenseReject = z.input<typeof zHrTripExpenseReject>;

export const zHrTripExpenseView = z.object({
  id: zId,
  legalEntityId: zId,
  tripRequestId: zId,
  tripDestination: z.string().nullable(),
  tripStartOn: zLocalDate,
  tripEndOn: zLocalDate,
  tripEstimatedAllowance: z.string(),
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  category: z.enum(HR_TRIP_EXPENSE_CATEGORIES),
  expenseOn: zLocalDate,
  amount: z.string(),
  vendorName: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
  description: z.string().nullable(),
  receipt: zHrReceiptAttachmentMeta.nullable(),
  ocrSuggested: z.boolean(),
  status: z.enum(HR_TRIP_EXPENSE_STATUSES),
  settlementMode: z.enum(HR_TRIP_EXPENSE_SETTLEMENT_MODES).nullable(),
  settlementMonth: z.string().nullable(),
  payrollRunId: zId.nullable(),
  financeProposalId: zId.nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canSubmitDraft: z.boolean(),
  canCancel: z.boolean(),
  canApprove: z.boolean(),
  canReject: z.boolean(),
  duplicateWarning: z.boolean().default(false),
  duplicateMatchCount: z.number().int().min(0).default(0),
  duplicateReasons: z.array(z.enum(HR_TRIP_EXPENSE_DUPLICATE_REASONS)).default([]),
});
export type HrTripExpenseView = z.infer<typeof zHrTripExpenseView>;

export const zHrTripExpenseTotals = z.object({
  draftTotal: z.string(),
  submittedTotal: z.string(),
  approvedTotal: z.string(),
  rejectedTotal: z.string(),
});
export type HrTripExpenseTotals = z.infer<typeof zHrTripExpenseTotals>;

export const zHrApprovedTripOption = z.object({
  id: zId,
  destination: z.string().nullable(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  estimatedAllowance: z.string(),
  reimbursedApprovedTotal: z.string(),
});
export type HrApprovedTripOption = z.infer<typeof zHrApprovedTripOption>;

export const zHrSelfTripExpenseList = z.strictObject({
  tripRequestId: zId.optional(),
  status: z.enum(HR_TRIP_EXPENSE_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfTripExpenseList = z.input<typeof zHrSelfTripExpenseList>;

export const zHrSelfTripExpenseListResult = z.object({
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  approvedTrips: z.array(zHrApprovedTripOption),
  items: z.array(zHrTripExpenseView),
  totals: zHrTripExpenseTotals,
  lockedMonths: z.array(zHrMonth),
});
export type HrSelfTripExpenseListResult = z.infer<typeof zHrSelfTripExpenseListResult>;

export const zHrSelfTripExpenseDuplicateCheck = z.strictObject({
  expenseOn: zLocalDate,
  amount: zHrTripExpensePositiveMoney,
  invoiceNumber: z.string().trim().min(1).max(100).optional(),
  receiptSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type HrSelfTripExpenseDuplicateCheck = z.input<typeof zHrSelfTripExpenseDuplicateCheck>;

export const zHrSelfTripExpenseDuplicateCheckResult = z.object({
  duplicateWarning: z.boolean(),
  duplicateMatchCount: z.number().int().min(0),
  duplicateReasons: z.array(z.enum(HR_TRIP_EXPENSE_DUPLICATE_REASONS)),
});
export type HrSelfTripExpenseDuplicateCheckResult = z.infer<
  typeof zHrSelfTripExpenseDuplicateCheckResult
>;

export const zHrTripExpenseList = z.strictObject({
  legalEntityId: zId.optional(),
  tripRequestId: zId.optional(),
  status: z.enum(HR_TRIP_EXPENSE_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrTripExpenseList = z.input<typeof zHrTripExpenseList>;

export const zHrTripExpenseListResult = z.object({
  items: z.array(zHrTripExpenseView),
  totals: zHrTripExpenseTotals,
  lockedMonths: z.array(zHrMonth),
});
export type HrTripExpenseListResult = z.infer<typeof zHrTripExpenseListResult>;

export const zHrTripExpenseActionResult = z.object({
  expenseId: zId,
  status: z.enum(HR_TRIP_EXPENSE_STATUSES),
  settlementMode: z.enum(HR_TRIP_EXPENSE_SETTLEMENT_MODES).nullable().optional(),
  settlementMonth: z.string().nullable().optional(),
  payrollSynced: z.boolean().optional(),
  financeProposalId: zId.nullable().optional(),
  duplicateWarning: z.boolean().optional(),
  duplicateMatchCount: z.number().int().min(0).optional(),
  duplicateReasons: z.array(z.enum(HR_TRIP_EXPENSE_DUPLICATE_REASONS)).optional(),
});
export type HrTripExpenseActionResult = z.infer<typeof zHrTripExpenseActionResult>;
