// SPDX-License-Identifier: AGPL-3.0-only
// Wave 5B-1 (#9888, parent #9885): Online Balance Confirmation request contract, public link DTOs,
// and autonomous Ly discrepancy triage schemas.
import { z } from 'zod';
import { zPartyBalanceConfirmationAccount } from './party-balance-confirmation.ts';
import { zId, zLocalDate } from './schemas.ts';

export const BALANCE_CONFIRMATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const zBalanceConfirmationStatus = z.enum([
  'draft',
  'sent',
  'viewed',
  'confirmed',
  'disputed',
  'cancelled',
]);
export type BalanceConfirmationStatus = z.infer<typeof zBalanceConfirmationStatus>;

export const zBalanceConfirmationTriageStatus = z.enum([
  'none',
  'pending',
  'completed',
  'failed',
]);
export type BalanceConfirmationTriageStatus = z.infer<typeof zBalanceConfirmationTriageStatus>;

export const zBalanceConfirmationOpenInvoiceSnapshot = z.strictObject({
  series: z.string(),
  number: z.string(),
  date: zLocalDate,
  dueDate: zLocalDate,
  dueDateEstimated: z.boolean(),
  currency: z.string(),
  total: z.string(),
  settled: z.string(),
  remaining: z.string(),
});
export type BalanceConfirmationOpenInvoiceSnapshot = z.infer<typeof zBalanceConfirmationOpenInvoiceSnapshot>;

export const zBalanceConfirmationTriageMatch = z.strictObject({
  source: z.enum(['bank_line', 'intake_item', 'proposal']),
  id: zId,
  matchReason: z.enum(['exact_delta', 'invoice_number', 'party_name']),
  date: z.string().nullable(),
  amount: z.string().nullable(),
  label: z.string(),
});
export type BalanceConfirmationTriageMatch = z.infer<typeof zBalanceConfirmationTriageMatch>;

export const zBalanceConfirmationTriageResult = z.strictObject({
  bookClosingBalance: z.string(),
  claimedAmount: z.string().nullable(),
  delta: z.string().nullable(),
  matches: z.array(zBalanceConfirmationTriageMatch),
  deterministicSummary: z.string(),
  aiSummary: z.string().nullable(),
  aiUsed: z.boolean(),
  triagedAt: z.string(),
});
export type BalanceConfirmationTriageResult = z.infer<typeof zBalanceConfirmationTriageResult>;

export const zBalanceConfirmationCreateInput = z
  .strictObject({
    legalEntityId: zId.optional(),
    partyId: zId,
    direction: zPartyBalanceConfirmationAccount.optional(),
    fromDate: zLocalDate,
    asOfDate: zLocalDate,
    note: z.string().trim().max(2000).optional(),
    expiresInDays: z.number().int().min(1).max(90).optional(),
  })
  .refine((i) => i.fromDate <= i.asOfDate, {
    message: 'fromDate must be on or before asOfDate',
    path: ['asOfDate'],
  });
export type BalanceConfirmationCreateInput = z.infer<typeof zBalanceConfirmationCreateInput>;

export const zBalanceConfirmationCreateResult = z.object({
  id: zId,
  confirmToken: z.string().regex(BALANCE_CONFIRMATION_TOKEN_PATTERN),
  linkExpiresAt: z.string(),
});
export type BalanceConfirmationCreateResult = z.infer<typeof zBalanceConfirmationCreateResult>;

export const zBalanceConfirmationLinkRotateInput = z.strictObject({
  requestId: zId,
  expiresInDays: z.number().int().min(1).max(90).optional(),
});
export type BalanceConfirmationLinkRotateInput = z.infer<typeof zBalanceConfirmationLinkRotateInput>;

export const zBalanceConfirmationLinkRotateResult = z.object({
  requestId: zId,
  confirmToken: z.string().regex(BALANCE_CONFIRMATION_TOKEN_PATTERN),
  linkExpiresAt: z.string(),
});
export type BalanceConfirmationLinkRotateResult = z.infer<typeof zBalanceConfirmationLinkRotateResult>;

export const zBalanceConfirmationLinkRevokeInput = z.strictObject({
  requestId: zId,
});
export type BalanceConfirmationLinkRevokeInput = z.infer<typeof zBalanceConfirmationLinkRevokeInput>;

export const zBalanceConfirmationLinkRevokeResult = z.object({
  requestId: zId,
  revoked: z.boolean(),
  linkRevokedAt: z.string(),
});
export type BalanceConfirmationLinkRevokeResult = z.infer<typeof zBalanceConfirmationLinkRevokeResult>;

export const zBalanceConfirmationCancelInput = z.strictObject({
  requestId: zId,
});
export type BalanceConfirmationCancelInput = z.infer<typeof zBalanceConfirmationCancelInput>;

export const zBalanceConfirmationMarkSentInput = z.strictObject({
  requestId: zId,
});
export type BalanceConfirmationMarkSentInput = z.infer<typeof zBalanceConfirmationMarkSentInput>;

export const zBalanceConfirmationTriageDisputeInput = z.strictObject({
  requestId: zId,
  aiSummary: z.string().trim().max(2000).optional(),
});
export type BalanceConfirmationTriageDisputeInput = z.infer<typeof zBalanceConfirmationTriageDisputeInput>;

export const zBalanceConfirmationMarkTriageFailedInput = z.strictObject({
  requestId: zId,
  errorCode: z
    .string()
    .trim()
    .regex(/^[A-Z0-9_]{1,64}$/)
    .optional(),
});
export type BalanceConfirmationMarkTriageFailedInput = z.infer<typeof zBalanceConfirmationMarkTriageFailedInput>;

export const zBalanceConfirmationListInput = z.strictObject({
  legalEntityId: zId.optional(),
  partyId: zId.optional(),
  direction: zPartyBalanceConfirmationAccount.optional(),
  status: zBalanceConfirmationStatus.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type BalanceConfirmationListInput = z.infer<typeof zBalanceConfirmationListInput>;

export const zBalanceConfirmationGetInput = z.strictObject({
  requestId: zId,
});
export type BalanceConfirmationGetInput = z.infer<typeof zBalanceConfirmationGetInput>;

export const zBalanceConfirmationRow = z.object({
  id: zId,
  legalEntityId: zId,
  partyId: zId,
  direction: zPartyBalanceConfirmationAccount,
  fromDate: zLocalDate,
  asOfDate: zLocalDate,
  currency: z.string(),
  entityName: z.string(),
  entityTaxCode: z.string().nullable(),
  partyName: z.string(),
  partyTaxCode: z.string().nullable(),
  openingBalance: z.string(),
  periodDebit: z.string(),
  periodCredit: z.string(),
  closingBalance: z.string(),
  unlinkedBalance: z.string(),
  openInvoices: z.array(zBalanceConfirmationOpenInvoiceSnapshot),
  status: zBalanceConfirmationStatus,
  hasActiveLink: z.boolean(),
  linkExpiresAt: z.string().nullable(),
  linkRevokedAt: z.string().nullable(),
  viewedAt: z.string().nullable(),
  respondedAt: z.string().nullable(),
  responderName: z.string().nullable(),
  disputeNote: z.string().nullable(),
  disputeClaimedAmount: z.string().nullable(),
  triageStatus: zBalanceConfirmationTriageStatus,
  triageResult: zBalanceConfirmationTriageResult.nullable(),
  triagedAt: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BalanceConfirmationRow = z.infer<typeof zBalanceConfirmationRow>;

export const zBalanceConfirmationPublicView = z.strictObject({
  orgName: z.string(),
  entityName: z.string(),
  entityTaxCode: z.string().nullable(),
  partyName: z.string(),
  partyTaxCode: z.string().nullable(),
  direction: zPartyBalanceConfirmationAccount,
  fromDate: zLocalDate,
  asOfDate: zLocalDate,
  currency: z.string(),
  openingBalance: z.string(),
  periodDebit: z.string(),
  periodCredit: z.string(),
  closingBalance: z.string(),
  unlinkedBalance: z.string(),
  openInvoices: z.array(zBalanceConfirmationOpenInvoiceSnapshot),
  status: zBalanceConfirmationStatus,
  note: z.string().nullable(),
  viewedAt: z.string().nullable(),
  respondedAt: z.string().nullable(),
  responderName: z.string().nullable(),
  disputeNote: z.string().nullable(),
  disputeClaimedAmount: z.string().nullable(),
});
export type BalanceConfirmationPublicView = z.infer<typeof zBalanceConfirmationPublicView>;

export const zBalanceConfirmationPublicRespondBody = z.strictObject({
  decision: z.enum(['confirmed', 'disputed']),
  responderName: z.string().trim().min(1).max(160),
  disputeNote: z.string().trim().max(2000).optional().nullable(),
  disputeClaimedAmount: z
    .string()
    .trim()
    .regex(/^-?\d+(?:\.\d{1,4})?$/)
    .optional()
    .nullable(),
});
export type BalanceConfirmationPublicRespondBody = z.infer<typeof zBalanceConfirmationPublicRespondBody>;

export const zBalanceConfirmationPublicRespondResult = z.strictObject({
  recorded: z.literal(true),
  status: z.enum(['confirmed', 'disputed']),
  respondedAt: z.string(),
});
export type BalanceConfirmationPublicRespondResult = z.infer<typeof zBalanceConfirmationPublicRespondResult>;
