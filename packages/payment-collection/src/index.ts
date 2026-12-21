// SPDX-License-Identifier: AGPL-3.0-only
// Pluggable, strictly inbound payment collection port for Vietnamese SMEs (Issue #9532).
// Supports dynamic QR / hosted payment links, per-partner and per-invoice Virtual Accounts (VA),
// and HMAC-SHA512 webhook verification with replay-window enforcement.

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type PaymentCollectionProviderId = 'tingee' | 'sandbox';
export type PaymentCollectionCurrency = 'VND';
export type VirtualAccountScopeKind = 'partner' | 'invoice';

export type PaymentCollectionErrorKind =
  | 'credentials'
  | 'clock'
  | 'rate_limited'
  | 'upstream'
  | 'config';

export class PaymentCollectionError extends Error {
  readonly kind: PaymentCollectionErrorKind;
  readonly providerCode: string | null;

  constructor(kind: PaymentCollectionErrorKind, message: string, providerCode: string | null = null) {
    super(message);
    this.name = 'PaymentCollectionError';
    this.kind = kind;
    this.providerCode = providerCode;
  }
}

export interface CreatePaymentLinkRequest {
  orderCode: string;
  amount: string;
  currency: PaymentCollectionCurrency;
  description: string;
  bankCode?: string;
  expiresAt?: Date;
}

export interface CreatePaymentLinkResult {
  providerIntentId: string;
  paymentUrl: string;
  qrData: string;
  virtualAccountNumber: string | null;
  bankCode: string | null;
  expiresAt: Date | null;
}

export interface CreateVirtualAccountRequest {
  scopeKind: VirtualAccountScopeKind;
  referenceId: string;
  accountName: string;
  bankCode: string;
  expectedAmount?: string;
  currency: PaymentCollectionCurrency;
}

export interface CreateVirtualAccountResult {
  providerVaId: string;
  accountNumber: string;
  accountName: string;
  bankCode: string;
}

export interface CloseVirtualAccountRequest {
  providerVaId: string;
  accountNumber: string;
  bankCode: string;
}

export interface CollectionWebhookNotice {
  timestamp: string;
  signature: string;
  body: Uint8Array;
}

export interface VerifiedCollectionWebhookEvent {
  externalTxId: string;
  amount: string;
  currency: PaymentCollectionCurrency;
  paidAt: Date;
  referenceId: string | null;
  accountNumber: string | null;
  rawPayload: Record<string, unknown>;
}

export type CollectionWebhookVerdict =
  | { ok: true; event: VerifiedCollectionWebhookEvent }
  | { ok: false; reason: 'stale_timestamp' | 'invalid_signature' | 'client_mismatch' | 'malformed' };

export interface PaymentCollectionProvider {
  readonly id: PaymentCollectionProviderId;
  readonly hosts: readonly string[];
  createLink(secret: string, request: CreatePaymentLinkRequest): Promise<CreatePaymentLinkResult>;
  createVirtualAccount(secret: string, request: CreateVirtualAccountRequest): Promise<CreateVirtualAccountResult>;
  closeVirtualAccount(secret: string, request: CloseVirtualAccountRequest): Promise<void>;
  isTimestampFresh(timestamp: string, nowMs: number): boolean;
  verifyWebhook(secret: string, notice: CollectionWebhookNotice, nowMs?: number): CollectionWebhookVerdict;
}

export {
  TINGEE_COLLECTION_HOSTS,
  TINGEE_COLLECTION_PRODUCTION_HOST,
  TINGEE_COLLECTION_UAT_HOST,
  TINGEE_WEBHOOK_REPLAY_WINDOW_MS,
  minifyJson,
  parseTingeeCollectionSecret,
  signTingeeCollectionPayload,
  tingeePaymentCollection,
  vietnamTimestamp,
  type TingeeCollectionOptions,
} from './tingee.ts';

export {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  type SandboxCollectionOptions,
} from './sandbox.ts';
