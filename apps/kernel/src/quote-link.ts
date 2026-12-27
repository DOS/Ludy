// SPDX-License-Identifier: AGPL-3.0-only
// The public side of quote links (#2694): the quote page sends the link's token and gets the quote document. It runs the migration's definer on the control plane as the API
// login role; the token is the only credential, a bad, expired or revoked token gets the same answer as an unknown one, and nothing else of the org comes back.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  MILESTONE_PAYMENT_CODE_PATTERN,
  QUOTE_CUSTOMER_RESPONSE_NOTE_MAX,
  QUOTE_LOGO_MAX_BYTES,
  QUOTE_LOGO_TYPES,
  QUOTE_PAYMENT_CODE_PATTERN,
  QUOTE_TOKEN_PATTERN,
  sanitizePublicPaymentCollection,
  zPublicMilestoneVietQr,
  zPublicQuoteVietQr,
  zQuotePublicAcceptInput,
  zQuotePublicDeclineInput,
  zQuoteSignBridge,
  type PublicMilestoneVietQr,
  type PublicQuoteMilestone,
  type PublicQuoteVietQr,
  type QuoteCustomerResponseAction,
  type QuoteDeclineReasonCode,
  type QuoteDocument,
  type QuotePublicAcceptResult,
  type QuotePublicDeclineResult,
  type QuoteSignBridge,
} from '@ludy/kernel-contract';
import { money, vietQrForBank } from '@ludy/l10n-vn';
import { DomainError, readVerified, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';
import type { RateLimiter } from './rate-limit.ts';
import { sniffType } from './sniff.ts';

export const QUOTE_VIEWS_PER_MINUTE = 60;
export const QUOTE_ACCEPTS_PER_MINUTE = 10;
export const QUOTE_DECLINES_PER_MINUTE = 10;
// Logo reads (a file read whole, at most QUOTE_LOGO_MAX_BYTES) in flight at once in a process.
export const QUOTE_LOGO_READS_MAX = 8;

const zView = z.strictObject({ token: z.string().regex(QUOTE_TOKEN_PATTERN) });
const noNul = (value: string): boolean => !value.includes('\u0000');
const zAccept = zQuotePublicAcceptInput.refine(
  (v) => noNul(v.acceptedByName) && noNul(v.acceptedNote ?? ''),
  'invalid text',
);
const tokenBucket = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 32);

// Fail-closed sanitizer for local Finance VND VietQR returned by ludy_crm.quote_link_view (#6822).
// Strictly VND only; generates EMVCo VietQR with ONLY the unique transfer code in memo (zero PII)
// and verified NAPAS BIN via vietQrForBank. Returns null if bank BIN is unverified or inputs fail checks.
export function sanitizePublicQuoteVietQr(
  raw: unknown,
  quote: { currency?: string | undefined; total: string; giftCardAppliedAmount?: string | undefined; paymentStatus?: string | undefined },
): PublicQuoteVietQr | null {
  if ((quote.currency ?? 'VND') !== 'VND') return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = obj.status === 'paid' ? 'paid' : obj.status === 'pending' ? 'pending' : null;
  if (!status) return null;
  const transferCode = typeof obj.transferCode === 'string' ? obj.transferCode.trim().toUpperCase() : '';
  if (!QUOTE_PAYMENT_CODE_PATTERN.test(transferCode)) return null;
  if (obj.currency !== 'VND') return null;
  const rawAmount = typeof obj.amount === 'string' ? obj.amount.trim() : '';
  if (!/^\d{1,16}(\.\d{1,4})?$/.test(rawAmount)) return null;
  let normalizedAmount: string;
  try {
    const parsedAmount = money(rawAmount);
    const rawDue = money(quote.total).minus(money(quote.giftCardAppliedAmount ?? '0'));
    const expectedDue = rawDue.lessThan(0) ? money('0') : rawDue;
    if (parsedAmount.lessThanOrEqualTo(0) || !parsedAmount.equals(expectedDue)) return null;
    normalizedAmount = parsedAmount.toFixed();
  } catch {
    return null;
  }
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.length > 0 && obj.paidAt.length <= 64 ? obj.paidAt : null;
  if (status === 'paid') {
    const parsed = zPublicQuoteVietQr.safeParse({
      status: 'paid',
      transferCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt,
    });
    return parsed.success ? parsed.data : null;
  }
  if (quote.paymentStatus === 'paid') return null;
  const rawCandidates: Array<{ bankCode: string; accountNumber: string }> = [];
  if (Array.isArray(obj.candidates)) {
    for (const entry of obj.candidates) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const bankCode = typeof item.bankCode === 'string' ? item.bankCode.trim().toUpperCase() : '';
      const accountNumber = typeof item.accountNumber === 'string' ? item.accountNumber.replace(/\s+/g, '') : '';
      if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
    }
  } else {
    const bankCode = typeof obj.bankCode === 'string' ? obj.bankCode.trim().toUpperCase() : '';
    const accountNumber = typeof obj.accountNumber === 'string' ? obj.accountNumber.replace(/\s+/g, '') : '';
    if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
  }
  for (const candidate of rawCandidates) {
    const qrData = vietQrForBank(candidate.bankCode, {
      accountNumber: candidate.accountNumber,
      amount: normalizedAmount,
      memo: transferCode,
    });
    if (!qrData) continue;
    const parsed = zPublicQuoteVietQr.safeParse({
      status: 'pending',
      transferCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: candidate.bankCode,
      accountNumber: candidate.accountNumber,
      qrData,
      paidAt: null,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}

// Fail-closed sanitizer for per-milestone VND VietQR on public quote, order, and customer-portal views (#12627).
// Strictly VND only; generates EMVCo VietQR with ONLY the unique LDYM transfer code in memo (zero PII)
// and verified NAPAS BIN via vietQrForBank. Returns null if bank BIN is unverified, order is cancelled,
// or inputs fail checks.
export function sanitizePublicMilestoneVietQr(
  raw: unknown,
  milestone: { currency?: string | undefined; amount: string; orderStatus?: string | undefined; status?: string | undefined },
): PublicMilestoneVietQr | null {
  if ((milestone.currency ?? 'VND') !== 'VND') return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = obj.status === 'paid' ? 'paid' : obj.status === 'pending' ? 'pending' : null;
  if (!status) return null;
  const transferCode = typeof obj.transferCode === 'string' ? obj.transferCode.trim().toUpperCase() : '';
  if (!MILESTONE_PAYMENT_CODE_PATTERN.test(transferCode)) return null;
  if (obj.currency !== 'VND') return null;
  const rawAmount = typeof obj.amount === 'string' ? obj.amount.trim() : '';
  if (!/^\d{1,16}(\.\d{1,4})?$/.test(rawAmount)) return null;
  let normalizedAmount: string;
  try {
    const parsedAmount = money(rawAmount);
    if (parsedAmount.lessThanOrEqualTo(0) || !parsedAmount.equals(money(milestone.amount))) return null;
    normalizedAmount = parsedAmount.toFixed();
  } catch {
    return null;
  }
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.length > 0 && obj.paidAt.length <= 64 ? obj.paidAt : null;
  if (status === 'paid') {
    const parsed = zPublicMilestoneVietQr.safeParse({
      status: 'paid',
      transferCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt,
    });
    return parsed.success ? parsed.data : null;
  }
  if (milestone.orderStatus === 'cancelled' || milestone.status !== 'pending') return null;
  const rawCandidates: Array<{ bankCode: string; accountNumber: string }> = [];
  if (Array.isArray(obj.candidates)) {
    for (const entry of obj.candidates) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const bankCode = typeof item.bankCode === 'string' ? item.bankCode.trim().toUpperCase() : '';
      const accountNumber = typeof item.accountNumber === 'string' ? item.accountNumber.replace(/\s+/g, '') : '';
      if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
    }
  } else {
    const bankCode = typeof obj.bankCode === 'string' ? obj.bankCode.trim().toUpperCase() : '';
    const accountNumber = typeof obj.accountNumber === 'string' ? obj.accountNumber.replace(/\s+/g, '') : '';
    if (bankCode && accountNumber) rawCandidates.push({ bankCode, accountNumber });
  }
  for (const candidate of rawCandidates) {
    const qrData = vietQrForBank(candidate.bankCode, {
      accountNumber: candidate.accountNumber,
      amount: normalizedAmount,
      memo: transferCode,
    });
    if (!qrData) continue;
    const parsed = zPublicMilestoneVietQr.safeParse({
      status: 'pending',
      transferCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: candidate.bankCode,
      accountNumber: candidate.accountNumber,
      qrData,
      paidAt: null,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}

// null: a malformed body, or a token that names no live link (the same answer either way).
export async function quoteView(runtime: Runtime, body: unknown): Promise<QuoteDocument | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'quote_link' }, input.data.token))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      page:
        | (Omit<QuoteDocument, 'milestones'> & {
            paymentCollection?: unknown;
            vietQr?: unknown;
            milestones?: Array<Omit<PublicQuoteMilestone, 'vietQr'> & { vietQr?: unknown }>;
          })
        | null;
    }>`
      SELECT ludy_crm.quote_link_view(${input.data.token}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const { paymentCollection: rawPc, vietQr: rawVietQr, milestones: rawMilestones, ...rest } = raw;
  const hasMilestones = Array.isArray(rawMilestones) && rawMilestones.length > 0;
  const needsFinance = rawPc !== undefined || rawVietQr !== undefined || hasMilestones;
  const needsSignBridge = rest.status === 'accepted';
  if (!needsFinance && !needsSignBridge) return rest;

  const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'quote_link' }, input.data.token);
  let signBridge: QuoteSignBridge | undefined;
  if (
    needsSignBridge &&
    orgId !== null &&
    runtime.installed('sign') &&
    (await runtime.appEntitled(orgId, 'sign').catch(() => false))
  ) {
    const rawBridge = await runtime
      .orgless(async (db) => {
        const { rows } = await sql<{ bridge: unknown }>`
          SELECT ludy_sign.public_quote_sign_bridge_for_token(${orgId}::uuid, ${input.data.token}) AS bridge
        `.execute(db);
        return rows[0]?.bridge ?? null;
      })
      .catch(() => null);
    const parsedBridge = zQuoteSignBridge.safeParse(rawBridge);
    if (parsedBridge.success) {
      signBridge = parsedBridge.data;
    }
  }

  if (!needsFinance) {
    return {
      ...rest,
      ...(signBridge ? { signBridge } : {}),
    };
  }
  const financeEntitled =
    orgId !== null && runtime.installed('finance') && (await runtime.appEntitled(orgId, 'finance').catch(() => false));
  if (!financeEntitled) {
    return {
      ...rest,
      ...(hasMilestones ? { milestones: rawMilestones.map(({ vietQr: _v, ...m }) => ({ ...m, vietQr: null })) } : {}),
      ...(signBridge ? { signBridge } : {}),
    };
  }
  const rawSanitizedPc = sanitizePublicPaymentCollection(rawPc);
  const paymentCollection =
    rest.paymentStatus !== undefined && rest.paymentStatus !== 'unpaid' && rawSanitizedPc?.status === 'pending'
      ? null
      : rawSanitizedPc;
  const vietQr = sanitizePublicQuoteVietQr(rawVietQr, {
    currency: rest.currency,
    total: rest.total,
    giftCardAppliedAmount: rest.giftCardAppliedAmount,
    paymentStatus: rest.paymentStatus,
  });
  const milestones: PublicQuoteMilestone[] | undefined = hasMilestones
    ? rawMilestones.map(({ vietQr: mVietQr, ...m }) => ({
        ...m,
        vietQr: sanitizePublicMilestoneVietQr(mVietQr, {
          currency: rest.currency,
          amount: m.amount,
          status: m.status,
        }),
      }))
    : undefined;
  return {
    ...rest,
    ...(paymentCollection ? { paymentCollection } : {}),
    ...(vietQr ? { vietQr } : {}),
    ...(milestones ? { milestones } : {}),
    ...(signBridge ? { signBridge } : {}),
  };
}

// The bytes of a logo file as stored, read once and checked: a PNG or a JPEG of at most the allowed size, checked against its hash, and the content has to be the type the row says.
// null for anything else. A store or integrity error is thrown, for the caller to answer (the page's route) or to leave the logo out (the PDF's).
export async function readLogoFile(store: BlobStore, file: { storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: string | number }): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (!(QUOTE_LOGO_TYPES as readonly string[]).includes(file.contentType) || Number(file.sizeBytes) > QUOTE_LOGO_MAX_BYTES) return null;
  const bytes = await readVerified(store, { key: file.storageKey, generation: file.generation, sha256: file.sha256 }, QUOTE_LOGO_MAX_BYTES);
  if (bytes.byteLength > QUOTE_LOGO_MAX_BYTES || sniffType(bytes) !== file.contentType) return null;
  return { bytes, contentType: file.contentType };
}

// The logo of the letterhead of the quote a link names (#2814): the migration's definer says which file it is (that quote's own org only, a PNG or a JPEG, behind the same refusals
// as the page), and readLogoFile reads it. null: a malformed body, a token that names no live link, a quote with no logo, or a file that is not the small image the upload checks let
// in (the same answer for all of them).
export async function quoteLogo(runtime: Runtime, store: BlobStore, body: unknown): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'quote_link' }, input.data.token))) return null;
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ logo: { storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: string | number } | null }>`
      SELECT ludy_crm.quote_link_logo(${input.data.token}) AS logo`.execute(db);
    return rows[0]?.logo ?? null;
  });
  return file ? readLogoFile(store, file) : null;
}

// Public quote direct customer self-accept (#9750): validates token and input shape, checks per-token rate limit
// and ADR-0053 publicPageAllowed (org_app_on + billing entitlement), and executes ludy_crm.quote_link_accept(...)
// atomically on ludy_app (preserving T10 split-role isolation: ludy_app never enters system context; worker
// finalizes sales order creation inside Runtime.execute() and wakes Dy from the emitted zero-PII outbox event).
type SqlAcceptRow =
  | {
      ok: true;
      quoteId: string;
      status: 'accepted';
      subtotal: string;
      vatAmount: string;
      total: string;
      selectedLineNos: number[];
      acceptedByName: string;
      acceptedNote: string | null;
      acceptedAt: string;
    }
  | {
      ok: false;
      code: string;
      httpStatus: number;
      message: string;
    };

export class QuoteAcceptError extends Error {
  readonly code: string;
  readonly status: 400 | 409 | 410 | 422 | 429;
  constructor(code: string, status: 400 | 409 | 410 | 422 | 429, message: string) {
    super(message);
    this.name = 'QuoteAcceptError';
    this.code = code;
    this.status = status;
  }
}

export async function quoteAcceptPublic(
  runtime: Runtime,
  body: unknown,
  options?: { idempotencyKey?: string; tokenLimit?: RateLimiter },
): Promise<QuotePublicAcceptResult | null> {
  const input = zAccept.safeParse(body);
  if (!input.success) {
    throw new DomainError('VALIDATION', 422, 'Dữ liệu chấp nhận báo giá không hợp lệ');
  }
  if (options?.tokenLimit) {
    const decision = options.tokenLimit.take(tokenBucket(input.data.token));
    if (!decision.allowed) {
      throw new DomainError('RATE_LIMITED', 429, 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau');
    }
  }
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'quote_link' }, input.data.token))) return null;
  const note = input.data.acceptedNote === undefined || input.data.acceptedNote === null ? null : input.data.acceptedNote;
  const idem = options?.idempotencyKey ?? null;
  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlAcceptRow | null }>`
      SELECT ludy_crm.quote_link_accept(
        ${input.data.token},
        ${input.data.selectedLineNos}::smallint[],
        ${input.data.acceptedByName},
        ${note},
        ${idem}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!res) return null;
  if (!res.ok) {
    if (res.code === 'QUOTE_REVISION_REQUESTED') {
      throw new DomainError('QUOTE_REVISION_REQUESTED', 409, res.message);
    }
    const status = res.httpStatus === 409 || res.httpStatus === 410 || res.httpStatus === 422 ? res.httpStatus : 400;
    throw new QuoteAcceptError(res.code, status, res.message);
  }
  return {
    quoteId: res.quoteId,
    status: 'accepted',
    subtotal: res.subtotal,
    vatAmount: res.vatAmount,
    total: res.total,
    selectedLineNos: res.selectedLineNos,
    acceptedByName: res.acceptedByName,
    acceptedNote: res.acceptedNote,
    acceptedAt: res.acceptedAt,
  };
}

// Scrubs NUL and ASCII control characters (preserving tabs and newlines), normalizes line breaks, and trims
// customer-supplied public quote feedback before length validation (#11935).
// eslint-disable-next-line no-control-regex
const CUSTOMER_NOTE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function scrubCustomerResponseNote(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = raw.replace(/\r\n?/g, '\n').replace(CUSTOMER_NOTE_CONTROL_RE, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

type SqlDeclineRow =
  | {
      ok: true;
      quoteId: string;
      status: 'sent' | 'declined';
      action: QuoteCustomerResponseAction;
      reasonCode: QuoteDeclineReasonCode;
      note: string | null;
      respondedAt: string;
    }
  | {
      ok: false;
      code: string;
      httpStatus: number;
      message: string;
    };

// Public quote customer decline / revision request (#11935): verifies token shape, per-token-hash rate limit,
// and closed schema BEFORE hitting publicPageAllowed or SQL so malformed payloads never act as a token-existence
// oracle, while all unknown, expired, revoked, off-org, unentitled, or ineligible states return uniform opaque 404 (null).
export async function quoteDeclinePublic(
  runtime: Runtime,
  body: unknown,
  options?: { idempotencyKey?: string; tokenLimit?: RateLimiter },
): Promise<QuotePublicDeclineResult | null> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const rawToken = (body as Record<string, unknown>).token;
  if (typeof rawToken !== 'string' || !QUOTE_TOKEN_PATTERN.test(rawToken)) return null;
  if (options?.tokenLimit) {
    const decision = options.tokenLimit.take(tokenBucket(rawToken));
    if (!decision.allowed) {
      throw new DomainError('RATE_LIMITED', 429, 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau');
    }
  }
  const input = zQuotePublicDeclineInput.safeParse(body);
  if (!input.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin phản hồi báo giá không hợp lệ');
  }
  const scrubbedNote = scrubCustomerResponseNote(input.data.note);
  if (scrubbedNote !== null && scrubbedNote.length > QUOTE_CUSTOMER_RESPONSE_NOTE_MAX) {
    throw new DomainError('VALIDATION', 422, 'Ghi chú tối đa 500 ký tự');
  }
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'quote_link' }, input.data.token))) return null;

  const idem = options?.idempotencyKey ?? null;
  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlDeclineRow | null }>`
      SELECT ludy_crm.quote_link_decline(
        ${input.data.token},
        ${input.data.action},
        ${input.data.reasonCode},
        ${scrubbedNote},
        ${idem}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!res) return null;
  if (!res.ok) {
    throw new DomainError(res.code === 'VALIDATION' ? 'VALIDATION' : 'QUOTE_DECLINE_INVALID', 422, res.message);
  }
  return {
    quoteId: res.quoteId,
    status: res.status,
    action: res.action,
    reasonCode: res.reasonCode,
    note: res.note,
    respondedAt: res.respondedAt,
  };
}
