// SPDX-License-Identifier: AGPL-3.0-only
// Standalone TK 141 Employee Advances & Multi-line Expense Claims contracts (#10102, Wave 5C-B1; Refs #10099).
// Zero ludy_hr dependency: employee/founder identity is ludy_kernel.party only.
import { z } from 'zod';
import { zAccountCode, zBaseCurrency, zCostObjectTag, zId, zLocalDate, zMoney } from './schemas.ts';

export const ADVANCE_REQUEST_COMMAND = 'finance.advance_request.approve';
export const ADVANCE_REQUEST_KIND = 'finance.advance_request';
export const ADVANCE_REFUND_COMMAND = 'finance.advance_request.refund_approve';
export const ADVANCE_REFUND_KIND = 'finance.advance_refund';
export const EXPENSE_CLAIM_COMMAND = 'finance.expense_claim.approve';
export const EXPENSE_CLAIM_KIND = 'finance.expense_claim';

export const EMPLOYEE_ADVANCE_LINE_MAX = 50;
export const EMPLOYEE_ADVANCE_LIST_MAX = 200;

export const zEmployeeAdvanceStatus = z.enum([
  'draft',
  'pending_approval',
  'disbursed',
  'partially_settled',
  'settled',
  'cancelled',
]);
export type EmployeeAdvanceStatusContract = z.infer<typeof zEmployeeAdvanceStatus>;

export const zExpenseClaimKind = z.enum(['advance_settlement', 'direct_reimbursement']);
export type ExpenseClaimKindContract = z.infer<typeof zExpenseClaimKind>;

export const zExpenseClaimDeltaMode = z.enum(['none', 'keep_open', 'refund_now', 'payout_now']);
export type ExpenseClaimDeltaModeContract = z.infer<typeof zExpenseClaimDeltaMode>;

export const zExpenseClaimStatus = z.enum(['draft', 'pending_approval', 'approved', 'rejected', 'cancelled']);
export type ExpenseClaimStatusContract = z.infer<typeof zExpenseClaimStatus>;

export const zExpenseClaimLinePaymentMethod = z.enum(['cash', 'bank']);
export type ExpenseClaimLinePaymentMethodContract = z.infer<typeof zExpenseClaimLinePaymentMethod>;

export const zEmployeeAdvanceLyFlagCode = z.enum([
  'non_cash_vat_risk_5m',
  'missing_vat_invoice',
  'overdue_advance_141',
]);
export type EmployeeAdvanceLyFlagCode = z.infer<typeof zEmployeeAdvanceLyFlagCode>;

// Strictly PII-free deterministic flags computed with AI off (#1210).
export const zEmployeeAdvanceLyFlag = z.strictObject({
  code: zEmployeeAdvanceLyFlagCode,
  severity: z.enum(['warning', 'blocker']),
  lineNos: z.array(z.number().int().min(1).max(EMPLOYEE_ADVANCE_LINE_MAX)).max(EMPLOYEE_ADVANCE_LINE_MAX).optional(),
  count: z.number().int().min(0).optional(),
  threshold: zMoney.optional(),
  daysOverdue: z.number().int().min(0).optional(),
});
export type EmployeeAdvanceLyFlag = z.infer<typeof zEmployeeAdvanceLyFlag>;

const noControl = (s: string) => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
};

const zPositiveDecimal = zMoney.refine((v) => !v.startsWith('-') && /[1-9]/.test(v), 'must be > 0');
const zNonNegativeDecimal = zMoney.refine((v) => !v.startsWith('-'), 'must be >= 0');

// ---------------------------------------------------------------------------
// Employee Advance Request (TK 141)
// ---------------------------------------------------------------------------

export const zAdvanceRequestCreateInput = z.strictObject({
  partyId: zId,
  advanceDate: zLocalDate,
  dueDate: zLocalDate.nullable().optional(),
  amount: zPositiveDecimal,
  payoutAccount: zAccountCode,
  purpose: z.string().trim().min(1).max(500).refine(noControl, 'no control characters'),
  legalEntityId: zId.optional(),
});
export type AdvanceRequestCreateInput = z.infer<typeof zAdvanceRequestCreateInput>;

export const zAdvanceRequestPrepareInput = z.strictObject({
  advanceId: zId,
});
export type AdvanceRequestPrepareInput = z.infer<typeof zAdvanceRequestPrepareInput>;

export const zAdvanceRequestProposalPayload = z.strictObject({
  advanceId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  date: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zPositiveDecimal,
  total: zPositiveDecimal,
  currency: zBaseCurrency,
  payoutAccount: zAccountCode,
  purpose: z.string().min(1).max(500),
  regime: z.string().min(1).max(40).optional(),
  chartVersion: z.string().min(1).max(40).optional(),
});
export type AdvanceRequestProposalPayload = z.infer<typeof zAdvanceRequestProposalPayload>;

export const zAdvanceRequestApproveInput = z.strictObject({
  payload: zAdvanceRequestProposalPayload,
  acceptFailedChecks: z.boolean().default(false),
});
export type AdvanceRequestApproveInput = z.infer<typeof zAdvanceRequestApproveInput>;

export const zAdvanceRequestCancelInput = z.strictObject({
  advanceId: zId,
});
export type AdvanceRequestCancelInput = z.infer<typeof zAdvanceRequestCancelInput>;

export const zAdvanceRequestListInput = z.strictObject({
  legalEntityId: zId.optional(),
  partyId: zId.optional(),
  status: zEmployeeAdvanceStatus.optional(),
  limit: z.number().int().min(1).max(EMPLOYEE_ADVANCE_LIST_MAX).optional(),
});
export type AdvanceRequestListInput = z.infer<typeof zAdvanceRequestListInput>;

export const zAdvanceRequestGetInput = z.strictObject({
  advanceId: zId,
});
export type AdvanceRequestGetInput = z.infer<typeof zAdvanceRequestGetInput>;

export const zEmployeeAdvanceView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  advanceDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zMoney,
  settledAmount: zMoney,
  remainingAmount: zMoney,
  currency: zBaseCurrency,
  payoutAccount: zAccountCode,
  purpose: z.string().max(500),
  status: zEmployeeAdvanceStatus,
  proposalId: zId.nullable(),
  payoutVoucherId: zId.nullable(),
  payoutJournalEntryId: zId.nullable(),
  isOverdue: z.boolean(),
  lyFlags: z.array(zEmployeeAdvanceLyFlag),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EmployeeAdvanceView = z.infer<typeof zEmployeeAdvanceView>;

export const zAdvanceRequestListResult = z.strictObject({
  legalEntityId: zId,
  items: z.array(zEmployeeAdvanceView),
});
export type AdvanceRequestListResult = z.infer<typeof zAdvanceRequestListResult>;

export const zAdvanceRequestApproveResult = z.strictObject({
  advance: zEmployeeAdvanceView,
  voucherId: zId,
  journalEntryId: zId,
  voucherCode: z.string(),
});
export type AdvanceRequestApproveResult = z.infer<typeof zAdvanceRequestApproveResult>;

// ---------------------------------------------------------------------------
// Employee Advance Cash Refund (TK 141 return-only, #11438)
// ---------------------------------------------------------------------------

export const zAdvanceRefundPrepareInput = z.strictObject({
  advanceId: zId,
  refundDate: zLocalDate,
  amount: zPositiveDecimal,
  receiptAccount: zAccountCode,
  note: z.string().trim().min(1).max(300).refine(noControl, 'no control characters').optional(),
});
export type AdvanceRefundPrepareInput = z.infer<typeof zAdvanceRefundPrepareInput>;

export const zAdvanceRefundProposalPayload = z.strictObject({
  advanceId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  date: zLocalDate,
  amount: zPositiveDecimal,
  total: zPositiveDecimal,
  currency: zBaseCurrency,
  receiptAccount: zAccountCode,
  note: z.string().min(1).max(300),
  regime: z.string().min(1).max(40).optional(),
  chartVersion: z.string().min(1).max(40).optional(),
});
export type AdvanceRefundProposalPayload = z.infer<typeof zAdvanceRefundProposalPayload>;

export const zAdvanceRefundApproveInput = z.strictObject({
  payload: zAdvanceRefundProposalPayload,
  acceptFailedChecks: z.boolean().default(false),
});
export type AdvanceRefundApproveInput = z.infer<typeof zAdvanceRefundApproveInput>;

export const zAdvanceRefundApproveResult = z.strictObject({
  advance: zEmployeeAdvanceView,
  voucherId: zId,
  journalEntryId: zId,
  voucherCode: z.string(),
});
export type AdvanceRefundApproveResult = z.infer<typeof zAdvanceRefundApproveResult>;

// ---------------------------------------------------------------------------
// Expense Claim / Advance Settlement & Direct Reimbursement
// ---------------------------------------------------------------------------

export const zExpenseClaimLineInput = z.strictObject({
  expenseDate: zLocalDate,
  description: z.string().trim().min(1).max(500).refine(noControl, 'no control characters'),
  expenseAccount: zAccountCode,
  amountNet: zNonNegativeDecimal,
  vatAmount: zNonNegativeDecimal.default('0'),
  vatDeductible: z.boolean().default(true),
  paymentMethod: zExpenseClaimLinePaymentMethod,
  vendorName: z.string().trim().max(300).refine(noControl, 'no control characters').nullable().optional(),
  vendorTaxCode: z.string().trim().max(32).refine(noControl, 'no control characters').nullable().optional(),
  invoiceSeries: z.string().trim().max(40).refine(noControl, 'no control characters').nullable().optional(),
  invoiceNumber: z.string().trim().max(80).refine(noControl, 'no control characters').nullable().optional(),
  invoiceDate: zLocalDate.nullable().optional(),
  purchaseDocumentId: zId.nullable().optional(),
  receiptFileId: zId.nullable().optional(),
  costObject: zCostObjectTag.nullable().optional(),
});
export type ExpenseClaimLineInput = z.infer<typeof zExpenseClaimLineInput>;

export const zExpenseClaimCreateInput = z.strictObject({
  partyId: zId,
  kind: zExpenseClaimKind,
  advanceId: zId.nullable().optional(),
  claimDate: zLocalDate,
  title: z.string().trim().min(1).max(300).refine(noControl, 'no control characters'),
  deltaMode: zExpenseClaimDeltaMode.optional(),
  payoutAccount: zAccountCode.nullable().optional(),
  lines: z.array(zExpenseClaimLineInput).min(1).max(EMPLOYEE_ADVANCE_LINE_MAX),
  legalEntityId: zId.optional(),
});
export type ExpenseClaimCreateInput = z.infer<typeof zExpenseClaimCreateInput>;

export const zExpenseClaimPrepareInput = z.strictObject({
  claimId: zId,
  acknowledgeNonCashVatRisk: z.boolean().default(false),
});
export type ExpenseClaimPrepareInput = z.infer<typeof zExpenseClaimPrepareInput>;

export const zExpenseClaimProposalPayload = z.strictObject({
  claimId: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().min(1).max(300),
  kind: zExpenseClaimKind,
  advanceId: zId.nullable(),
  date: zLocalDate,
  title: z.string().min(1).max(300),
  totalNet: zNonNegativeDecimal,
  totalVat: zNonNegativeDecimal,
  totalAmount: zPositiveDecimal,
  total: zPositiveDecimal,
  deltaAmount: zMoney,
  deltaMode: zExpenseClaimDeltaMode,
  payoutAccount: zAccountCode.nullable(),
  hasVatNonCashRisk: z.boolean(),
  hasMissingInvoice: z.boolean(),
  acknowledgeNonCashVatRisk: z.boolean(),
  lyFlags: z.array(zEmployeeAdvanceLyFlag),
  lineCount: z.number().int().min(1).max(EMPLOYEE_ADVANCE_LINE_MAX),
  linesDigest: z.string().regex(/^[0-9a-f]{64}$/),
  regime: z.string().min(1).max(40).optional(),
  chartVersion: z.string().min(1).max(40).optional(),
});
export type ExpenseClaimProposalPayload = z.infer<typeof zExpenseClaimProposalPayload>;

export const zExpenseClaimApproveInput = z.strictObject({
  payload: zExpenseClaimProposalPayload,
  acceptFailedChecks: z.boolean().default(false),
});
export type ExpenseClaimApproveInput = z.infer<typeof zExpenseClaimApproveInput>;

export const zExpenseClaimCancelInput = z.strictObject({
  claimId: zId,
});
export type ExpenseClaimCancelInput = z.infer<typeof zExpenseClaimCancelInput>;

export const zExpenseClaimListInput = z.strictObject({
  legalEntityId: zId.optional(),
  partyId: zId.optional(),
  advanceId: zId.optional(),
  kind: zExpenseClaimKind.optional(),
  status: zExpenseClaimStatus.optional(),
  limit: z.number().int().min(1).max(EMPLOYEE_ADVANCE_LIST_MAX).optional(),
});
export type ExpenseClaimListInput = z.infer<typeof zExpenseClaimListInput>;

export const zExpenseClaimGetInput = z.strictObject({
  claimId: zId,
});
export type ExpenseClaimGetInput = z.infer<typeof zExpenseClaimGetInput>;

export const zExpenseClaimLineView = z.strictObject({
  id: zId,
  claimId: zId,
  lineNo: z.number().int().min(1).max(EMPLOYEE_ADVANCE_LINE_MAX),
  expenseDate: zLocalDate,
  description: z.string().max(500),
  expenseAccount: zAccountCode,
  amountNet: zMoney,
  vatAmount: zMoney,
  vatDeductible: z.boolean(),
  total: zMoney,
  paymentMethod: zExpenseClaimLinePaymentMethod,
  vendorName: z.string().max(300).nullable(),
  vendorTaxCode: z.string().max(32).nullable(),
  invoiceSeries: z.string().max(40).nullable(),
  invoiceNumber: z.string().max(80).nullable(),
  invoiceDate: zLocalDate.nullable(),
  purchaseDocumentId: zId.nullable(),
  receiptFileId: zId.nullable(),
  vatNonCashRisk: z.boolean(),
  missingVatInvoice: z.boolean(),
  costObject: zCostObjectTag.nullable().optional(),
});
export type ExpenseClaimLineView = z.infer<typeof zExpenseClaimLineView>;

export const zExpenseClaimView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  kind: zExpenseClaimKind,
  advanceId: zId.nullable(),
  claimDate: zLocalDate,
  title: z.string().max(300),
  totalNet: zMoney,
  totalVat: zMoney,
  totalAmount: zMoney,
  deltaAmount: zMoney,
  deltaMode: zExpenseClaimDeltaMode,
  payoutAccount: zAccountCode.nullable(),
  hasVatNonCashRisk: z.boolean(),
  hasMissingInvoice: z.boolean(),
  lyFlags: z.array(zEmployeeAdvanceLyFlag),
  status: zExpenseClaimStatus,
  proposalId: zId.nullable(),
  settlementJournalEntryId: zId.nullable(),
  deltaVoucherId: zId.nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExpenseClaimView = z.infer<typeof zExpenseClaimView>;

export const zExpenseClaimDetailView = zExpenseClaimView.extend({
  lines: z.array(zExpenseClaimLineView),
});
export type ExpenseClaimDetailView = z.infer<typeof zExpenseClaimDetailView>;

export const zExpenseClaimListResult = z.strictObject({
  legalEntityId: zId,
  items: z.array(zExpenseClaimView),
});
export type ExpenseClaimListResult = z.infer<typeof zExpenseClaimListResult>;

export const zExpenseClaimApproveResult = z.strictObject({
  claim: zExpenseClaimDetailView,
  settlementJournalEntryId: zId.nullable(),
  deltaVoucherId: zId.nullable(),
  deltaJournalEntryId: zId.nullable(),
});
export type ExpenseClaimApproveResult = z.infer<typeof zExpenseClaimApproveResult>;
