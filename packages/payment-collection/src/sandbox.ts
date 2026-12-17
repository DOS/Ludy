// SPDX-License-Identifier: AGPL-3.0-only
// Offline sandbox payment collection adapter for local docker compose up (Issue #9532).
// Requires zero external accounts or network calls; implements full link, VA, and HMAC-SHA512 webhook flows.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  PaymentCollectionError,
  type CloseVirtualAccountRequest,
  type CollectionWebhookNotice,
  type CollectionWebhookVerdict,
  type CreatePaymentLinkRequest,
  type CreatePaymentLinkResult,
  type CreateVirtualAccountRequest,
  type CreateVirtualAccountResult,
  type PaymentCollectionProvider,
} from './index.ts';
import { TINGEE_WEBHOOK_REPLAY_WINDOW_MS, vietnamTimestamp } from './tingee.ts';

export const SANDBOX_COLLECTION_SECRET = JSON.stringify({
  clientId: 'sandbox-client',
  secretToken: 'sandbox-collection-secret-token',
});

const SANDBOX_SIGNATURE_HEX = /^[0-9a-fA-F]{128}$/;
const POSITIVE_DECIMAL_AMOUNT = /^(?:(?:0\.(?=\d{1,4}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,4})?))$/;

export interface SandboxCollectionOptions {
  baseUrl?: string;
  now?: () => Date;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseSandboxSecret(secret: string): { clientId: string; secretToken: string } {
  const effective = secret.trim().length > 0 ? secret : SANDBOX_COLLECTION_SECRET;
  let parsed: unknown;
  try {
    parsed = JSON.parse(effective);
  } catch {
    throw new PaymentCollectionError('config', 'sandbox collection: stored credential is not readable');
  }
  if (!isRecord(parsed) || typeof parsed.clientId !== 'string' || typeof parsed.secretToken !== 'string' || parsed.clientId.length === 0 || parsed.secretToken.length === 0) {
    throw new PaymentCollectionError('config', 'sandbox collection: stored credential is not readable');
  }
  return { clientId: parsed.clientId, secretToken: parsed.secretToken };
}

function parseStampMs(timestamp: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})$/.exec(timestamp);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  const ms = Number(m[7]);
  const utc = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    return null;
  }
  return utc - 7 * 3_600_000;
}

function deterministicDigits(seed: string, length: number): string {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  let out = '';
  for (let i = 0; i < hex.length && out.length < length; i += 2) {
    const byte = Number.parseInt(hex.slice(i, i + 2), 16);
    out += String(byte % 10);
  }
  return out.padEnd(length, '0');
}

export function signSandboxCollectionWebhook(secretToken: string, timestamp: string, body: Uint8Array | string): string {
  const mac = createHmac('sha512', secretToken).update(`${timestamp}:`, 'utf8');
  return (typeof body === 'string' ? mac.update(body, 'utf8') : mac.update(body)).digest('hex');
}

export function sandboxPaymentCollection(options: SandboxCollectionOptions = {}): PaymentCollectionProvider {
  const baseUrl = (options.baseUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
  const now = options.now ?? (() => new Date());
  const closedVaIds = new Set<string>();

  return {
    id: 'sandbox',
    hosts: [],

    async createLink(secret: string, request: CreatePaymentLinkRequest): Promise<CreatePaymentLinkResult> {
      parseSandboxSecret(secret);
      if (!POSITIVE_DECIMAL_AMOUNT.test(request.amount.trim())) {
        throw new PaymentCollectionError('config', 'sandbox collection: amount must be a positive decimal string');
      }
      const slug = createHash('sha256').update(`${request.orderCode}:${request.amount}:${request.currency}`, 'utf8').digest('hex').slice(0, 16);
      const bankCode = request.bankCode ?? 'MB';
      const virtualAccountNumber = `9999${deterministicDigits(`${bankCode}:${request.orderCode}`, 10)}`;
      return {
        providerIntentId: `sbx_link_${slug}`,
        paymentUrl: `${baseUrl}/sandbox/pay/${slug}`,
        qrData: `VIETQR|${bankCode}|${virtualAccountNumber}|${request.amount}|${request.currency}|${request.orderCode}`,
        virtualAccountNumber,
        bankCode,
        expiresAt: request.expiresAt ?? new Date(now().getTime() + 24 * 3_600_000),
      };
    },

    async createVirtualAccount(secret: string, request: CreateVirtualAccountRequest): Promise<CreateVirtualAccountResult> {
      parseSandboxSecret(secret);
      if (request.expectedAmount !== undefined && !POSITIVE_DECIMAL_AMOUNT.test(request.expectedAmount.trim())) {
        throw new PaymentCollectionError('config', 'sandbox collection: expectedAmount must be a positive decimal string');
      }
      const hash = createHash('sha256').update(`${request.scopeKind}:${request.referenceId}:${request.bankCode}`, 'utf8').digest('hex');
      return {
        providerVaId: `sbx_va_${hash.slice(0, 16)}`,
        accountNumber: `8888${deterministicDigits(hash, 10)}`,
        accountName: request.accountName,
        bankCode: request.bankCode,
      };
    },

    async closeVirtualAccount(secret: string, request: CloseVirtualAccountRequest): Promise<void> {
      parseSandboxSecret(secret);
      closedVaIds.add(request.providerVaId);
    },

    isTimestampFresh(timestamp: string, nowMs: number): boolean {
      const stampedMs = parseStampMs(timestamp);
      if (stampedMs === null) return false;
      return Math.abs(nowMs - stampedMs) <= TINGEE_WEBHOOK_REPLAY_WINDOW_MS;
    },

    verifyWebhook(secret: string, notice: CollectionWebhookNotice, nowMs: number = now().getTime()): CollectionWebhookVerdict {
      const credential = parseSandboxSecret(secret);
      if (!this.isTimestampFresh(notice.timestamp, nowMs)) {
        return { ok: false, reason: 'stale_timestamp' };
      }
      if (!SANDBOX_SIGNATURE_HEX.test(notice.signature)) {
        return { ok: false, reason: 'invalid_signature' };
      }
      const expected = signSandboxCollectionWebhook(credential.secretToken, notice.timestamp, notice.body);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(notice.signature, 'hex'))) {
        return { ok: false, reason: 'invalid_signature' };
      }
      let parsed: unknown;
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(notice.body);
        const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
          key === 'amount' && typeof value === 'number' && typeof context?.source === 'string' ? context.source : value;
        parsed = JSON.parse(text, reviver as unknown as Parameters<typeof JSON.parse>[1]);
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      if (!isRecord(parsed)) return { ok: false, reason: 'malformed' };
      if (typeof parsed.clientId !== 'string' || parsed.clientId !== credential.clientId) {
        return { ok: false, reason: 'client_mismatch' };
      }
      const externalTxId = typeof parsed.transactionId === 'string' ? parsed.transactionId.trim() : '';
      const amount = typeof parsed.amount === 'string' ? parsed.amount.trim() : '';
      if (externalTxId.length < 1 || externalTxId.length > 128 || !POSITIVE_DECIMAL_AMOUNT.test(amount)) {
        return { ok: false, reason: 'malformed' };
      }
      const paidAtMs = typeof parsed.paidAt === 'string' ? Date.parse(parsed.paidAt) : parseStampMs(vietnamTimestamp(new Date(nowMs), true));
      if (paidAtMs === null || !Number.isFinite(paidAtMs)) {
        return { ok: false, reason: 'malformed' };
      }
      const referenceId = typeof parsed.referenceId === 'string' && parsed.referenceId.trim().length > 0 ? parsed.referenceId.trim().slice(0, 128) : null;
      const accountNumber = typeof parsed.accountNumber === 'string' && parsed.accountNumber.trim().length > 0 ? parsed.accountNumber.trim().slice(0, 64) : null;
      return {
        ok: true,
        event: {
          externalTxId,
          amount,
          currency: 'VND',
          paidAt: new Date(paidAtMs),
          referenceId,
          accountNumber,
          rawPayload: parsed,
        },
      };
    },
  };
}
