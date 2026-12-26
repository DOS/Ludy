// SPDX-License-Identifier: AGPL-3.0-only
// Offline local sandbox disbursement adapter for docker compose up and CI tests.
// Reaches zero external hosts and requires zero live Tingee credentials (ADR-0027).
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  PaymentDisbursementError,
  assertDisbursementItem,
  assertIdempotencyKey,
  assertPositiveVndAmount,
  sanitizeProviderCode,
  type DisbursementBatchRequest,
  type DisbursementItemResult,
  type DisbursementStatusResult,
  type DisbursementWebhookNotice,
  type DisbursementWebhookVerdict,
  type PaymentDisbursementProvider,
} from './index.ts';
import {
  TINGEE_DISBURSEMENT_WEBHOOK_REPLAY_WINDOW_MS,
  minifyJsonPreservingNumbers,
  signTingeeDisbursementPayload,
} from './tingee.ts';

const SANDBOX_SIGNATURE_HEX = /^[0-9a-fA-F]{128}$/;
const VIETNAM_OFFSET_MS = 7 * 3_600_000;

export interface SandboxDisbursementOptions {
  readonly now?: () => Date;
  readonly defaultSecret?: string;
}

function deterministicTxId(idempotencyKey: string): string {
  const digest = createHash('sha256').update(`sandbox-disbursement:${idempotencyKey}`, 'utf8').digest('hex').slice(0, 16);
  return `SBX-DISB-${digest.toUpperCase()}`;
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

export function createSandboxDisbursementProvider(options: SandboxDisbursementOptions = {}): PaymentDisbursementProvider {
  const now = options.now ?? (() => new Date());
  const defaultSecret = options.defaultSecret ?? 'sandbox-disbursement-secret';
  const ledger = new Map<string, DisbursementStatusResult>();

  const isTimestampFresh = (timestamp: string, at: Date = now()): boolean => {
    const parsed = parseVietnamStamp(timestamp);
    if (parsed === null) return false;
    return Math.abs(at.getTime() - parsed) <= TINGEE_DISBURSEMENT_WEBHOOK_REPLAY_WINDOW_MS;
  };

  return {
    id: 'disbursement_sandbox',
    hosts: [],

    async submitBatch(_secret: string, request: DisbursementBatchRequest): Promise<readonly DisbursementItemResult[]> {
      if (!request.items.length) {
        throw new PaymentDisbursementError('config', 'disbursement batch requires at least one item');
      }
      for (const item of request.items) {
        assertDisbursementItem(item);
      }
      const settledAt = now().toISOString();
      return request.items.map((item) => {
        const txId = deterministicTxId(item.idempotencyKey);
        const upper = item.description.toUpperCase();
        if (upper.includes('SANDBOX_FAIL')) {
          const result: DisbursementItemResult = {
            idempotencyKey: item.idempotencyKey,
            status: 'failed',
            providerTxId: txId,
            providerCode: 'SANDBOX_REJECTED',
          };
          ledger.set(item.idempotencyKey, result);
          return result;
        }
        if (upper.includes('SANDBOX_AMBIGUOUS')) {
          ledger.set(item.idempotencyKey, {
            idempotencyKey: item.idempotencyKey,
            status: 'succeeded',
            providerTxId: txId,
            settledAt,
          });
          return {
            idempotencyKey: item.idempotencyKey,
            status: 'ambiguous',
            providerCode: 'SANDBOX_TIMEOUT',
          };
        }
        ledger.set(item.idempotencyKey, {
          idempotencyKey: item.idempotencyKey,
          status: 'succeeded',
          providerTxId: txId,
          settledAt,
        });
        return {
          idempotencyKey: item.idempotencyKey,
          status: 'submitted',
          providerTxId: txId,
        };
      });
    },

    async getDisbursementStatus(_secret: string, idempotencyKey: string): Promise<DisbursementStatusResult> {
      const safeKey = assertIdempotencyKey(idempotencyKey);
      const existing = ledger.get(safeKey);
      if (existing) return existing;
      return {
        idempotencyKey: safeKey,
        status: 'succeeded',
        providerTxId: deterministicTxId(safeKey),
        settledAt: now().toISOString(),
      };
    },

    isTimestampFresh,

    verifyWebhook(secret: string, notice: DisbursementWebhookNotice, at: Date = now()): DisbursementWebhookVerdict {
      if (!isTimestampFresh(notice.timestamp, at)) {
        return { ok: false, reason: 'timestamp' };
      }
      if (!SANDBOX_SIGNATURE_HEX.test(notice.signature)) {
        return { ok: false, reason: 'signature' };
      }
      const key = secret.trim() || defaultSecret;
      const rawBytes = typeof notice.rawBody === 'string' ? Buffer.from(notice.rawBody, 'utf8') : notice.rawBody;
      const rawText = typeof notice.rawBody === 'string' ? notice.rawBody : Buffer.from(notice.rawBody).toString('utf8');
      const expectedRaw = signTingeeDisbursementPayload(key, notice.timestamp, rawBytes);
      let matched = timingSafeEqual(Buffer.from(expectedRaw, 'hex'), Buffer.from(notice.signature, 'hex'));
      if (!matched) {
        const expectedMin = signTingeeDisbursementPayload(key, notice.timestamp, minifyJsonPreservingNumbers(rawText));
        matched = timingSafeEqual(Buffer.from(expectedMin, 'hex'), Buffer.from(notice.signature, 'hex'));
      }
      if (!matched) {
        return { ok: false, reason: 'signature' };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return { ok: false, reason: 'payload' };
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: 'payload' };
      }
      const rec = parsed as Record<string, unknown>;
      const externalTxId = typeof rec.transactionId === 'string' ? rec.transactionId.trim() : '';
      const rawKey = typeof rec.clientTransactionId === 'string' ? rec.clientTransactionId.trim() : '';
      const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
      if (!externalTxId || !rawKey || (rawStatus !== 'succeeded' && rawStatus !== 'failed')) {
        return { ok: false, reason: 'payload' };
      }
      try {
        const safeKey = assertIdempotencyKey(rawKey);
        const amount = assertPositiveVndAmount(rec.amount);
        const signatureSha512 = createHash('sha512').update(notice.signature.toLowerCase(), 'utf8').digest('hex');
        return {
          ok: true,
          event: {
            externalTxId,
            idempotencyKey: safeKey,
            status: rawStatus,
            amount,
            currency: 'VND',
            providerCode: typeof rec.providerCode === 'string' ? sanitizeProviderCode(rec.providerCode) : undefined,
            settledAt: typeof rec.settledAt === 'string' ? rec.settledAt : undefined,
            signatureSha512,
          },
        };
      } catch {
        return { ok: false, reason: 'payload' };
      }
    },
  };
}
