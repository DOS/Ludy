// SPDX-License-Identifier: AGPL-3.0-only
// Strictly inbound Tingee payment collection adapter (Issue #9532).
// Calls only collection endpoints: dynamic QR/payment links and Virtual Accounts (VA).
// Every outbound HTTP request uses the caller-supplied fetch bound to TINGEE_COLLECTION_HOSTS.
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  PaymentCollectionError,
  type CloseVirtualAccountRequest,
  type CollectionWebhookNotice,
  type CollectionWebhookVerdict,
  type CreatePaymentLinkRequest,
  type CreatePaymentLinkResult,
  type CreateVirtualAccountRequest,
  type CreateVirtualAccountResult,
  type Fetch,
  type PaymentCollectionProvider,
} from './index.ts';

export const TINGEE_COLLECTION_PRODUCTION_HOST = 'open-api.tingee.vn';
export const TINGEE_COLLECTION_UAT_HOST = 'uat-open-api.tingee.vn';
export const TINGEE_COLLECTION_HOSTS: readonly string[] = [TINGEE_COLLECTION_PRODUCTION_HOST];

// Strictly inbound collection paths only.
const CREATE_LINK_PATH = '/v1/payment-gateway/create-link';
const CREATE_VA_PATH = '/v1/va/create';
const CLOSE_VA_PATH = '/v1/va/close';

const MAX_ANSWER_BYTES = 1_000_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;
// +/- 5 minute replay window for inbound webhooks.
export const TINGEE_WEBHOOK_REPLAY_WINDOW_MS = 5 * 60_000;

const TINGEE_SIGNATURE_HEX = /^[0-9a-fA-F]{128}$/;
const POSITIVE_DECIMAL_AMOUNT = /^(?:(?:0\.(?=\d{1,2}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,2})?))$/;

export interface TingeeCollectionOptions {
  fetch: Fetch;
  now?: () => Date;
  host?: typeof TINGEE_COLLECTION_PRODUCTION_HOST | typeof TINGEE_COLLECTION_UAT_HOST;
}

interface TingeeCredential {
  clientId: string;
  secretToken: string;
}

const hasControlCharacter = (text: string): boolean => [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pad = (n: number, width: number): string => String(n).padStart(width, '0');

export function parseTingeeCollectionSecret(secret: string): TingeeCredential {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new PaymentCollectionError('config', 'tingee collection: stored credential is not readable');
  }
  if (!isRecord(value)) {
    throw new PaymentCollectionError('config', 'tingee collection: stored credential is not readable');
  }
  const { clientId, secretToken } = value;
  const fine = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200 && v === v.trim() && !hasControlCharacter(v);
  if (!fine(clientId) || !fine(secretToken)) {
    throw new PaymentCollectionError('config', 'tingee collection: stored credential is not readable');
  }
  return { clientId, secretToken };
}

export function vietnamTimestamp(date: Date, withMillis = true): string {
  const v = new Date(date.getTime() + VIETNAM_OFFSET_MS);
  const base = `${v.getUTCFullYear()}${pad(v.getUTCMonth() + 1, 2)}${pad(v.getUTCDate(), 2)}${pad(v.getUTCHours(), 2)}${pad(v.getUTCMinutes(), 2)}${pad(v.getUTCSeconds(), 2)}`;
  return withMillis ? `${base}${pad(v.getUTCMilliseconds(), 3)}` : base;
}

function parseVietnamStamp(text: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})?$/.exec(text);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  const msPart = m[7] ? Number(m[7]) : 0;
  const utc = Date.UTC(y, mo - 1, d, h, mi, s, msPart);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    return null;
  }
  return utc - VIETNAM_OFFSET_MS;
}

export function signTingeeCollectionPayload(secretToken: string, timestamp: string, body: Uint8Array | string): string {
  const mac = createHmac('sha512', secretToken).update(`${timestamp}:`, 'utf8');
  return (typeof body === 'string' ? mac.update(body, 'utf8') : mac.update(body)).digest('hex');
}

export function minifyJson(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      out += ch;
    }
  }
  return out;
}

function sameSignature(expectedHex: string, givenHex: string): boolean {
  if (!TINGEE_SIGNATURE_HEX.test(givenHex) || !TINGEE_SIGNATURE_HEX.test(expectedHex)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(givenHex, 'hex'));
}

function parseJsonPreservingAmount(text: string): unknown {
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
    key === 'amount' && typeof value === 'number' && typeof context?.source === 'string' ? context.source : value;
  return JSON.parse(text, reviver as unknown as Parameters<typeof JSON.parse>[1]);
}

function normalizePositiveAmount(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!POSITIVE_DECIMAL_AMOUNT.test(trimmed)) return null;
  const parts = trimmed.split('.');
  if (parts[0]!.length > 15) return null;
  return trimmed;
}

async function readBoundedResponse(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new PaymentCollectionError('upstream', 'tingee collection: response body too large');
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) {
      throw new PaymentCollectionError('upstream', 'tingee collection: response body too large');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new PaymentCollectionError('upstream', 'tingee collection: response body too large');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

export function tingeePaymentCollection(options: TingeeCollectionOptions): PaymentCollectionProvider {
  const now = options.now ?? (() => new Date());
  const host = options.host ?? TINGEE_COLLECTION_PRODUCTION_HOST;
  if (host !== TINGEE_COLLECTION_PRODUCTION_HOST && host !== TINGEE_COLLECTION_UAT_HOST) {
    throw new PaymentCollectionError('config', 'tingee collection: host is not allowlisted');
  }

  async function postSigned(credential: TingeeCredential, path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const body = JSON.stringify(payload);
    const timestamp = vietnamTimestamp(now(), true);
    let response: Response;
    try {
      response = await options.fetch(`https://${host}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-client-id': credential.clientId,
          'x-request-timestamp': timestamp,
          'x-signature': signTingeeCollectionPayload(credential.secretToken, timestamp, body),
        },
        body,
      });
    } catch {
      throw new PaymentCollectionError('upstream', 'tingee collection: request did not complete');
    }
    if (!response.ok) {
      throw new PaymentCollectionError('upstream', `tingee collection: HTTP ${response.status}`);
    }
    let parsed: unknown;
    try {
      parsed = parseJsonPreservingAmount(await readBoundedResponse(response));
    } catch (error) {
      if (error instanceof PaymentCollectionError) throw error;
      throw new PaymentCollectionError('upstream', 'tingee collection: invalid JSON response');
    }
    if (!isRecord(parsed)) {
      throw new PaymentCollectionError('upstream', 'tingee collection: unexpected response shape');
    }
    const code = String(parsed.code ?? '');
    if (code !== '00') {
      if (code === '92' || code === '97') {
        throw new PaymentCollectionError('credentials', `tingee collection: credential rejected (code ${code})`, code);
      }
      if (code === '90' || code === '91') {
        throw new PaymentCollectionError('clock', `tingee collection: timestamp rejected (code ${code})`, code);
      }
      if (code === '1001') {
        throw new PaymentCollectionError('rate_limited', 'tingee collection: rate limited (code 1001)', code);
      }
      const safeCode = /^[0-9A-Za-z_-]{1,12}$/.test(code) ? code : null;
      throw new PaymentCollectionError('upstream', `tingee collection: upstream error (code ${safeCode ?? 'unknown'})`, safeCode);
    }
    return isRecord(parsed.data) ? parsed.data : {};
  }

  return {
    id: 'tingee',
    hosts: host === TINGEE_COLLECTION_UAT_HOST ? [TINGEE_COLLECTION_UAT_HOST] : TINGEE_COLLECTION_HOSTS,

    async createLink(secret: string, request: CreatePaymentLinkRequest): Promise<CreatePaymentLinkResult> {
      const credential = parseTingeeCollectionSecret(secret);
      const amount = normalizePositiveAmount(request.amount);
      if (!amount) {
        throw new PaymentCollectionError('config', 'tingee collection: amount must be a positive decimal string');
      }
      const payload: Record<string, unknown> = {
        orderCode: request.orderCode,
        amount,
        currency: request.currency,
        description: request.description,
      };
      if (request.bankCode) payload.bankCode = request.bankCode;
      if (request.expiresAt) payload.expiredAt = vietnamTimestamp(request.expiresAt, false);
      const data = await postSigned(credential, CREATE_LINK_PATH, payload);
      const providerIntentId = typeof data.paymentLinkId === 'string' && data.paymentLinkId.length > 0 ? data.paymentLinkId : request.orderCode;
      const paymentUrl = typeof data.paymentUrl === 'string' ? data.paymentUrl : '';
      const qrData = typeof data.qrCode === 'string' ? data.qrCode : typeof data.qrData === 'string' ? data.qrData : '';
      if (!paymentUrl || !qrData) {
        throw new PaymentCollectionError('upstream', 'tingee collection: create-link response missing paymentUrl or qrCode');
      }
      const virtualAccountNumber = typeof data.accountNumber === 'string' && data.accountNumber.length > 0 ? data.accountNumber : null;
      const bankCode = typeof data.bankCode === 'string' && data.bankCode.length > 0 ? data.bankCode : request.bankCode ?? null;
      let expiresAt: Date | null = request.expiresAt ?? null;
      if (typeof data.expiredAt === 'string') {
        const parsedMs = parseVietnamStamp(data.expiredAt);
        if (parsedMs !== null) expiresAt = new Date(parsedMs);
      }
      return {
        providerIntentId,
        paymentUrl,
        qrData,
        virtualAccountNumber,
        bankCode,
        expiresAt,
      };
    },

    async createVirtualAccount(secret: string, request: CreateVirtualAccountRequest): Promise<CreateVirtualAccountResult> {
      const credential = parseTingeeCollectionSecret(secret);
      const payload: Record<string, unknown> = {
        scopeKind: request.scopeKind,
        referenceId: request.referenceId,
        accountName: request.accountName,
        bankCode: request.bankCode,
        currency: request.currency,
      };
      if (request.expectedAmount !== undefined) {
        const normalized = normalizePositiveAmount(request.expectedAmount);
        if (!normalized) {
          throw new PaymentCollectionError('config', 'tingee collection: expectedAmount must be a positive decimal string');
        }
        payload.expectedAmount = normalized;
      }
      const data = await postSigned(credential, CREATE_VA_PATH, payload);
      const providerVaId = typeof data.vaId === 'string' && data.vaId.length > 0 ? data.vaId : '';
      const accountNumber = typeof data.accountNumber === 'string' && data.accountNumber.length > 0 ? data.accountNumber : '';
      const accountName = typeof data.accountName === 'string' && data.accountName.length > 0 ? data.accountName : request.accountName;
      const bankCode = typeof data.bankCode === 'string' && data.bankCode.length > 0 ? data.bankCode : request.bankCode;
      if (!providerVaId || !accountNumber) {
        throw new PaymentCollectionError('upstream', 'tingee collection: create-va response missing vaId or accountNumber');
      }
      return {
        providerVaId,
        accountNumber,
        accountName,
        bankCode,
      };
    },

    async closeVirtualAccount(secret: string, request: CloseVirtualAccountRequest): Promise<void> {
      const credential = parseTingeeCollectionSecret(secret);
      await postSigned(credential, CLOSE_VA_PATH, {
        vaId: request.providerVaId,
        accountNumber: request.accountNumber,
        bankCode: request.bankCode,
      });
    },

    isTimestampFresh(timestamp: string, nowMs: number): boolean {
      const stampedMs = parseVietnamStamp(timestamp);
      if (stampedMs === null) return false;
      return Math.abs(nowMs - stampedMs) <= TINGEE_WEBHOOK_REPLAY_WINDOW_MS;
    },

    verifyWebhook(secret: string, notice: CollectionWebhookNotice, nowMs: number = now().getTime()): CollectionWebhookVerdict {
      const credential = parseTingeeCollectionSecret(secret);
      if (!this.isTimestampFresh(notice.timestamp, nowMs)) {
        return { ok: false, reason: 'stale_timestamp' };
      }
      if (!TINGEE_SIGNATURE_HEX.test(notice.signature)) {
        return { ok: false, reason: 'invalid_signature' };
      }
      const rawExpected = signTingeeCollectionPayload(credential.secretToken, notice.timestamp, notice.body);
      const rawMatches = sameSignature(rawExpected, notice.signature);

      let decodedText: string;
      let parsed: unknown;
      try {
        decodedText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(notice.body);
        parsed = parseJsonPreservingAmount(decodedText);
      } catch {
        return rawMatches ? { ok: false, reason: 'malformed' } : { ok: false, reason: 'invalid_signature' };
      }

      if (!rawMatches) {
        const minExpected = signTingeeCollectionPayload(credential.secretToken, notice.timestamp, minifyJson(decodedText));
        if (!sameSignature(minExpected, notice.signature)) {
          return { ok: false, reason: 'invalid_signature' };
        }
      }

      if (!isRecord(parsed)) return { ok: false, reason: 'malformed' };
      if (typeof parsed.clientId !== 'string' || parsed.clientId !== credential.clientId) {
        return { ok: false, reason: 'client_mismatch' };
      }
      const externalTxId = typeof parsed.transactionId === 'string' ? parsed.transactionId.trim() : '';
      if (externalTxId.length < 1 || externalTxId.length > 128) {
        return { ok: false, reason: 'malformed' };
      }
      const amount = normalizePositiveAmount(parsed.amount);
      if (!amount) return { ok: false, reason: 'malformed' };
      const currency = parsed.currency === undefined || parsed.currency === 'VND' ? 'VND' : null;
      if (!currency) return { ok: false, reason: 'malformed' };

      let paidAtMs = parseVietnamStamp(typeof parsed.transactionDate === 'string' ? parsed.transactionDate : '');
      if (paidAtMs === null && typeof parsed.paidAt === 'string') {
        const isoMs = Date.parse(parsed.paidAt);
        if (Number.isFinite(isoMs)) paidAtMs = isoMs;
      }
      if (paidAtMs === null) return { ok: false, reason: 'malformed' };

      const referenceId =
        typeof parsed.orderCode === 'string' && parsed.orderCode.trim().length > 0
          ? parsed.orderCode.trim().slice(0, 128)
          : typeof parsed.referenceId === 'string' && parsed.referenceId.trim().length > 0
            ? parsed.referenceId.trim().slice(0, 128)
            : null;
      const accountNumber =
        typeof parsed.accountNumber === 'string' && parsed.accountNumber.trim().length > 0
          ? parsed.accountNumber.trim().slice(0, 64)
          : typeof parsed.vaAccountNumber === 'string' && parsed.vaAccountNumber.trim().length > 0
            ? parsed.vaAccountNumber.trim().slice(0, 64)
            : null;

      return {
        ok: true,
        event: {
          externalTxId,
          amount,
          currency,
          paidAt: new Date(paidAtMs),
          referenceId,
          accountNumber,
          rawPayload: parsed,
        },
      };
    },
  };
}
