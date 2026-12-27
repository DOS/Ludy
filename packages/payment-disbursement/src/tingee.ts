// SPDX-License-Identifier: AGPL-3.0-only
// Isolated Tingee Chi ho (supplier batch payout) adapter.
// Every outbound HTTP request uses caller-supplied allowlistedFetch bound strictly to TINGEE_DISBURSEMENT_HOSTS.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  PaymentDisbursementError,
  assertDisbursementItem,
  assertIdempotencyKey,
  assertPositiveVndAmount,
  sanitizeProviderCode,
  type AllowlistedFetch,
  type DisbursementBatchRequest,
  type DisbursementItemResult,
  type DisbursementStatusResult,
  type DisbursementWebhookNotice,
  type DisbursementWebhookVerdict,
  type PaymentDisbursementProvider,
} from './index.ts';

export const TINGEE_DISBURSEMENT_PRODUCTION_HOST = 'open-api.tingee.vn';
export const TINGEE_DISBURSEMENT_UAT_HOST = 'uat-open-api.tingee.vn';
export const TINGEE_DISBURSEMENT_HOSTS: readonly string[] = [
  TINGEE_DISBURSEMENT_PRODUCTION_HOST,
  TINGEE_DISBURSEMENT_UAT_HOST,
];

const DISBURSEMENT_TRANSFER_PATH = '/v1/disbursement/transfer';
const DISBURSEMENT_STATUS_PATH = '/v1/disbursement/status';

const MAX_ANSWER_BYTES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;
export const TINGEE_DISBURSEMENT_WEBHOOK_REPLAY_WINDOW_MS = 5 * 60_000;

const TINGEE_SIGNATURE_HEX = /^[0-9a-fA-F]{128}$/;

// Batch-stopping pre-auth refusal codes verified against Tingee public docs (ADR-0039):
// 90/91: timestamp/clock skew rejected before execution; 92: Client ID rejected; 97: invalid signature (except duplicate request).
const TINGEE_BATCH_STOP_PREAUTH_CODES = new Set(['90', '91', '92', '97']);

// Per-item documented definitive pre-execution refusal codes (strict allowlist).
// Only add a code here after verifying against Tingee's official disbursement Open API spec that it guarantees
// the transfer was never accepted or executed. Unknown codes (such as '99'), HTTP 409, empty code, and non-JSON 4xx
// must map to 'ambiguous' so the live-item unique index is never released on a non-definitive refusal.
const TINGEE_DEFINITIVE_ITEM_REFUSAL_CODES = new Set<string>([]);

export interface TingeeDisbursementOptions {
  readonly allowlistedFetch: AllowlistedFetch;
  readonly now?: () => Date;
  readonly host?: typeof TINGEE_DISBURSEMENT_PRODUCTION_HOST | typeof TINGEE_DISBURSEMENT_UAT_HOST;
  readonly timeoutMs?: number;
}

interface TingeeDisbursementCredential {
  readonly clientId: string;
  readonly secretToken: string;
}

const hasControlCharacter = (text: string): boolean =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

export function parseTingeeDisbursementSecret(secret: string): TingeeDisbursementCredential {
  let value: unknown;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new PaymentDisbursementError('config', 'tingee disbursement: stored credential is not readable');
  }
  if (!isRecord(value)) {
    throw new PaymentDisbursementError('config', 'tingee disbursement: stored credential is not readable');
  }
  const { clientId, secretToken } = value;
  const fine = (v: unknown): v is string =>
    typeof v === 'string' && v.length >= 1 && v.length <= 200 && v === v.trim() && !hasControlCharacter(v);
  if (!fine(clientId) || !fine(secretToken)) {
    throw new PaymentDisbursementError('config', 'tingee disbursement: stored credential is not readable');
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
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    return null;
  }
  return utc - VIETNAM_OFFSET_MS;
}

export function signTingeeDisbursementPayload(
  secretToken: string,
  timestamp: string,
  body: Uint8Array | string,
): string {
  const mac = createHmac('sha512', secretToken).update(`${timestamp}:`, 'utf8');
  return (typeof body === 'string' ? mac.update(body, 'utf8') : mac.update(body)).digest('hex');
}

export function minifyJsonPreservingNumbers(text: string): string {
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
  // Pre-validate 128-hex format before Buffer.from + timingSafeEqual to avoid RangeError.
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

async function readBoundedResponse(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new PaymentDisbursementError('upstream', 'tingee disbursement: response body too large');
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) {
      throw new PaymentDisbursementError('upstream', 'tingee disbursement: response body too large');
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
      throw new PaymentDisbursementError('upstream', 'tingee disbursement: response body too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const validIsoDate = (raw: unknown): string | undefined =>
  typeof raw === 'string' && !Number.isNaN(Date.parse(raw)) ? raw : undefined;

const validProviderTxId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 128 ? trimmed : undefined;
};

function mapProviderStatus(raw: unknown): 'pending' | 'submitted' | 'succeeded' | 'failed' | 'ambiguous' {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (normalized === 'succeeded' || normalized === 'success' || normalized === 'completed') return 'succeeded';
  if (normalized === 'failed' || normalized === 'rejected' || normalized === 'cancelled') return 'failed';
  if (normalized === 'submitted' || normalized === 'processing') return 'submitted';
  if (normalized === 'pending' || normalized === 'queued') return 'pending';
  return 'ambiguous';
}

export function createTingeeDisbursementProvider(options: TingeeDisbursementOptions): PaymentDisbursementProvider {
  const host = options.host ?? TINGEE_DISBURSEMENT_PRODUCTION_HOST;
  if (!TINGEE_DISBURSEMENT_HOSTS.includes(host)) {
    throw new PaymentDisbursementError('config', 'tingee disbursement: host is not on the allowlist');
  }
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowlistedFetch = options.allowlistedFetch;

  const isTimestampFresh = (timestamp: string, at: Date = now()): boolean => {
    const parsed = parseVietnamStamp(timestamp);
    if (parsed === null) return false;
    return Math.abs(at.getTime() - parsed) <= TINGEE_DISBURSEMENT_WEBHOOK_REPLAY_WINDOW_MS;
  };

  async function postSigned(
    credential: TingeeDisbursementCredential,
    path: string,
    bodyText: string,
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const timestamp = vietnamTimestamp(now(), true);
    const signature = signTingeeDisbursementPayload(credential.secretToken, timestamp, bodyText);
    const url = `https://${host}${path}`;
    const response = await allowlistedFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-id': credential.clientId,
        'x-request-timestamp': timestamp,
        'x-signature': signature,
      },
      body: bodyText,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readBoundedResponse(response);
    let parsed: unknown = null;
    try {
      parsed = parseJsonPreservingAmount(text);
    } catch {
      parsed = null;
    }
    return { status: response.status, json: isRecord(parsed) ? parsed : null };
  }

  return {
    id: 'disbursement_tingee',
    hosts: [host],

    async submitBatch(secret: string, request: DisbursementBatchRequest): Promise<readonly DisbursementItemResult[]> {
      const credential = parseTingeeDisbursementSecret(secret);
      if (!request.items.length) {
        throw new PaymentDisbursementError('config', 'disbursement batch requires at least one item');
      }
      for (const item of request.items) {
        assertDisbursementItem(item);
      }

      const results: DisbursementItemResult[] = [];
      for (let idx = 0; idx < request.items.length; idx++) {
        const item = request.items[idx]!;
        const bodyText = JSON.stringify({
          batchId: request.batchId,
          clientTransactionId: item.idempotencyKey,
          amount: item.amount,
          currency: item.currency,
          bankCode: item.beneficiaryBankCode,
          accountNumber: item.beneficiaryAccountNumber,
          accountName: item.beneficiaryAccountName,
          description: item.description,
        });
        try {
          const { status, json } = await postSigned(credential, DISBURSEMENT_TRANSFER_PATH, bodyText);
          if (status >= 500 || status === 408 || status === 429) {
            results.push({
              idempotencyKey: item.idempotencyKey,
              status: 'ambiguous',
              providerCode: `HTTP_${status}`,
            });
            continue;
          }
          const code = typeof json?.code === 'string' ? json.code : '';
          const message = typeof json?.message === 'string' ? json.message : '';
          const data = isRecord(json?.data) ? json.data : null;
          if (json === null || status < 200 || status >= 300 || code !== '00') {
            const isBatchStopPreAuth =
              status !== 409 &&
              TINGEE_BATCH_STOP_PREAUTH_CODES.has(code) &&
              !(code === '97' && /duplicate/i.test(message));
            if (isBatchStopPreAuth) {
              // Preserve earlier item results (0..idx-1) and mark item idx..end as failed cleanly without stranding in submitting.
              const safeCode = sanitizeProviderCode(code);
              for (let rest = idx; rest < request.items.length; rest++) {
                results.push({
                  idempotencyKey: request.items[rest]!.idempotencyKey,
                  status: 'failed',
                  providerCode: safeCode,
                });
              }
              break;
            }
            if (status !== 409 && TINGEE_DEFINITIVE_ITEM_REFUSAL_CODES.has(code)) {
              results.push({
                idempotencyKey: item.idempotencyKey,
                status: 'failed',
                providerCode: sanitizeProviderCode(code),
              });
              continue;
            }
            results.push({
              idempotencyKey: item.idempotencyKey,
              status: 'ambiguous',
              providerCode: sanitizeProviderCode(code || `HTTP_${status}`),
            });
            continue;
          }
          const providerTxId = validProviderTxId(data?.transactionId) ?? validProviderTxId(data?.providerTxId);
          const mapped = mapProviderStatus(data?.status ?? 'submitted');
          results.push({
            idempotencyKey: item.idempotencyKey,
            status: mapped === 'pending' ? 'submitted' : mapped,
            providerTxId,
            settledAt: validIsoDate(data?.settledAt),
          });
        } catch {
          // Timeouts, resets, and unknown network failures after transmission MUST become ambiguous, never blind retry.
          results.push({
            idempotencyKey: item.idempotencyKey,
            status: 'ambiguous',
            providerCode: 'NETWORK_AMBIGUOUS',
          });
        }
      }
      return results;
    },

    async getDisbursementStatus(secret: string, idempotencyKey: string): Promise<DisbursementStatusResult> {
      const credential = parseTingeeDisbursementSecret(secret);
      const safeKey = assertIdempotencyKey(idempotencyKey);
      const bodyText = JSON.stringify({ clientTransactionId: safeKey });
      const { status, json } = await postSigned(credential, DISBURSEMENT_STATUS_PATH, bodyText);
      if (status >= 500 || status === 408 || status === 429) {
        return { idempotencyKey: safeKey, status: 'ambiguous', providerCode: `HTTP_${status}` };
      }
      const code = typeof json?.code === 'string' ? json.code : '';
      if (code === '92' || code === '97') {
        throw new PaymentDisbursementError('credentials', 'tingee disbursement: credentials rejected', code);
      }
      if (code === '90' || code === '91') {
        throw new PaymentDisbursementError('clock', 'tingee disbursement: clock skew rejected', code);
      }
      const data = isRecord(json?.data) ? json.data : null;
      if (status >= 400 || (code !== '' && code !== '00')) {
        return {
          idempotencyKey: safeKey,
          status: 'ambiguous',
          providerCode: sanitizeProviderCode(code || `HTTP_${status}`),
        };
      }
      const providerTxId = validProviderTxId(data?.transactionId) ?? validProviderTxId(data?.providerTxId);
      return {
        idempotencyKey: safeKey,
        status: mapProviderStatus(data?.status),
        providerTxId,
        providerCode: typeof data?.providerCode === 'string' ? sanitizeProviderCode(data.providerCode) : undefined,
        settledAt: validIsoDate(data?.settledAt),
      };
    },

    isTimestampFresh,

    verifyWebhook(secret: string, notice: DisbursementWebhookNotice, at: Date = now()): DisbursementWebhookVerdict {
      const credential = parseTingeeDisbursementSecret(secret);
      if (!isTimestampFresh(notice.timestamp, at)) {
        return { ok: false, reason: 'timestamp' };
      }
      if (!TINGEE_SIGNATURE_HEX.test(notice.signature)) {
        return { ok: false, reason: 'signature' };
      }
      const rawBytes = typeof notice.rawBody === 'string' ? Buffer.from(notice.rawBody, 'utf8') : notice.rawBody;
      const rawText = typeof notice.rawBody === 'string' ? notice.rawBody : Buffer.from(notice.rawBody).toString('utf8');
      const expectedRaw = signTingeeDisbursementPayload(credential.secretToken, notice.timestamp, rawBytes);
      let matched = sameSignature(expectedRaw, notice.signature);
      if (!matched) {
        const minified = minifyJsonPreservingNumbers(rawText);
        const expectedMin = signTingeeDisbursementPayload(credential.secretToken, notice.timestamp, minified);
        matched = sameSignature(expectedMin, notice.signature);
      }
      if (!matched) {
        return { ok: false, reason: 'signature' };
      }

      let parsed: unknown;
      try {
        parsed = parseJsonPreservingAmount(rawText);
      } catch {
        return { ok: false, reason: 'payload' };
      }
      if (!isRecord(parsed)) {
        return { ok: false, reason: 'payload' };
      }
      if (parsed.clientId !== credential.clientId) {
        return { ok: false, reason: 'client_mismatch' };
      }

      const externalTxId = typeof parsed.transactionId === 'string' ? parsed.transactionId.trim() : '';
      const rawKey = typeof parsed.clientTransactionId === 'string' ? parsed.clientTransactionId.trim() : '';
      const rawStatus = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
      const currency = typeof parsed.currency === 'string' ? parsed.currency.trim().toUpperCase() : 'VND';
      if (!externalTxId || externalTxId.length > 128 || !rawKey || currency !== 'VND') {
        return { ok: false, reason: 'payload' };
      }
      let settledAt: string | undefined;
      if (parsed.settledAt !== undefined && parsed.settledAt !== null) {
        if (typeof parsed.settledAt !== 'string' || Number.isNaN(Date.parse(parsed.settledAt))) {
          return { ok: false, reason: 'payload' };
        }
        settledAt = parsed.settledAt;
      }
      let safeKey: string;
      let amount: string;
      try {
        safeKey = assertIdempotencyKey(rawKey);
        amount = assertPositiveVndAmount(parsed.amount);
      } catch {
        return { ok: false, reason: 'payload' };
      }
      const mappedStatus =
        rawStatus === 'succeeded' || rawStatus === 'success' || rawStatus === 'completed'
          ? 'succeeded'
          : rawStatus === 'failed' || rawStatus === 'rejected'
            ? 'failed'
            : null;
      if (!mappedStatus) {
        return { ok: false, reason: 'payload' };
      }

      const signatureSha512 = createHash('sha512').update(notice.signature.toLowerCase(), 'utf8').digest('hex');
      return {
        ok: true,
        event: {
          externalTxId,
          idempotencyKey: safeKey,
          status: mappedStatus,
          amount,
          currency: 'VND',
          providerCode: typeof parsed.providerCode === 'string' ? sanitizeProviderCode(parsed.providerCode) : undefined,
          settledAt,
          signatureSha512,
        },
      };
    },
  };
}
