// SPDX-License-Identifier: AGPL-3.0-only
// Isolated optional outbound supplier batch payout ("Chi ho") port and types.
// Strictly separate from packages/bank-feed and packages/payment-collection (ADR-0039 Addendum).

export type AllowlistedFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type DisbursementErrorKind =
  | 'config'
  | 'credentials'
  | 'clock'
  | 'rate_limited'
  | 'rejected'
  | 'ambiguous'
  | 'upstream'
  | 'signature';

export class PaymentDisbursementError extends Error {
  readonly kind: DisbursementErrorKind;
  readonly providerCode: string | undefined;

  constructor(kind: DisbursementErrorKind, message: string, providerCode?: string) {
    super(redactDisbursementText(message));
    this.name = 'PaymentDisbursementError';
    this.kind = kind;
    this.providerCode = providerCode ? sanitizeProviderCode(providerCode) : undefined;
  }
}

export interface DisbursementItemRequest {
  readonly idempotencyKey: string;
  readonly amount: string;
  readonly currency: 'VND';
  readonly beneficiaryBankCode: string;
  readonly beneficiaryAccountNumber: string;
  readonly beneficiaryAccountName: string;
  readonly description: string;
}

export interface DisbursementBatchRequest {
  readonly batchId: string;
  readonly items: readonly DisbursementItemRequest[];
}

export type DisbursementItemOutcome = 'submitted' | 'succeeded' | 'failed' | 'ambiguous';

export interface DisbursementItemResult {
  readonly idempotencyKey: string;
  readonly status: DisbursementItemOutcome;
  readonly providerTxId?: string | undefined;
  readonly providerCode?: string | undefined;
  readonly settledAt?: string | undefined;
}

export type DisbursementPollOutcome = 'pending' | 'submitted' | 'succeeded' | 'failed' | 'ambiguous';

export interface DisbursementStatusResult {
  readonly idempotencyKey: string;
  readonly status: DisbursementPollOutcome;
  readonly providerTxId?: string | undefined;
  readonly providerCode?: string | undefined;
  readonly settledAt?: string | undefined;
}

export interface DisbursementWebhookNotice {
  readonly timestamp: string;
  readonly signature: string;
  readonly rawBody: Uint8Array | string;
}

export interface DisbursementWebhookEvent {
  readonly externalTxId: string;
  readonly idempotencyKey: string;
  readonly status: 'succeeded' | 'failed';
  readonly amount: string;
  readonly currency: 'VND';
  readonly providerCode?: string | undefined;
  readonly settledAt?: string | undefined;
  readonly signatureSha512: string;
}

export type DisbursementWebhookVerdict =
  | { readonly ok: true; readonly event: DisbursementWebhookEvent }
  | { readonly ok: false; readonly reason: 'timestamp' | 'signature' | 'client_mismatch' | 'payload' };

export interface PaymentDisbursementProvider {
  readonly id: string;
  readonly hosts: readonly string[];
  submitBatch(secret: string, request: DisbursementBatchRequest): Promise<readonly DisbursementItemResult[]>;
  getDisbursementStatus(secret: string, idempotencyKey: string): Promise<DisbursementStatusResult>;
  isTimestampFresh(timestamp: string, now?: Date): boolean;
  verifyWebhook(secret: string, notice: DisbursementWebhookNotice, now?: Date): DisbursementWebhookVerdict;
}

// Strict positive VND decimal string: up to 15 integer digits and optional up to 4 fractional digits,
// at least one non-zero digit. Never accepts JS numbers, signs, exponents, or whitespace.
const POSITIVE_VND_DECIMAL = /^(?:(?:0\.(?=\d{1,4}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,4})?))$/;
const IDEMPOTENCY_KEY_SAFE = /^[A-Za-z0-9:_-]{8,128}$/;
const PROVIDER_CODE_SAFE = /^[A-Za-z0-9_.-]{1,40}$/;

export function sanitizeProviderCode(raw: string): string {
  const trimmed = raw.trim();
  if (PROVIDER_CODE_SAFE.test(trimmed)) return trimmed;
  return 'UPSTREAM_ERROR';
}

export function redactDisbursementText(message: string): string {
  // Scrub long digit sequences (possible bank account numbers) and bearer/hex tokens.
  return message
    .replace(/\b\d{6,}\b/g, '[REDACTED_ACCOUNT]')
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED_HEX]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}

export function assertPositiveVndAmount(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PaymentDisbursementError('config', 'disbursement amount must be a decimal string');
  }
  if (raw !== raw.trim() || !POSITIVE_VND_DECIMAL.test(raw)) {
    throw new PaymentDisbursementError('config', 'disbursement amount must be a positive VND decimal string');
  }
  return raw;
}

export function assertIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PaymentDisbursementError('config', 'disbursement idempotencyKey is required');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !IDEMPOTENCY_KEY_SAFE.test(trimmed)) {
    throw new PaymentDisbursementError('config', 'disbursement idempotencyKey is missing or invalid');
  }
  return trimmed;
}

export function assertDisbursementItem(item: DisbursementItemRequest): void {
  assertIdempotencyKey(item.idempotencyKey);
  assertPositiveVndAmount(item.amount);
  if (item.currency !== 'VND') {
    throw new PaymentDisbursementError('config', 'disbursement currency must be VND');
  }
  if (typeof item.beneficiaryBankCode !== 'string' || item.beneficiaryBankCode.trim().length < 2) {
    throw new PaymentDisbursementError('config', 'beneficiaryBankCode is required');
  }
  if (typeof item.beneficiaryAccountNumber !== 'string' || item.beneficiaryAccountNumber.trim().length < 4) {
    throw new PaymentDisbursementError('config', 'beneficiaryAccountNumber is required');
  }
  if (typeof item.beneficiaryAccountName !== 'string' || item.beneficiaryAccountName.trim().length < 1) {
    throw new PaymentDisbursementError('config', 'beneficiaryAccountName is required');
  }
}

export {
  TINGEE_DISBURSEMENT_HOSTS,
  TINGEE_DISBURSEMENT_PRODUCTION_HOST,
  TINGEE_DISBURSEMENT_UAT_HOST,
  TINGEE_DISBURSEMENT_WEBHOOK_REPLAY_WINDOW_MS,
  createTingeeDisbursementProvider,
  minifyJsonPreservingNumbers,
  parseTingeeDisbursementSecret,
  signTingeeDisbursementPayload,
  vietnamTimestamp,
  type TingeeDisbursementOptions,
} from './tingee.ts';

export { createSandboxDisbursementProvider, type SandboxDisbursementOptions } from './sandbox.ts';
