// SPDX-License-Identifier: AGPL-3.0-only
// Public edge handlers for Unified Customer Self-Service Hub (/-/customer#<token>, #12389, Wave F3):
// - The SPA reads the opaque 43-char 256-bit base64url token strictly from window.location.hash and posts it
//   in a JSON body (never in URL query/path) to POST /api/customer-portal/view and POST /api/customer-portal/logo.
// - Runs ludy_crm.customer_portal_link_view / customer_portal_link_logo on ludy_app after ADR-0053
//   publicPageAllowedOrg; any bad, expired, revoked, erased, off-org, or unentitled token returns null
//   (uniform opaque 404).
// - Sanitizes each order's optional VND VietQR through sanitizePublicOrderVietQr only when Finance is entitled.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  CUSTOMER_PORTAL_TOKEN_PATTERN,
  zCustomerPortalPublicHub,
  type CustomerPortalPublicHub,
  type CustomerPortalPublicOrder,
} from '@ludy/kernel-contract';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { sanitizePublicOrderVietQr } from './order-link.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';
import { readLogoFile } from './quote-link.ts';

export const CUSTOMER_PORTAL_VIEWS_PER_MINUTE = 60;
export const CUSTOMER_PORTAL_LOGO_READS_MAX = 8;

const zView = z.strictObject({
  token: z.string().regex(CUSTOMER_PORTAL_TOKEN_PATTERN),
});

type RawPortalOrder = Omit<CustomerPortalPublicOrder, 'vietQr'> & { vietQr?: unknown };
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
    const { vietQr: rawVietQr, ...rest } = order;
    if (!financeEntitled) {
      return { ...rest, vietQr: null };
    }
    const vietQr =
      rest.hasPartialCollection === true && rest.paymentStatus !== 'paid'
        ? null
        : sanitizePublicOrderVietQr(rawVietQr, {
            currency: rest.currency,
            total: rest.total,
            status: rest.status,
            paymentStatus: rest.paymentStatus,
          });
    return { ...rest, vietQr };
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
