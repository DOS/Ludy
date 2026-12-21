// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances (tạm ứng, account 141) still open per person (#6916, slice 1), read only: who holds how much and since when, so a bookkeeper can settle them. Nothing is posted, settled or stored. Circular 133/2016/TT-BTC
// Art. 21 keeps the account per person and per advance (debit = advanced, credit = settled, returned or deducted from pay, debit balance = not yet settled) and sets no number of days: `daysOpen` is a plain display number, never
// a deadline or a warning. Circular 99/2025/TT-BTC for the account was not read in its primary text; it waits for the accountant on #61.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// The most persons one answer lists; one more than the bound tells it was hit (`truncated`).
export const STAFF_ADVANCES_PERSONS_MAX = 500;

export const zStaffAdvancesInput = z.strictObject({
  // The day the read is as of; never after today (a later day is today). Left out: today.
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type StaffAdvancesInput = z.infer<typeof zStaffAdvancesInput>;

const zStaffAdvance = z.strictObject({
  partyId: zId,
  name: z.string().max(300),
  // What the person still holds: debit minus credit of their 141 lines, a decimal string above zero.
  balance: zMoney,
  // The date of the oldest advance not yet settled (the person's credits settle the oldest advances first, worked out in the database over all of the person's lines) and the whole days from it to the day read. Both null
  // only when no advance of the person is left unsettled by that rule while the balance says one is (never guessed).
  oldestDate: zLocalDate.nullable(),
  isOverdue: z.boolean(),
  daysOpen: z.number().int().min(0).nullable(),
});

export const zStaffAdvances = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  // Oldest unsettled first, ties by the larger balance, then name and id.
  persons: z.array(zStaffAdvance),
  total: zMoney,
  // The 141 balance of lines that name no person (signed): nobody to settle it against.
  unnamed: zMoney,
  // Persons whose 141 balance is a credit (settled or returned more than was advanced: the company owes them): how many and the sum of their credits.
  overSettled: z.strictObject({ count: z.number().int().min(0), total: zMoney }),
  // The persons bound was hit: the list is of the largest balances.
  truncated: z.boolean(),
});
export type StaffAdvances = z.infer<typeof zStaffAdvances>;
export type StaffAdvance = z.infer<typeof zStaffAdvance>;

// Maximum candidate purchase documents returned per employee advance settlement read (#6927, slice 2).
// One more than the bound tells it was hit (`truncated`); fits within JOURNAL_VOUCHER_MAX_LINES (50 = 49 debits + 1 credit).
export const ADVANCE_SETTLE_CANDIDATES_MAX = 50;
export const ADVANCE_SETTLE_SELECTED_MAX = 49;

export const zAdvanceSettleMatchReason = z.enum(['named_party', 'uploader', 'creator']);
export type AdvanceSettleMatchReason = z.infer<typeof zAdvanceSettleMatchReason>;

export const zAdvanceSettleCandidatesInput = z.strictObject({
  partyId: zId,
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type AdvanceSettleCandidatesInput = z.infer<typeof zAdvanceSettleCandidatesInput>;

export const zAdvanceSettleCandidate = z.strictObject({
  documentId: zId,
  invoiceSeries: z.string().max(40),
  invoiceNumber: z.string().max(80),
  invoiceDate: zLocalDate,
  supplierPartyId: zId,
  supplierName: z.string().max(300),
  total: zMoney,
  matchReason: zAdvanceSettleMatchReason,
  summary: z.string().max(200),
});
export type AdvanceSettleCandidate = z.infer<typeof zAdvanceSettleCandidate>;

export const zAdvanceSettleCandidates = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  openBalance: zMoney,
  oldestDate: zLocalDate.nullable(),
  isOverdue: z.boolean(),
  candidates: z.array(zAdvanceSettleCandidate).max(ADVANCE_SETTLE_CANDIDATES_MAX),
  truncated: z.boolean(),
});
export type AdvanceSettleCandidates = z.infer<typeof zAdvanceSettleCandidates>;

export const zAdvanceSettleAiStatus = z.enum(['ok', 'off', 'budget_exceeded', 'failed']);
export type AdvanceSettleAiStatus = z.infer<typeof zAdvanceSettleAiStatus>;

export const zAdvanceSettleWarningCode = z.enum([
  'ai_off',
  'budget_exceeded',
  'ai_failed',
  'parse_failed',
  'unknown_document',
  'exceeds_balance',
  'too_many_selected',
  'note_dropped',
]);
export type AdvanceSettleWarningCode = z.infer<typeof zAdvanceSettleWarningCode>;

export const zAdvanceSettleWarning = z.strictObject({
  code: zAdvanceSettleWarningCode,
  detail: z.string().max(200).optional(),
});
export type AdvanceSettleWarning = z.infer<typeof zAdvanceSettleWarning>;

export const zAdvanceSettleProposeInput = z.strictObject({
  partyId: zId,
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type AdvanceSettleProposeInput = z.infer<typeof zAdvanceSettleProposeInput>;

export const zAdvanceSettleProposal = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  openBalance: zMoney,
  oldestDate: zLocalDate.nullable(),
  isOverdue: z.boolean(),
  candidates: z.array(zAdvanceSettleCandidate).max(ADVANCE_SETTLE_CANDIDATES_MAX),
  truncated: z.boolean(),
  aiStatus: zAdvanceSettleAiStatus,
  selectedIds: z.array(zId).max(ADVANCE_SETTLE_SELECTED_MAX),
  proposedTotal: zMoney,
  note: z.string().max(500).nullable(),
  warnings: z.array(zAdvanceSettleWarning),
});
export type AdvanceSettleProposal = z.infer<typeof zAdvanceSettleProposal>;

export const zAdvanceSettlePrepareInput = z.strictObject({
  partyId: zId,
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  selectedIds: z.array(zId).max(ADVANCE_SETTLE_SELECTED_MAX),
  refundAmount: zMoney.optional(),
}).superRefine((val, ctx) => {
  if (val.selectedIds.length === 0 && (!val.refundAmount || val.refundAmount === "0")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Phiếu quyết toán không được rỗng (cần ít nhất 1 chứng từ hoặc có hoàn tiền)" });
  }
});
export type AdvanceSettlePrepareInput = z.infer<typeof zAdvanceSettlePrepareInput>;
