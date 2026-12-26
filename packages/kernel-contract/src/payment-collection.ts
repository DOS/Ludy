// SPDX-License-Identifier: AGPL-3.0-only
// Strict Zod schemas for Tingee payment collection and Virtual Account (VA) foundation (Issue #9532).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PAYMENT_COLLECTION_HOOK_KEY_LENGTH = 22;

export const zPaymentCollectionProvider = z.enum(['tingee', 'sandbox']);
export type PaymentCollectionProviderKey = z.infer<typeof zPaymentCollectionProvider>;

export const zPaymentCollectionDispatchStatus = z.enum(['queued', 'ready', 'failed']);
export type PaymentCollectionDispatchStatusKey = z.infer<typeof zPaymentCollectionDispatchStatus>;

export const zPaymentCollectionDispatchError = z.enum([
  'credentials',
  'clock',
  'rate_limited',
  'upstream',
  'config',
  'no_connection',
]);
export type PaymentCollectionDispatchErrorKey = z.infer<typeof zPaymentCollectionDispatchError>;

export const zPaymentCollectionCurrency = z.enum(['VND']);
export type PaymentCollectionCurrencyKey = z.infer<typeof zPaymentCollectionCurrency>;

export const zPaymentCollectionReferenceKind = z.enum(['invoice', 'quote', 'sales_order', 'deposit', 'manual']);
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
  connectionId: zId.optional(),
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
  connectionId: zId.optional(),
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
  connectionId: zId.nullable().optional(),
  provider: zPaymentCollectionProvider,
  referenceKind: zPaymentCollectionReferenceKind,
  referenceId: z.string(),
  partyId: zId.nullable(),
  amount: z.string(),
  paidAmount: z.string().optional(),
  currency: zPaymentCollectionCurrency,
  status: zPaymentCollectionIntentStatus,
  dispatchStatus: zPaymentCollectionDispatchStatus.optional(),
  dispatchError: z.string().nullable().optional(),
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
  connectionId: zId.nullable().optional(),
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
  dispatchStatus: zPaymentCollectionDispatchStatus.optional(),
  dispatchError: z.string().nullable().optional(),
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
  referenceIds: z.array(z.string().trim().min(1).max(128)).min(1).max(50).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const PAYMENT_COLLECTION_RECEIVED_EVENT = 'finance.payment_collection.received' as const;
export const PAYMENT_COLLECTION_DISPATCH_EVENT = 'finance.payment_collection.dispatch_requested' as const;

export const zRequestLivePaymentLinkInput = z.strictObject({
  legalEntityId: zId.optional(),
  connectionId: zId.optional(),
  referenceKind: zPaymentCollectionReferenceKind,
  referenceId: z.string().trim().min(1).max(128),
  partyId: zId.optional(),
  amount: zCollectionPositiveAmount,
  currency: zPaymentCollectionCurrency.default('VND'),
  bankCode: z.string().trim().min(1).max(32).optional(),
  description: z.string().trim().max(500).default(''),
  expiresAt: z.string().datetime().optional(),
});
export type RequestLivePaymentLinkInput = z.infer<typeof zRequestLivePaymentLinkInput>;

export const zRequestLiveVirtualAccountInput = z.strictObject({
  legalEntityId: zId.optional(),
  connectionId: zId.optional(),
  scopeKind: zVirtualAccountScopeKind,
  referenceId: z.string().trim().min(1).max(128),
  partyId: zId.optional(),
  accountName: z.string().trim().min(1).max(160),
  bankCode: z.string().trim().min(1).max(32),
  expectedAmount: zCollectionPositiveAmount.optional(),
  currency: zPaymentCollectionCurrency.default('VND'),
});
export type RequestLiveVirtualAccountInput = z.infer<typeof zRequestLiveVirtualAccountInput>;

export const zPaymentCollectionHookInput = z.strictObject({
  connectionId: zId,
});
export type PaymentCollectionHookInput = z.infer<typeof zPaymentCollectionHookInput>;

export const zPaymentCollectionHookCreated = z.object({
  provider: z.literal('tingee'),
  key: z.string().length(PAYMENT_COLLECTION_HOOK_KEY_LENGTH),
  created: z.boolean(),
});
export type PaymentCollectionHookCreated = z.infer<typeof zPaymentCollectionHookCreated>;

export const zPaymentCollectionHookStatus = z.object({
  exists: z.boolean(),
  createdAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  rejectedCount: z.number().int().min(0),
  stopped: z.boolean(),
});
export type PaymentCollectionHookStatus = z.infer<typeof zPaymentCollectionHookStatus>;

export function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 1000) return false;
  try {
    return new URL(trimmed).protocol === 'https:';
  } catch {
    return false;
  }
}

export const zSafeHttpsUrl = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((u) => isSafeHttpsUrl(u), 'Payment URL must use https');

export const zRecordDispatchLinkResultInput = z.strictObject({
  intentId: zId,
  outcome: z.enum(['ready', 'failed']),
  providerIntentId: z.string().trim().min(1).max(128).optional(),
  paymentUrl: zSafeHttpsUrl.optional(),
  qrData: z.string().trim().min(1).max(2000).optional(),
  virtualAccountNumber: z.string().trim().min(1).max(64).nullable().optional(),
  bankCode: z.string().trim().min(1).max(32).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  errorKind: zPaymentCollectionDispatchError.optional(),
});
export type RecordDispatchLinkResultInput = z.infer<typeof zRecordDispatchLinkResultInput>;

export const zRecordDispatchVaResultInput = z.strictObject({
  vaAssignmentId: zId,
  outcome: z.enum(['ready', 'failed']),
  providerVaId: z.string().trim().min(1).max(128).optional(),
  accountNumber: z.string().trim().min(1).max(64).optional(),
  accountName: z.string().trim().min(1).max(160).optional(),
  bankCode: z.string().trim().min(1).max(32).optional(),
  errorKind: zPaymentCollectionDispatchError.optional(),
});
export type RecordDispatchVaResultInput = z.infer<typeof zRecordDispatchVaResultInput>;

export const zPublicPaymentCollectionView = z.strictObject({
  provider: zPaymentCollectionProvider,
  status: z.enum(['pending', 'paid']),
  amount: z.string().trim().min(1).max(32),
  currency: zPaymentCollectionCurrency,
  paymentUrl: zSafeHttpsUrl.nullable(),
  qrData: z.string().trim().min(1).max(2000).nullable(),
  virtualAccountNumber: z.string().trim().min(1).max(64).nullable(),
  bankCode: z.string().trim().min(1).max(32).nullable(),
  expiresAt: z.string().nullable(),
  paidAt: z.string().nullable(),
});
export type PublicPaymentCollectionView = z.infer<typeof zPublicPaymentCollectionView>;

/**
 * Sanitizes an untrusted public payment collection payload from SQL or HTTP:
 * strips all internal/unknown keys and enforces https:-only paymentUrl.
 */
export function sanitizePublicPaymentCollection(raw: unknown): PublicPaymentCollectionView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provider = obj.provider === 'tingee' || obj.provider === 'sandbox' ? obj.provider : null;
  const status = obj.status === 'pending' || obj.status === 'paid' ? obj.status : null;
  const amount = typeof obj.amount === 'string' ? obj.amount.trim() : '';
  const currency = obj.currency === 'VND' ? 'VND' : null;
  if (!provider || !status || !amount || !/^\d+(?:\.\d{1,4})?$/.test(amount) || !currency) {
    return null;
  }
  const paymentUrl = isSafeHttpsUrl(obj.paymentUrl) ? obj.paymentUrl.trim() : null;
  const qrData =
    typeof obj.qrData === 'string' && obj.qrData.trim().length > 0 && obj.qrData.trim().length <= 2000
      ? obj.qrData.trim()
      : null;
  const virtualAccountNumber =
    typeof obj.virtualAccountNumber === 'string' &&
    obj.virtualAccountNumber.trim().length > 0 &&
    obj.virtualAccountNumber.trim().length <= 64
      ? obj.virtualAccountNumber.trim()
      : null;
  const bankCode =
    typeof obj.bankCode === 'string' && obj.bankCode.trim().length > 0 && obj.bankCode.trim().length <= 32
      ? obj.bankCode.trim()
      : null;
  const expiresAt = typeof obj.expiresAt === 'string' && obj.expiresAt.trim().length > 0 ? obj.expiresAt.trim() : null;
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.trim().length > 0 ? obj.paidAt.trim() : null;
  return {
    provider,
    status,
    amount,
    currency,
    paymentUrl,
    qrData,
    virtualAccountNumber,
    bankCode,
    expiresAt,
    paidAt,
  };
}

export const zListVirtualAccountsInput = z.strictObject({
  legalEntityId: zId.optional(),
  status: zVirtualAccountStatus.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
  referenceIds: z.array(z.string().trim().min(1).max(128)).min(1).max(50).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
