// SPDX-License-Identifier: AGPL-3.0-only
// The public side of Sales Order tracking & payment links (#12303, Wave E1):
// The public page (/-/order#<token>) sends the opaque 43-char token in a POST JSON body (never in the URL)
// and receives the zero-PII order document + optional VietQR / Tingee payment instructions.
// Runs ludy_crm.sales_order_link_view / sales_order_link_logo on ludy_app after ADR-0053 publicPageAllowed;
// any bad, expired, revoked, off-org, or unentitled token returns null (uniform opaque 404).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  ORDER_PAYMENT_CODE_PATTERN,
  ORDER_TOKEN_PATTERN,
  sanitizePublicPaymentCollection,
  zOrderReturnClaimPublicSubmitInput,
  zOrderReturnClaimPublicSubmitResult,
  zPublicOrderVietQr,
  type OrderPublicDocument,
  type OrderReturnClaimPublicSubmitResult,
  type PublicOrderVietQr,
  type PublicSalesOrderMilestone,
} from '@ludy/kernel-contract';
import { money, vietQrForBank } from '@ludy/l10n-vn';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';
import { readLogoFile, sanitizePublicMilestoneVietQr } from './quote-link.ts';

export const ORDER_VIEWS_PER_MINUTE = 60;
// Logo reads (a file read whole, at most QUOTE_LOGO_MAX_BYTES) in flight at once in a process.
export const ORDER_LOGO_READS_MAX = 8;
// Public return/exchange/warranty claim submissions per minute per client IP and per token hash (#12631).
export const ORDER_RETURN_CLAIM_SUBMITS_PER_MINUTE = 10;

const zView = z.strictObject({ token: z.string().regex(ORDER_TOKEN_PATTERN) });

// Fail-closed sanitizer for local Finance VND VietQR returned by ludy_crm.sales_order_link_view (#12303).
// Strictly VND only; generates EMVCo VietQR with ONLY the unique LDYDH transfer code in memo (zero PII)
// and verified NAPAS BIN via vietQrForBank. Returns null if bank BIN is unverified, order is cancelled,
// or inputs fail checks.
export function sanitizePublicOrderVietQr(
  raw: unknown,
  order: { currency?: string | undefined; total: string; giftCardAppliedAmount?: string | undefined; status?: string | undefined; paymentStatus?: string | undefined },
): PublicOrderVietQr | null {
  if ((order.currency ?? 'VND') !== 'VND') return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = obj.status === 'paid' ? 'paid' : obj.status === 'pending' ? 'pending' : null;
  if (!status) return null;
  const transferCode = typeof obj.transferCode === 'string' ? obj.transferCode.trim().toUpperCase() : '';
  if (!ORDER_PAYMENT_CODE_PATTERN.test(transferCode)) return null;
  if (obj.currency !== 'VND') return null;
  const rawAmount = typeof obj.amount === 'string' ? obj.amount.trim() : '';
  if (!/^\d{1,16}(\.\d{1,4})?$/.test(rawAmount)) return null;
  let normalizedAmount: string;
  try {
    const parsedAmount = money(rawAmount);
    const rawDue = money(order.total).minus(money(order.giftCardAppliedAmount ?? '0'));
    const expectedDue = rawDue.lessThan(0) ? money('0') : rawDue;
    if (parsedAmount.lessThanOrEqualTo(0) || !parsedAmount.equals(expectedDue)) return null;
    normalizedAmount = parsedAmount.toFixed();
  } catch {
    return null;
  }
  const paidAt = typeof obj.paidAt === 'string' && obj.paidAt.length > 0 && obj.paidAt.length <= 64 ? obj.paidAt : null;
  if (status === 'paid') {
    const parsed = zPublicOrderVietQr.safeParse({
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
  if (order.status === 'cancelled' || order.paymentStatus !== 'unpaid') return null;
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
    const parsed = zPublicOrderVietQr.safeParse({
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
export async function orderView(runtime: Runtime, body: unknown): Promise<OrderPublicDocument | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'order_link' }, input.data.token))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      page:
        | (Omit<OrderPublicDocument, 'paymentCollection' | 'vietQr' | 'milestones'> & {
            paymentCollection?: unknown;
            vietQr?: unknown;
            milestones?: Array<Omit<PublicSalesOrderMilestone, 'vietQr'> & { vietQr?: unknown }>;
          })
        | null;
    }>`
      SELECT ludy_crm.sales_order_link_view(${input.data.token}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const { paymentCollection: rawPc, vietQr: rawVietQr, milestones: rawMilestones, ...rest } = raw;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'order_link' }, input.data.token);
  const financeEntitled =
    orgId !== null && runtime.installed('finance') && (await runtime.appEntitled(orgId, 'finance').catch(() => false));
  if (!financeEntitled) {
    return {
      ...rest,
      paymentCollection: null,
      vietQr: null,
      ...(Array.isArray(rawMilestones)
        ? { milestones: rawMilestones.map(({ vietQr: _v, ...m }) => ({ ...m, vietQr: null })) }
        : {}),
    };
  }
  const rawSanitizedPc = sanitizePublicPaymentCollection(rawPc);
  const paymentCollection =
    (rest.status === 'cancelled' || rest.paymentStatus !== 'unpaid' || rest.hasPartialCollection === true) && rawSanitizedPc?.status === 'pending'
      ? null
      : rawSanitizedPc;
  const vietQr =
    rest.hasPartialCollection === true && rest.paymentStatus !== 'paid'
      ? null
      : sanitizePublicOrderVietQr(rawVietQr, {
          currency: rest.currency,
          total: rest.total,
          giftCardAppliedAmount: rest.giftCardAppliedAmount,
          status: rest.status,
          paymentStatus: rest.paymentStatus,
        });
  const milestones: PublicSalesOrderMilestone[] | undefined = Array.isArray(rawMilestones)
    ? rawMilestones.map(({ vietQr: mVietQr, ...m }) => ({
        ...m,
        vietQr:
          rest.hasPartialCollection === true && m.status !== 'paid'
            ? null
            : sanitizePublicMilestoneVietQr(mVietQr, {
                currency: rest.currency,
                amount: m.amount,
                orderStatus: rest.status,
                status: m.status,
              }),
      }))
    : undefined;
  return {
    ...rest,
    paymentCollection,
    vietQr,
    ...(milestones ? { milestones } : {}),
  };
}

// Seller letterhead logo for the public order tracking/payment page (#12303):
// token in JSON body only, same uniform refusal as orderView.
export async function orderLogo(
  runtime: Runtime,
  store: BlobStore,
  body: unknown,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'order_link' }, input.data.token))) return null;
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      logo: { storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: string | number } | null;
    }>`
      SELECT ludy_crm.sales_order_link_logo(${input.data.token}) AS logo
    `.execute(db);
    return rows[0]?.logo ?? null;
  });
  return file ? readLogoFile(store, file) : null;
}

function extractOrderToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = (body as { token?: unknown }).token;
  return typeof raw === 'string' && ORDER_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function mapReturnClaimSqlError(error: unknown): never {
  const err = error as { code?: string; message?: string } | null;
  const code = err?.code;
  const msg = err?.message ?? '';
  if (code === '23505' || (code === 'P0001' && msg.includes('ORDER_RETURN_CLAIM_ALREADY_OPEN'))) {
    throw new DomainError(
      'ORDER_RETURN_CLAIM_ALREADY_OPEN',
      409,
      'Sản phẩm này đã có một yêu cầu đổi/trả hoặc bảo hành đang mở.',
    );
  }
  if (code === 'P0001' && msg.includes('ORDER_LINE_NOT_DELIVERED')) {
    throw new DomainError(
      'ORDER_LINE_NOT_DELIVERED',
      409,
      'Đơn hàng cần được giao thành công trước khi gửi yêu cầu đổi/trả hoặc bảo hành.',
    );
  }
  if (code === '22023' && msg.includes('CLAIM_QUANTITY_EXCEEDS_DELIVERED')) {
    throw new DomainError(
      'CLAIM_QUANTITY_EXCEEDS_DELIVERED',
      422,
      'Số lượng yêu cầu vượt quá số lượng đã giao của sản phẩm.',
    );
  }
  if (code === '22023' && msg.includes('WARRANTY_NOT_CONFIGURED')) {
    throw new DomainError(
      'WARRANTY_NOT_CONFIGURED',
      422,
      'Dòng sản phẩm này không áp dụng chính sách bảo hành.',
    );
  }
  if (code === '22023' && msg.includes('ORDER_LINE_NOT_FOUND')) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy dòng sản phẩm trên đơn hàng.');
  }
  if (code === '22023') {
    throw new DomainError('VALIDATION', 422, 'Thông tin yêu cầu đổi/trả/bảo hành không hợp lệ.');
  }
  throw error;
}

// Public return/exchange/warranty claim submit from the Order Tracking Page (/-/order#<token>, #12631, Wave H5):
// - Invalid/expired/revoked/erased/off-org token -> uniform null (404).
// - Invalid fields on a live token -> 422 VALIDATION; undelivered order / duplicate open claim -> 409.
export async function orderReturnClaimSubmit(
  runtime: Runtime,
  body: unknown,
): Promise<OrderReturnClaimPublicSubmitResult | null> {
  const token = extractOrderToken(body);
  if (!token) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'order_link' }, token))) return null;
  const parsed = zOrderReturnClaimPublicSubmitInput.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin yêu cầu đổi/trả/bảo hành không hợp lệ. Vui lòng kiểm tra lại.');
  }
  const d = parsed.data;
  const raw = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: unknown }>`
        SELECT ludy_crm.order_return_claim_submit(
          ${d.token},
          ${d.lineNo}::smallint,
          ${d.claimType},
          ${d.quantity}::numeric,
          ${d.reason},
          ${d.evidenceNote ?? null}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error) {
      mapReturnClaimSqlError(error);
    }
  });
  if (!raw) return null;
  const checked = zOrderReturnClaimPublicSubmitResult.safeParse(raw);
  return checked.success ? checked.data : null;
}
