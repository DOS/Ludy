// SPDX-License-Identifier: AGPL-3.0-only
// Public edge handlers for Unified Customer Self-Service Hub (/-/customer#<token>, #12389, Wave F3):
// - The SPA reads the opaque 43-char 256-bit base64url token strictly from window.location.hash and posts it
//   in a JSON body (never in URL query/path) to POST /api/customer-portal/view and POST /api/customer-portal/logo.
// - Runs ludy_crm.customer_portal_link_view / customer_portal_link_logo on ludy_app after ADR-0053
//   publicPageAllowedOrg; any bad, expired, revoked, erased, off-org, or unentitled token returns null
//   (uniform opaque 404).
// - Sanitizes each order's optional VND VietQR through sanitizePublicOrderVietQr only when Finance is entitled.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  CUSTOMER_PORTAL_TOKEN_PATTERN,
  zCustomerPortalFeedbackSubmitInput,
  zCustomerPortalPublicHub,
  zCustomerPortalReturnClaimSubmitInput,
  zFeedbackPublicSubmitResult,
  zOrderReturnClaimPublicSubmitResult,
  type CustomerPortalPublicHub,
  type CustomerPortalPublicOrder,
  type FeedbackPublicSubmitResult,
  type OrderReturnClaimPublicSubmitResult,
  type PublicSalesOrderMilestone,
} from '@ludy/kernel-contract';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { mapReturnClaimSqlError, sanitizePublicOrderVietQr } from './order-link.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';
import { readLogoFile, sanitizePublicMilestoneVietQr } from './quote-link.ts';

export const CUSTOMER_PORTAL_VIEWS_PER_MINUTE = 60;
export const CUSTOMER_PORTAL_LOGO_READS_MAX = 8;
export const CUSTOMER_PORTAL_FEEDBACK_SUBMITS_PER_MINUTE = 10;
export const CUSTOMER_PORTAL_RETURN_CLAIM_SUBMITS_PER_MINUTE = 10;

const zView = z.strictObject({
  token: z.string().regex(CUSTOMER_PORTAL_TOKEN_PATTERN),
});

type RawPortalOrder = Omit<CustomerPortalPublicOrder, 'vietQr' | 'milestones'> & {
  vietQr?: unknown;
  milestones?: Array<Omit<PublicSalesOrderMilestone, 'vietQr'> & { vietQr?: unknown }>;
};
type RawPortalHub = Omit<CustomerPortalPublicHub, 'orders'> & { orders: RawPortalOrder[] };

// null: a malformed body, or a token that names no live non-erased link (uniform opaque 404).
export async function customerPortalView(runtime: Runtime, body: unknown): Promise<CustomerPortalPublicHub | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'customer_portal_link' }, input.data.token))) return null;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'crm', kind: 'customer_portal_link' }, input.data.token);
  if (!orgId) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: RawPortalHub | null }>`
      SELECT ludy_crm.customer_portal_link_view(${input.data.token}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const financeEntitled =
    runtime.installed('finance') && (await runtime.appEntitled(orgId, 'finance').catch(() => false));
  const orders: CustomerPortalPublicOrder[] = (Array.isArray(raw.orders) ? raw.orders : []).map((order) => {
    const { vietQr: rawVietQr, milestones: rawMilestones, ...rest } = order;
    if (!financeEntitled) {
      return {
        ...rest,
        vietQr: null,
        ...(Array.isArray(rawMilestones)
          ? { milestones: rawMilestones.map(({ vietQr: _v, ...m }) => ({ ...m, vietQr: null })) }
          : {}),
      };
    }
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
    return { ...rest, vietQr, ...(milestones ? { milestones } : {}) };
  });
  const parsed = zCustomerPortalPublicHub.safeParse({
    ...raw,
    orders,
  });
  return parsed.success ? parsed.data : null;
}

// Seller letterhead logo for the public Unified Customer Self-Service Hub (#12389):
// token in JSON body only, same uniform refusal as customerPortalView.
export async function customerPortalLogo(
  runtime: Runtime,
  store: BlobStore,
  body: unknown,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'customer_portal_link' }, input.data.token))) return null;
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      logo: { storageKey: string; generation: string | null; sha256: string; contentType: string; sizeBytes: string | number } | null;
    }>`
      SELECT ludy_crm.customer_portal_link_logo(${input.data.token}) AS logo
    `.execute(db);
    return rows[0]?.logo ?? null;
  });
  return file ? readLogoFile(store, file) : null;
}

function extractPortalToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = (body as { token?: unknown }).token;
  return typeof raw === 'string' && CUSTOMER_PORTAL_TOKEN_PATTERN.test(raw) ? raw : null;
}

// Reverses the per-token 16-byte XOR mask applied by ludy_crm.customer_portal_link_view(text) so the
// public portal hub never exposes raw internal order/booking UUIDs (#12508).
function unmaskPortalTargetRef(token: string, targetRefHex: string): string {
  const refBytes = Buffer.from(targetRefHex, 'hex');
  const mask = createHash('sha256').update(token, 'utf8').digest().subarray(0, 16);
  const out = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = (refBytes[i] ?? 0) ^ (mask[i] ?? 0);
  }
  const hex = out.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// Inline single-submission CSAT submit directly from the Unified Customer Self-Service Hub (/-/customer#<token>, #12508):
// - Invalid/expired/revoked/erased/off-org token -> uniform null (404).
// - Invalid rating/comment/displayName/targetRef on a live token -> 422 VALIDATION.
export async function customerPortalFeedbackSubmit(
  runtime: Runtime,
  body: unknown,
): Promise<FeedbackPublicSubmitResult | null> {
  const token = extractPortalToken(body);
  if (!token) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'customer_portal_link' }, token))) return null;
  const parsed = zCustomerPortalFeedbackSubmitInput.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin đánh giá không hợp lệ. Vui lòng chọn số sao và kiểm tra nội dung nhập.');
  }
  const d = parsed.data;
  const sourceId = unmaskPortalTargetRef(d.token, d.targetRef);
  const raw = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: unknown }>`
        SELECT ludy_crm.customer_portal_feedback_submit(
          ${d.token},
          ${d.sourceKind},
          ${sourceId}::uuid,
          ${d.rating}::smallint,
          ${d.comment ?? null},
          ${d.publicConsent ?? false},
          ${d.displayName ?? null}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') {
        throw new DomainError('VALIDATION', 422, 'Thông tin đánh giá không hợp lệ');
      }
      throw error;
    }
  });
  if (!raw) return null;
  const checked = zFeedbackPublicSubmitResult.safeParse(raw);
  return checked.success ? checked.data : null;
}

// Inline return/exchange/warranty claim submit directly from the Unified Customer Self-Service Hub (/-/customer#<token>, #12631):
// - Decodes per-token XOR-masked targetRef back to sales_order_id (zero raw UUID exposure).
// - Invalid/expired/revoked/erased/off-org token -> uniform null (404).
// - Undelivered order / duplicate open claim -> 409; invalid fields -> 422.
export async function customerPortalReturnClaimSubmit(
  runtime: Runtime,
  body: unknown,
): Promise<OrderReturnClaimPublicSubmitResult | null> {
  const token = extractPortalToken(body);
  if (!token) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'customer_portal_link' }, token))) return null;
  const parsed = zCustomerPortalReturnClaimSubmitInput.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin yêu cầu đổi/trả/bảo hành không hợp lệ. Vui lòng kiểm tra lại.');
  }
  const d = parsed.data;
  const salesOrderId = unmaskPortalTargetRef(d.token, d.targetRef);
  const raw = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: unknown }>`
        SELECT ludy_crm.customer_portal_return_claim_submit(
          ${d.token},
          ${salesOrderId}::uuid,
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
