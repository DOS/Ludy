// SPDX-License-Identifier: AGPL-3.0-only
// Strict Zod schemas for Tingee payment collection and Virtual Account (VA) foundation (Issue #9532).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const zPaymentCollectionProvider = z.enum(['tingee', 'sandbox']);
export type PaymentCollectionProviderKey = z.infer<typeof zPaymentCollectionProvider>;

export const zPaymentCollectionCurrency = z.enum(['VND']);
export type PaymentCollectionCurrencyKey = z.infer<typeof zPaymentCollectionCurrency>;

export const zPaymentCollectionReferenceKind = z.enum(['invoice', 'quote', 'deposit', 'manual']);
export type PaymentCollectionReferenceKindKey = z.infer<typeof zPaymentCollectionReferenceKind>;

export const zPaymentCollectionIntentStatus = z.enum(['pending', 'partial', 'paid', 'cancelled', 'expired']);
export type PaymentCollectionIntentStatusKey = z.infer<typeof zPaymentCollectionIntentStatus>;

export const zVirtualAccountScopeKind = z.enum(['partner', 'invoice']);
export type VirtualAccountScopeKindKey = z.infer<typeof zVirtualAccountScopeKind>;

export const zVirtualAccountStatus = z.enum(['active', 'closed']);
export type VirtualAccountStatusKey = z.infer<typeof zVirtualAccountStatus>;

export const zPaymentCollectionWebhookStatus = z.enum(['received', 'matched', 'unmatched', 'ignored', 'needs_review']);
export type PaymentCollectionWebhookStatusKey = z.infer<typeof zPaymentCollectionWebhookStatus>;

// Positive decimal string with up to 15 integer digits and up to 2 decimal places; never JS numbers for money.
export const zCollectionPositiveAmount = z
  .string()
  .trim()
  .regex(/^(?:(?:0\.(?=\d{1,2}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,2})?))$/, 'Amount must be a positive decimal string with at most 2 decimal places');

export const zCreatePaymentCollectionIntentInput = z.strictObject({
  legalEntityId: zId.optional(),
  provider: zPaymentCollectionProvider.default('sandbox'),
  referenceKind: zPaymentCollectionReferenceKind,
  referenceId: z.string().trim().min(1).max(128),
  partyId: zId.optional(),
  amount: zCollectionPositiveAmount,
  currency: zPaymentCollectionCurrency.default('VND'),
  bankCode: z.string().trim().min(1).max(32).optional(),
  description: z.string().trim().max(500).default(''),
  expiresAt: z.string().datetime().optional(),
  providerIntentId: z.string().trim().min(1).max(128).optional(),
  paymentUrl: z
    .string()
    .trim()
    .url()
    .max(1000)
    .refine((u) => new URL(u).protocol === 'https:', 'Payment URL must use https')
    .optional(),
  qrData: z.string().trim().min(1).max(2000).optional(),
  virtualAccountNumber: z.string().trim().min(1).max(64).optional(),
});
export type CreatePaymentCollectionIntentInput = z.infer<typeof zCreatePaymentCollectionIntentInput>;

export const zCancelPaymentCollectionIntentInput = z.strictObject({
  legalEntityId: zId.optional(),
  intentId: zId,
});
export type CancelPaymentCollectionIntentInput = z.infer<typeof zCancelPaymentCollectionIntentInput>;

export const zAssignVirtualAccountInput = z.strictObject({
  legalEntityId: zId.optional(),
  provider: zPaymentCollectionProvider.default('sandbox'),
  scopeKind: zVirtualAccountScopeKind,
  referenceId: z.string().trim().min(1).max(128),
  partyId: zId.optional(),
  accountNumber: z.string().trim().min(1).max(64),
  accountName: z.string().trim().min(1).max(160),
  bankCode: z.string().trim().min(1).max(32),
  providerVaId: z.string().trim().min(1).max(128).optional(),
  expectedAmount: zCollectionPositiveAmount.optional(),
  currency: zPaymentCollectionCurrency.default('VND'),
});
export type AssignVirtualAccountInput = z.infer<typeof zAssignVirtualAccountInput>;

export const zCloseVirtualAccountInput = z.strictObject({
  legalEntityId: zId.optional(),
  vaAssignmentId: zId,
});
export type CloseVirtualAccountInput = z.infer<typeof zCloseVirtualAccountInput>;

export const zRecordWebhookPaymentInput = z.strictObject({
  provider: zPaymentCollectionProvider,
  externalTxId: z.string().trim().min(1).max(128),
  amount: zCollectionPositiveAmount,
  currency: zPaymentCollectionCurrency.default('VND'),
  paidAt: z.string().datetime(),
  signatureSha512: z.string().regex(/^[0-9a-fA-F]{128}$/),
  referenceId: z.string().trim().min(1).max(128).nullable().optional(),
  accountNumber: z.string().trim().min(1).max(64).nullable().optional(),
  rawPayload: z.record(z.string(), z.unknown()).default({}),
});
export type RecordWebhookPaymentInput = z.infer<typeof zRecordWebhookPaymentInput>;

export const zPaymentCollectionIntentView = z.object({
  id: zId,
  legalEntityId: zId.optional(),
  provider: zPaymentCollectionProvider,
  referenceKind: zPaymentCollectionReferenceKind,
  referenceId: z.string(),
  partyId: zId.nullable(),
  amount: z.string(),
  paidAmount: z.string().optional(),
  currency: zPaymentCollectionCurrency,
  status: zPaymentCollectionIntentStatus,
  providerIntentId: z.string().nullable(),
  paymentUrl: z.string().nullable(),
  qrData: z.string().nullable(),
  virtualAccountNumber: z.string().nullable(),
  bankCode: z.string().nullable(),
  description: z.string(),
  expiresAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  createdAt: z.string(),
});
export type PaymentCollectionIntentView = z.infer<typeof zPaymentCollectionIntentView>;

export const zVirtualAccountAssignmentView = z.object({
  id: zId,
  legalEntityId: zId.optional(),
  provider: zPaymentCollectionProvider,
  scopeKind: zVirtualAccountScopeKind,
  referenceId: z.string(),
  partyId: zId.nullable(),
  accountNumber: z.string(),
  accountName: z.string(),
  bankCode: z.string(),
  providerVaId: z.string().nullable(),
  expectedAmount: z.string().nullable(),
  currency: zPaymentCollectionCurrency,
  status: zVirtualAccountStatus,
  closedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type VirtualAccountAssignmentView = z.infer<typeof zVirtualAccountAssignmentView>;

export const zRecordWebhookPaymentResult = z.object({
  eventId: zId,
  duplicate: z.boolean(),
  matched: z.boolean(),
  intentId: zId.nullable(),
  vaAssignmentId: zId.nullable(),
  proposalId: zId.nullable(),
  processingStatus: zPaymentCollectionWebhookStatus,
});
export type RecordWebhookPaymentResult = z.infer<typeof zRecordWebhookPaymentResult>;

export const zListPaymentCollectionIntentsInput = z.strictObject({
  legalEntityId: zId.optional(),
  status: zPaymentCollectionIntentStatus.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const zListVirtualAccountsInput = z.strictObject({
  legalEntityId: zId.optional(),
  status: zVirtualAccountStatus.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
