// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for Tingee payment collection, Dynamic VietQR / Payment Links,
// and per-partner / per-invoice Virtual Accounts (VA) (Issue #9533).
// All monetary math uses decimal.js via @ludy/l10n-vn money(); never JS numbers for amounts.
import type {
  PaymentCollectionIntentView,
  PaymentCollectionProviderKey,
  VirtualAccountAssignmentView,
  VirtualAccountScopeKindKey,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';

export const TINGEE_BANK_CODES = [
  { code: 'MB', name: 'MB Bank' },
  { code: 'VCB', name: 'Vietcombank' },
  { code: 'TCB', name: 'Techcombank' },
  { code: 'ACB', name: 'ACB' },
  { code: 'VPB', name: 'VPBank' },
  { code: 'BIDV', name: 'BIDV' },
  { code: 'CTG', name: 'VietinBank' },
  { code: 'TPB', name: 'TPBank' },
] as const;

export type TingeeBankCode = (typeof TINGEE_BANK_CODES)[number]['code'];

export const COLLECTION_TRACKING_BADGES = ['pending', 'partial', 'paid', 'reconciled', 'cancelled', 'expired'] as const;
export type CollectionTrackingBadge = (typeof COLLECTION_TRACKING_BADGES)[number];

const POSITIVE_DECIMAL_PATTERN = /^(?:(?:0\.(?=\d{1,2}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,2})?))$/;

/**
 * Normalizes a monetary decimal string into the exact 2-decimal positive format accepted by
 * zCollectionPositiveAmount (`packages/kernel-contract/src/payment-collection.ts`).
 * Returns null if the value is zero, negative, or unparseable.
 */
export function normalizeCollectionAmount(raw: string | null | undefined): string | null {
  if (!raw || raw.trim() === '') return null;
  try {
    const dec = money(raw.trim());
    if (!dec.isFinite() || !dec.gt(0)) return null;
    const rounded = dec.toDecimalPlaces(2);
    if (!dec.eq(rounded) || !rounded.gt(0)) return null;
    const plain = rounded.isInteger() ? rounded.toFixed(0) : rounded.toFixed(2).replace(/0$/, '');
    return POSITIVE_DECIMAL_PATTERN.test(plain) ? plain : null;
  } catch {
    return null;
  }
}

function randomNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 8);
  }
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`.slice(0, 8);
}

/**
 * Browser-safe deterministic FNV-1a 64-bit hex hash (zero node:crypto dependency)
 * used for offline sandbox payment links and virtual account numbers.
 */
function deterministicHex(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const code = seed.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function deterministicDigits(seed: string, length: number): string {
  const hex = `${deterministicHex(seed)}${deterministicHex(`${seed}:2`)}`;
  let out = '';
  for (let i = 0; i < hex.length && out.length < length; i += 2) {
    const byte = Number.parseInt(hex.slice(i, i + 2), 16);
    out += String(byte % 10);
  }
  return out.padEnd(length, '0');
}

export interface GeneratedPaymentLinkPayload {
  provider: 'sandbox';
  providerIntentId: string;
  paymentUrl: string;
  qrData: string;
  virtualAccountNumber: string;
  bankCode: string;
  expiresAt: string;
}

/**
 * Builds deterministic payment link + VietQR + VA fields strictly for the offline `sandbox` provider.
 * Live `tingee` links and VA numbers must always be issued server-side by the Tingee Open API,
 * never fabricated in the browser.
 */
export function buildSandboxCollectionLinkPayload(params: {
  referenceId: string;
  amount: string;
  bankCode: string;
  now?: Date;
  nonce?: string;
}): GeneratedPaymentLinkPayload {
  const now = params.now ?? new Date();
  const nonce = params.nonce ?? randomNonce();
  const slug = deterministicHex(`sandbox:${params.referenceId}:${params.amount}:${params.bankCode}:${nonce}`);
  const vaDigits = deterministicDigits(`${params.bankCode}:${params.referenceId}:${params.amount}:${nonce}`, 10);
  const virtualAccountNumber = `9999${vaDigits}`;
  const expiresAt = new Date(now.getTime() + 24 * 3_600_000).toISOString();
  const paymentUrl = `https://sandbox.tingee.ludy.local/pay/${slug}`;
  const qrData = `VIETQR|${params.bankCode}|${virtualAccountNumber}|${params.amount}|VND|${params.referenceId}`;
  return {
    provider: 'sandbox',
    providerIntentId: `sbx_link_${slug}`,
    paymentUrl,
    qrData,
    virtualAccountNumber,
    bankCode: params.bankCode,
    expiresAt,
  };
}

export interface GeneratedVirtualAccountPayload {
  provider: 'sandbox';
  providerVaId: string;
  accountNumber: string;
  accountName: string;
  bankCode: string;
}

/**
 * Builds a deterministic Virtual Account (VA) number strictly for the offline `sandbox` provider.
 * Account name is sanitized to uppercase ASCII without diacritics for Vietnamese banking compatibility.
 */
export function sanitizeBankAccountName(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
  return (ascii || 'LUDY COLLECTION').slice(0, 160);
}

export function buildSandboxVirtualAccountPayload(params: {
  scopeKind: VirtualAccountScopeKindKey;
  referenceId: string;
  accountName: string;
  bankCode: string;
  nonce?: string;
}): GeneratedVirtualAccountPayload {
  const nonce = params.nonce ?? randomNonce();
  const seed = `sandbox:${params.scopeKind}:${params.referenceId}:${params.bankCode}:${nonce}`;
  const hash = deterministicHex(seed);
  const digits = deterministicDigits(seed, 10);
  const prefix = params.scopeKind === 'partner' ? '8888' : '8899';
  return {
    provider: 'sandbox',
    providerVaId: `sbx_va_${hash}`,
    accountNumber: `${prefix}${digits}`,
    accountName: sanitizeBankAccountName(params.accountName),
    bankCode: params.bankCode,
  };
}

/**
 * Builds the org-scoped inbound payment collection webhook endpoint URL
 * matching `POST /api/payment-collection/:provider/webhook/:orgId` (offline sandbox dev/tests).
 */
export function collectionWebhookUrl(origin: string, provider: PaymentCollectionProviderKey, orgId: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}/api/payment-collection/${provider}/webhook/${orgId}`;
}

/**
 * Builds the live per-connection inbound payment collection webhook endpoint URL
 * matching `POST /api/payment-collection/:provider/webhook/:hookKey` (ADR-0025).
 */
export function collectionLiveWebhookUrl(origin: string, provider: PaymentCollectionProviderKey, hookKey: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return `${cleanOrigin}/api/payment-collection/${provider}/webhook/${hookKey}`;
}

export function isIntentDispatchQueued(intent: Pick<PaymentCollectionIntentView, 'dispatchStatus'> | null | undefined): boolean {
  return intent?.dispatchStatus === 'queued';
}

export function isVaDispatchQueued(va: Pick<VirtualAccountAssignmentView, 'dispatchStatus'> | null | undefined): boolean {
  return va?.dispatchStatus === 'queued';
}

export interface InvoiceCollectionSummary {
  badge: CollectionTrackingBadge | null;
  activeIntent: PaymentCollectionIntentView | null;
  latestIntent: PaymentCollectionIntentView | null;
  paidTotal: string;
  expectedTotal: string | null;
}

/**
 * Derives the live payment tracking badge (`pending`, `partial`, `paid`, `reconciled`, `cancelled`, `expired`)
 * for an invoice from its collection intents using exact decimal.js arithmetic.
 */
export function deriveCollectionTrackingSummary(
  intents: readonly PaymentCollectionIntentView[],
  expectedInvoiceTotal?: string | null,
  reconciled?: boolean,
): InvoiceCollectionSummary {
  if (intents.length === 0) {
    return {
      badge: null,
      activeIntent: null,
      latestIntent: null,
      paidTotal: '0',
      expectedTotal: normalizeCollectionAmount(expectedInvoiceTotal),
    };
  }

  const sorted = intents.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

  let paidSum = money('0');
  for (const intent of sorted) {
    if (intent.status === 'paid') {
      paidSum = paidSum.plus(money(intent.paidAmount ?? intent.amount));
    } else if (intent.status === 'partial' && intent.paidAmount) {
      paidSum = paidSum.plus(money(intent.paidAmount));
    }
  }

  const latestIntent = sorted[0] ?? null;
  const activeIntent =
    sorted.find((i) => i.status === 'pending' || i.status === 'partial') ??
    sorted.find((i) => i.status === 'paid') ??
    latestIntent;
  const normalizedExpected = normalizeCollectionAmount(expectedInvoiceTotal);

  if (reconciled && paidSum.gt(0)) {
    return {
      badge: 'reconciled',
      activeIntent,
      latestIntent,
      paidTotal: paidSum.toDecimalPlaces(2).toFixed(),
      expectedTotal: normalizedExpected,
    };
  }

  if (paidSum.gt(0)) {
    const isFull =
      normalizedExpected === null
        ? activeIntent?.status !== 'partial'
        : paidSum.gte(money(normalizedExpected));
    return {
      badge: isFull ? 'paid' : 'partial',
      activeIntent,
      latestIntent,
      paidTotal: paidSum.toDecimalPlaces(2).toFixed(),
      expectedTotal: normalizedExpected,
    };
  }

  if (intents.some((i) => i.status === 'pending')) {
    return {
      badge: 'pending',
      activeIntent,
      latestIntent,
      paidTotal: '0',
      expectedTotal: normalizedExpected,
    };
  }

  if (intents.some((i) => i.status === 'expired')) {
    return {
      badge: 'expired',
      activeIntent,
      latestIntent,
      paidTotal: '0',
      expectedTotal: normalizedExpected,
    };
  }

  return {
    badge: 'cancelled',
    activeIntent,
    latestIntent,
    paidTotal: '0',
    expectedTotal: normalizedExpected,
  };
}

/**
 * Finds the active Virtual Account assigned to a partner or invoice reference.
 */
export function findActiveVirtualAccount(
  vas: readonly VirtualAccountAssignmentView[],
  scopeKind: VirtualAccountScopeKindKey,
  referenceId: string,
): VirtualAccountAssignmentView | null {
  return vas.find((va) => va.status === 'active' && va.scopeKind === scopeKind && va.referenceId === referenceId) ?? null;
}

/**
 * Builds a deterministic, human-verifiable payment instruction snippet (never AI-invented)
 * that can be appended to a payment reminder closing alongside Ly's wording.
 * Strictly excludes offline `sandbox` links and virtual accounts so fake local URLs or
 * sandbox VA numbers are never sent to real customers.
 */
export function buildReminderCollectionSnippet(params: {
  locale: 'vi' | 'en';
  paymentUrl?: string | null;
  paymentProvider?: PaymentCollectionProviderKey | null;
  va?: Pick<VirtualAccountAssignmentView, 'provider' | 'bankCode' | 'accountNumber' | 'accountName' | 'dispatchStatus'> | null;
}): string {
  const parts: string[] = [];
  if (params.paymentUrl && params.paymentProvider === 'tingee') {
    parts.push(
      params.locale === 'vi'
        ? `Liên kết thanh toán nhanh (QR/Tingee): ${params.paymentUrl}`
        : `Quick payment link (QR/Tingee): ${params.paymentUrl}`,
    );
  }
  if (
    params.va &&
    params.va.provider === 'tingee' &&
    params.va.dispatchStatus !== 'queued' &&
    params.va.dispatchStatus !== 'failed' &&
    !params.va.accountNumber.startsWith('PENDING-')
  ) {
    parts.push(
      params.locale === 'vi'
        ? `Hoặc chuyển khoản vào tài khoản định danh (VA): ${params.va.bankCode} - ${params.va.accountNumber} (${params.va.accountName}).`
        : `Or transfer to your dedicated Virtual Account (VA): ${params.va.bankCode} - ${params.va.accountNumber} (${params.va.accountName}).`,
    );
  }
  return parts.join('\n');
}

/**
 * Maps a collection tracking badge to @ludy/ui Badge variant for WCAG 2.2 AA contrast.
 */
export function collectionBadgeVariant(badge: CollectionTrackingBadge): 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' | 'brand' {
  switch (badge) {
    case 'paid':
    case 'reconciled':
      return 'brand';
    case 'partial':
      return 'warning';
    case 'pending':
      return 'secondary';
    case 'expired':
      return 'outline';
    case 'cancelled':
      return 'destructive';
  }
}

export function bankDisplayName(bankCode: string): string {
  return TINGEE_BANK_CODES.find((b) => b.code === bankCode)?.name ?? bankCode;
}
