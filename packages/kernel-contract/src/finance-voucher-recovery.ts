// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract for Reversed & Voided Voucher Recovery Hub (Wave 70c, Issue #8127).
import { z } from 'zod';
import { zDocumentDirection, zId, zVoucherType } from './schemas.ts';

export const VOUCHER_RECOVERY_KINDS = ['document', 'cash_voucher', 'journal_voucher'] as const;
export type VoucherRecoveryKind = (typeof VOUCHER_RECOVERY_KINDS)[number];

export const VOUCHER_RECOVERY_FILTER_KINDS = ['all', 'document', 'cash_voucher', 'journal_voucher'] as const;
export type VoucherRecoveryFilterKind = (typeof VOUCHER_RECOVERY_FILTER_KINDS)[number];

export const zFinanceRecoveryVoidedListInput = z.object({
  days: z.number().int().min(1).max(365).optional(),
  kind: z.enum(VOUCHER_RECOVERY_FILTER_KINDS).optional(),
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type FinanceRecoveryVoidedListInput = z.infer<typeof zFinanceRecoveryVoidedListInput>;

export const zVoucherRecoveryItem = z.object({
  id: zId,
  kind: z.enum(VOUCHER_RECOVERY_KINDS),
  reference: z.string(),
  voucherDate: z.string(),
  reversedDate: z.string(),
  reversedAt: z.string(),
  reversalEntryId: zId,
  originalEntryId: zId.nullable(),
  amount: z.string(),
  currency: z.string(),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  originalMemo: z.string().nullable(),
  reason: z.string().nullable(),
  recoveryMemo: z.string(),
  direction: zDocumentDirection.nullable(),
  voucherType: zVoucherType.nullable(),
  cashAccount: z.string().nullable(),
});
export type VoucherRecoveryItem = z.infer<typeof zVoucherRecoveryItem>;

export const zVoucherRecoveryCounts = z.object({
  total: z.number().int().min(0),
  document: z.number().int().min(0),
  cashVoucher: z.number().int().min(0),
  journalVoucher: z.number().int().min(0),
});
export type VoucherRecoveryCounts = z.infer<typeof zVoucherRecoveryCounts>;

export const zFinanceRecoveryVoidedListResult = z.object({
  legalEntityId: zId,
  days: z.number().int().min(1).max(365),
  kind: z.enum(VOUCHER_RECOVERY_FILTER_KINDS),
  counts: zVoucherRecoveryCounts,
  items: z.array(zVoucherRecoveryItem),
});
export type FinanceRecoveryVoidedListResult = z.infer<typeof zFinanceRecoveryVoidedListResult>;
