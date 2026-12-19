// SPDX-License-Identifier: AGPL-3.0-only
// Net-of-fee bank settlement contracts (issue #10432, Wave 6B-1):
// - finance.bank.match_with_fee: R3 financial command posting a balanced 3-line cash_voucher + journal_entry
//   (AR: Dr 112x net + Dr feeAccount = Cr 131 full open; AP: Dr 331 full open + Dr feeAccount = Cr 112x gross).
// - finance.bank.fee_settlement_candidates: deterministic candidate finder within default fee tolerance.
// - finance.bank.fee_settlement_propose: R1 helper queuing a human-approved proposal in the approval queue.
import { z } from 'zod';
import { zVoucherCode } from './cash-voucher.ts';
import { zAccountCode, zId, zJournalAmount, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';

export const BANK_FEE_SETTLEMENT_CANDIDATES_MAX = 200;

export const ALLOWED_BANK_FEE_ACCOUNT_ROOTS = ['6425', '6422', '6427', '6428', '635'] as const;

export const zBankFeeAccountCode = zAccountCode.refine(
  (code) => ALLOWED_BANK_FEE_ACCOUNT_ROOTS.some((root) => code === root || code.startsWith(`${root}.`)),
  'Fee account must be a bank fee expense account (6425, 6422, 6427, 6428, 635 or a sub-account)',
);

export const zBankFeeSettlementDirection = z.enum(['ar_net_of_fee', 'ap_plus_fee']);
export type BankFeeSettlementDirection = z.infer<typeof zBankFeeSettlementDirection>;

export const zBankFeeSettlementConfidence = z.enum(['high', 'medium', 'low']);
export type BankFeeSettlementConfidence = z.infer<typeof zBankFeeSettlementConfidence>;

export const zBankFeeSettlementJournalLine = z.object({
  lineNo: z.number().int().positive(),
  accountCode: zAccountCode,
  debit: zJournalAmount,
  credit: zJournalAmount,
  partyLine: z.boolean(),
  memo: z.string().max(300),
});
export type BankFeeSettlementJournalLine = z.infer<typeof zBankFeeSettlementJournalLine>;

export const zBankMatchWithFeeInput = z.object({
  bankLineId: zId,
  documentId: zId,
  feeAccount: zBankFeeAccountCode.optional(),
  controlAccount: zAccountCode.optional(),
  personName: z.string().trim().max(200).optional(),
  description: z.string().trim().min(1).max(300).optional(),
  legalEntityId: zId.optional(),
});
export type BankMatchWithFeeInput = z.infer<typeof zBankMatchWithFeeInput>;

export const zBankMatchWithFeeResult = z.object({
  voucherId: zId,
  journalEntryId: zId,
  code: zVoucherCode,
  direction: zBankFeeSettlementDirection,
  bankLineId: zId,
  documentId: zId,
  partyId: zId,
  cashAccount: zAccountCode,
  controlAccount: zAccountCode,
  feeAccount: zAccountCode,
  bankAmount: zMoney,
  invoiceOpenAmount: zMoney,
  feeAmount: zMoney,
  remainingOpenAmount: zMoney,
});
export type BankMatchWithFeeResult = z.infer<typeof zBankMatchWithFeeResult>;

export const zBankFeeSettlementProposeInput = zBankMatchWithFeeInput;
export type BankFeeSettlementProposeInput = z.infer<typeof zBankFeeSettlementProposeInput>;

export const zBankFeeSettlementProposeResult = z.object({
  proposalId: zId,
  direction: zBankFeeSettlementDirection,
  bankLineId: zId,
  documentId: zId,
  feeAccount: zAccountCode,
  feeAccountSource: z.enum(['explicit', 'learned', 'default']),
  bankAmount: zMoney,
  invoiceOpenAmount: zMoney,
  feeAmount: zMoney,
});
export type BankFeeSettlementProposeResult = z.infer<typeof zBankFeeSettlementProposeResult>;

export const zBankFeeSettlementCandidatesInput = z.object({
  bankAccount: zAccountCode.optional(),
  period: zLedgerPeriod.optional(),
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(BANK_FEE_SETTLEMENT_CANDIDATES_MAX).optional(),
});
export type BankFeeSettlementCandidatesInput = z.infer<typeof zBankFeeSettlementCandidatesInput>;

export const zBankFeeSettlementCandidate = z.object({
  bankLineId: zId,
  bankAccount: zAccountCode,
  date: zLocalDate,
  bankDescription: z.string(),
  bankAmount: zMoney,
  direction: zBankFeeSettlementDirection,
  documentId: zId,
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: zLocalDate,
  partyId: zId,
  partyName: z.string(),
  invoiceOpenAmount: zMoney,
  feeAmount: zMoney,
  feeRatePct: z.string(),
  toleranceMax: zMoney,
  suggestedFeeAccount: zAccountCode,
  feeAccountSource: z.enum(['learned', 'default']),
  controlAccount: zAccountCode,
  confidence: zBankFeeSettlementConfidence,
  confidenceReasons: z.array(z.string()),
  journalPreview: z.array(zBankFeeSettlementJournalLine),
});
export type BankFeeSettlementCandidate = z.infer<typeof zBankFeeSettlementCandidate>;

export const zBankFeeSettlementCandidates = z.object({
  legalEntityId: zId,
  candidates: z.array(zBankFeeSettlementCandidate),
  truncated: z.boolean(),
});
export type BankFeeSettlementCandidates = z.infer<typeof zBankFeeSettlementCandidates>;
