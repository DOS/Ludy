// SPDX-License-Identifier: AGPL-3.0-only
// Projects Cash Advances (TK 141) & Material Consumption field limits contract (#11385, Wave 36C Slice 1).
import { z } from 'zod';
import {
  zEmployeeAdvanceStatus,
  zEmployeeAdvanceView,
  zExpenseClaimDeltaMode,
  zExpenseClaimLinePaymentMethod,
  zExpenseClaimStatus,
} from './finance-employee-advances.ts';
import {
  PROJECT_EXPENSE_NOTE_MAX,
  PROJECT_EXPENSE_TITLE_MAX,
  PROJECT_EXPENSE_VENDOR_MAX,
  zProjectExpense,
  zProjectExpenseCategory,
  zProjectMarginSummary,
} from './projects.ts';
import { zAccountCode, zBaseCurrency, zId, zLocalDate } from './schemas.ts';

export const PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX = 120;
export const PROJECT_CASH_ADVANCE_PURPOSE_MAX = 500;
export const PROJECT_CASH_ADVANCE_NOTE_MAX = 2000;
export const PROJECT_CASH_ADVANCE_SETTLEMENT_NOTE_MAX = 2000;
export const PROJECT_MATERIAL_ITEM_CODE_MAX = 64;
export const PROJECT_MATERIAL_ITEM_NAME_MAX = 200;
export const PROJECT_MATERIAL_UNIT_MAX = 40;
export const PROJECT_MATERIAL_NOTE_MAX = 2000;
export const PROJECT_MATERIAL_RETURN_NOTE_MAX = 2000;

export const PROJECT_CASH_ADVANCE_LIST_LIMIT = 50;
export const PROJECT_CASH_ADVANCE_LIST_MAX = 200;
export const PROJECT_CASH_ADVANCE_LIVE_STATUS_MAX = 50;

export const PROJECT_CASH_ADVANCE_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectCashAdvanceCurrency = (typeof PROJECT_CASH_ADVANCE_CURRENCIES)[number];
export const zProjectCashAdvanceCurrency = z.enum(PROJECT_CASH_ADVANCE_CURRENCIES);

export const PROJECT_CASH_ADVANCE_STATUSES_CONTRACT = [
  'open',
  'partially_settled',
  'settled',
  'cancelled',
] as const;
export type ProjectCashAdvanceStatusContract =
  (typeof PROJECT_CASH_ADVANCE_STATUSES_CONTRACT)[number];
export const zProjectCashAdvanceStatus = z.enum(PROJECT_CASH_ADVANCE_STATUSES_CONTRACT);

export const PROJECT_CASH_ADVANCE_SETTLEMENT_KINDS_CONTRACT = [
  'expense_receipt',
  'cash_return',
] as const;
export type ProjectCashAdvanceSettlementKindContract =
  (typeof PROJECT_CASH_ADVANCE_SETTLEMENT_KINDS_CONTRACT)[number];
export const zProjectCashAdvanceSettlementKind = z.enum(
  PROJECT_CASH_ADVANCE_SETTLEMENT_KINDS_CONTRACT,
);

export const PROJECT_CASH_ADVANCE_PROPOSAL_STATUSES = [
  'pending',
  'approved',
  'executed',
  'rejected',
  'failed',
  'cancelled',
  'expired',
] as const;
export type ProjectCashAdvanceProposalStatus =
  (typeof PROJECT_CASH_ADVANCE_PROPOSAL_STATUSES)[number];
export const zProjectCashAdvanceProposalStatus = z.enum(
  PROJECT_CASH_ADVANCE_PROPOSAL_STATUSES,
);

const noNul = (s: string) => !s.includes('\u0000');

const POSITIVE_DECIMAL_4_RE =
  /^(?:0\.(?:[1-9]\d{0,3}|0[1-9]\d{0,2}|00[1-9]\d?|000[1-9])|[1-9]\d{0,13}(?:\.\d{1,4})?)$/;

const POSITIVE_EXCHANGE_RATE_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,9}(?:\.\d{1,6})?)$/;

export const zProjectCashAdvanceAmount = z
  .string()
  .trim()
  .refine((s) => POSITIVE_DECIMAL_4_RE.test(s), {
    message: 'Amount must be a positive decimal string with at most 4 decimal places',
  });

export const zProjectCashAdvanceMoneyOut = z
  .string()
  .regex(/^\d{1,24}\.\d{4}$/, 'non-negative decimal string formatted to 4 decimals');

export const zProjectCashAdvanceExchangeRate = z
  .string()
  .trim()
  .refine((s) => POSITIVE_EXCHANGE_RATE_RE.test(s), {
    message: 'Exchange rate must be a positive decimal string with at most 6 decimal places',
  });

export const zProjectCashAdvanceSummary = z.object({
  totalAdvancedAmount: zProjectCashAdvanceMoneyOut,
  totalSettledExpenseAmount: zProjectCashAdvanceMoneyOut,
  totalReturnedCashAmount: zProjectCashAdvanceMoneyOut,
  totalOverspendAmount: zProjectCashAdvanceMoneyOut,
  openAdvanceAmount: zProjectCashAdvanceMoneyOut,
  openAdvanceCount: z.number().int().nonnegative(),
  overdueOpenCount: z.number().int().nonnegative(),
});
export type ProjectCashAdvanceSummary = z.infer<typeof zProjectCashAdvanceSummary>;

export const zProjectCashAdvance = z.object({
  id: zId,
  projectId: zId,
  taskId: zId.nullable(),
  milestoneId: zId.nullable(),
  budgetLineId: zId.nullable(),
  recipientUserId: zId.nullable(),
  recipientPartyId: zId.nullable(),
  recipientName: z.string(),
  advanceDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  amount: zProjectCashAdvanceMoneyOut,
  settledExpenseAmount: zProjectCashAdvanceMoneyOut,
  returnedCashAmount: zProjectCashAdvanceMoneyOut,
  overspendReimbursedAmount: zProjectCashAdvanceMoneyOut,
  openRemainingAmount: zProjectCashAdvanceMoneyOut,
  currency: zProjectCashAdvanceCurrency,
  purpose: z.string(),
  note: z.string().nullable(),
  status: zProjectCashAdvanceStatus,
  isOverdue: z.boolean(),
  financeAdvanceId: zId.nullable(),
  financeAdvanceProposalId: zId.nullable(),
  settlementCount: z.number().int().nonnegative(),
  unbridgedReceiptCount: z.number().int().nonnegative(),
  unbridgedCashReturnCount: z.number().int().nonnegative(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  canManage: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCashAdvance = z.infer<typeof zProjectCashAdvance>;

export const zProjectCashAdvanceSettlement = z.object({
  id: zId,
  projectId: zId,
  advanceId: zId,
  settlementKind: zProjectCashAdvanceSettlementKind,
  expenseId: zId.nullable(),
  expenseTitle: z.string().nullable(),
  expenseCategory: zProjectExpenseCategory.nullable(),
  settledOn: zLocalDate,
  amount: zProjectCashAdvanceMoneyOut,
  appliedToAdvanceAmount: zProjectCashAdvanceMoneyOut,
  overspendAmount: zProjectCashAdvanceMoneyOut,
  financeClaimId: zId.nullable(),
  financeClaimProposalId: zId.nullable(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCashAdvanceSettlement = z.infer<typeof zProjectCashAdvanceSettlement>;

export const zProjectCashAdvanceListInput = z.object({
  projectId: zId,
  budgetLineId: zId.optional(),
  status: zProjectCashAdvanceStatus.optional(),
  limit: z.number().int().min(1).max(PROJECT_CASH_ADVANCE_LIST_MAX).optional(),
  offset: z.number().int().min(0).optional(),
});
export type ProjectCashAdvanceListInput = z.infer<typeof zProjectCashAdvanceListInput>;

export const zProjectCashAdvanceGetInput = z.object({
  projectId: zId,
  advanceId: zId,
});
export type ProjectCashAdvanceGetInput = z.infer<typeof zProjectCashAdvanceGetInput>;

export const zProjectCashAdvanceLiveFinanceStatusInput = z.object({
  projectId: zId,
  advanceIds: z.array(zId).min(1).max(PROJECT_CASH_ADVANCE_LIVE_STATUS_MAX),
});
export type ProjectCashAdvanceLiveFinanceStatusInput = z.infer<
  typeof zProjectCashAdvanceLiveFinanceStatusInput
>;

export const zProjectCashAdvanceSettlementClaimStatus = z.object({
  settlementId: zId,
  financeClaimId: zId.nullable(),
  financeClaimStatus: zExpenseClaimStatus.nullable(),
  financeClaimProposalId: zId.nullable(),
  financeClaimProposalStatus: zProjectCashAdvanceProposalStatus.nullable(),
  financeClaimDecisionNote: z.string().nullable(),
  settlementJournalEntryId: zId.nullable(),
  deltaVoucherId: zId.nullable(),
});
export type ProjectCashAdvanceSettlementClaimStatus = z.infer<
  typeof zProjectCashAdvanceSettlementClaimStatus
>;

export const zProjectCashAdvanceLiveFinanceStatusItem = z.object({
  advanceId: zId,
  financeAdvanceId: zId.nullable(),
  financeAdvanceStatus: zEmployeeAdvanceStatus.nullable(),
  financeAdvanceAmount: z.string().nullable(),
  financeAdvanceSettledAmount: z.string().nullable(),
  financeAdvanceRemainingAmount: z.string().nullable(),
  financeAdvanceCurrency: zBaseCurrency.nullable(),
  financeAdvanceProposalId: zId.nullable(),
  financeAdvanceProposalStatus: zProjectCashAdvanceProposalStatus.nullable(),
  financeAdvanceDecisionNote: z.string().nullable(),
  financePayoutVoucherId: zId.nullable(),
  financePayoutJournalEntryId: zId.nullable(),
  settlementClaims: z.array(zProjectCashAdvanceSettlementClaimStatus),
});
export type ProjectCashAdvanceLiveFinanceStatusItem = z.infer<
  typeof zProjectCashAdvanceLiveFinanceStatusItem
>;

export const zProjectCashAdvanceLiveFinanceStatusResult = z.object({
  projectId: zId,
  financeEnabled: z.boolean(),
  items: z.array(zProjectCashAdvanceLiveFinanceStatusItem),
});
export type ProjectCashAdvanceLiveFinanceStatusResult = z.infer<
  typeof zProjectCashAdvanceLiveFinanceStatusResult
>;

export const zProjectCashAdvanceCreateInput = z.object({
  projectId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  recipientUserId: zId.nullable().optional(),
  recipientPartyId: zId.nullable().optional(),
  recipientName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  advanceDate: zLocalDate,
  dueDate: zLocalDate.nullable().optional(),
  amount: zProjectCashAdvanceAmount,
  currency: zProjectCashAdvanceCurrency.optional(),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_CASH_ADVANCE_PURPOSE_MAX)
    .refine(noNul, 'invalid control character'),
  note: z
    .string()
    .trim()
    .max(PROJECT_CASH_ADVANCE_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectCashAdvanceCreateInput = z.infer<typeof zProjectCashAdvanceCreateInput>;

export const zProjectCashAdvanceUpdateInput = z.object({
  projectId: zId,
  advanceId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  recipientUserId: zId.nullable().optional(),
  recipientPartyId: zId.nullable().optional(),
  recipientName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  advanceDate: zLocalDate.optional(),
  dueDate: zLocalDate.nullable().optional(),
  amount: zProjectCashAdvanceAmount.optional(),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_CASH_ADVANCE_PURPOSE_MAX)
    .refine(noNul, 'invalid control character')
    .optional(),
  note: z
    .string()
    .trim()
    .max(PROJECT_CASH_ADVANCE_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectCashAdvanceUpdateInput = z.infer<typeof zProjectCashAdvanceUpdateInput>;

export const zProjectCashAdvanceCancelInput = z.object({
  projectId: zId,
  advanceId: zId,
  reason: z
    .string()
    .trim()
    .max(500)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectCashAdvanceCancelInput = z.infer<typeof zProjectCashAdvanceCancelInput>;

export const zProjectCashAdvanceSettleExpenseInput = z.object({
  projectId: zId,
  advanceId: zId,
  budgetLineId: zId.nullable().optional(),
  category: zProjectExpenseCategory,
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_EXPENSE_TITLE_MAX)
    .refine(noNul, 'invalid control character'),
  vendorName: z
    .string()
    .trim()
    .max(PROJECT_EXPENSE_VENDOR_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
  incurredOn: zLocalDate,
  amount: zProjectCashAdvanceAmount,
  billable: z.boolean().default(false),
  note: z
    .string()
    .trim()
    .max(PROJECT_EXPENSE_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectCashAdvanceSettleExpenseInput = z.infer<
  typeof zProjectCashAdvanceSettleExpenseInput
>;

export const zProjectCashAdvanceRecordCashReturnInput = z.object({
  projectId: zId,
  advanceId: zId,
  returnedOn: zLocalDate,
  amount: zProjectCashAdvanceAmount,
  note: z
    .string()
    .trim()
    .max(PROJECT_CASH_ADVANCE_SETTLEMENT_NOTE_MAX)
    .refine(noNul, 'invalid control character')
    .nullable()
    .optional(),
});
export type ProjectCashAdvanceRecordCashReturnInput = z.infer<
  typeof zProjectCashAdvanceRecordCashReturnInput
>;

export const zProjectCashAdvanceProposeFinanceAdvanceInput = z.object({
  projectId: zId,
  advanceId: zId,
  partyId: zId.optional(),
  payoutAccount: zAccountCode.default('1111'),
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
  legalEntityId: zId.optional(),
});
export type ProjectCashAdvanceProposeFinanceAdvanceInput = z.infer<
  typeof zProjectCashAdvanceProposeFinanceAdvanceInput
>;

export const zProjectCashAdvanceLinkFinanceAdvanceInput = z.object({
  projectId: zId,
  advanceId: zId,
  financeAdvanceId: zId,
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
});
export type ProjectCashAdvanceLinkFinanceAdvanceInput = z.infer<
  typeof zProjectCashAdvanceLinkFinanceAdvanceInput
>;

export const zProjectCashAdvanceResetFinanceLinkInput = z.object({
  projectId: zId,
  advanceId: zId,
  target: z.enum(['advance', 'settlement']),
  settlementId: zId.optional(),
});
export type ProjectCashAdvanceResetFinanceLinkInput = z.infer<
  typeof zProjectCashAdvanceResetFinanceLinkInput
>;

export const zProjectCashAdvanceProposeFinanceSettlementInput = z.object({
  projectId: zId,
  advanceId: zId,
  settlementIds: z.array(zId).min(1).max(50).optional(),
  expenseAccount: zAccountCode.default('6422'),
  paymentMethod: zExpenseClaimLinePaymentMethod.default('cash'),
  deltaMode: zExpenseClaimDeltaMode.optional(),
  payoutAccount: zAccountCode.nullable().optional(),
  exchangeRate: zProjectCashAdvanceExchangeRate.nullable().optional(),
  acknowledgeNonCashVatRisk: z.boolean().default(false),
  legalEntityId: zId.optional(),
});
export type ProjectCashAdvanceProposeFinanceSettlementInput = z.infer<
  typeof zProjectCashAdvanceProposeFinanceSettlementInput
>;

export const zProjectCashAdvanceListResult = z.object({
  projectId: zId,
  projectCurrency: zProjectCashAdvanceCurrency,
  items: z.array(zProjectCashAdvance),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  summary: zProjectCashAdvanceSummary,
  linkedExpenseIds: z.array(zId),
  canManageProject: z.boolean(),
  canWrite: z.boolean(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceListResult = z.infer<typeof zProjectCashAdvanceListResult>;

export const zProjectCashAdvanceGetResult = z.object({
  advance: zProjectCashAdvance,
  settlements: z.array(zProjectCashAdvanceSettlement),
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceGetResult = z.infer<typeof zProjectCashAdvanceGetResult>;

export const zProjectCashAdvanceMutateResult = z.object({
  advance: zProjectCashAdvance,
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceMutateResult = z.infer<typeof zProjectCashAdvanceMutateResult>;

export const zProjectCashAdvanceSettleExpenseResult = z.object({
  advance: zProjectCashAdvance,
  settlement: zProjectCashAdvanceSettlement,
  expense: zProjectExpense,
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceSettleExpenseResult = z.infer<
  typeof zProjectCashAdvanceSettleExpenseResult
>;

export const zProjectCashAdvanceRecordCashReturnResult = z.object({
  advance: zProjectCashAdvance,
  settlement: zProjectCashAdvanceSettlement,
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceRecordCashReturnResult = z.infer<
  typeof zProjectCashAdvanceRecordCashReturnResult
>;

export const zProjectCashAdvanceProposeFinanceAdvanceResult = z.object({
  advance: zProjectCashAdvance,
  financeAdvanceId: zId,
  proposalId: zId,
  bookAmount: z.string(),
  bookCurrency: zBaseCurrency,
  exchangeRate: z.string().nullable(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceProposeFinanceAdvanceResult = z.infer<
  typeof zProjectCashAdvanceProposeFinanceAdvanceResult
>;

export const zProjectCashAdvanceLinkFinanceAdvanceResult = z.object({
  advance: zProjectCashAdvance,
  financeAdvance: zEmployeeAdvanceView,
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceLinkFinanceAdvanceResult = z.infer<
  typeof zProjectCashAdvanceLinkFinanceAdvanceResult
>;

export const zProjectCashAdvanceProposeFinanceSettlementResult = z.object({
  advance: zProjectCashAdvance,
  settlements: z.array(zProjectCashAdvanceSettlement),
  claimId: zId,
  proposalId: zId,
  bookAmount: z.string(),
  bookCurrency: zBaseCurrency,
  exchangeRate: z.string().nullable(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceProposeFinanceSettlementResult = z.infer<
  typeof zProjectCashAdvanceProposeFinanceSettlementResult
>;

export const zProjectCashAdvanceResetFinanceLinkResult = z.object({
  advance: zProjectCashAdvance,
  settlements: z.array(zProjectCashAdvanceSettlement),
  clearedCount: z.number().int().nonnegative(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectCashAdvanceResetFinanceLinkResult = z.infer<
  typeof zProjectCashAdvanceResetFinanceLinkResult
>;
