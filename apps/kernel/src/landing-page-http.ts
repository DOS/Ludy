// SPDX-License-Identifier: AGPL-3.0-only
// Public one-page campaign landing pages, lead capture forms, and self-service mini-catalog VietQR checkout
// (/p/<slug>, /p/<slug>/submit, /p/<slug>/promo-check, /p/<slug>/checkout, /p/<slug>/img/<file>, #12123, #12504).
// Every top-level handler invokes publicPageAllowed / publicPageAllowedOrg directly before running any control-plane
// SQL definer, enforcing org_app_on('social') + billing entitlement (and BOTH social + crm for mini-catalog checkout
// & promo preview) with uniform opaque 404 when disabled or unentitled.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  ATTRIBUTION_CLICK_ID_KINDS,
  LANDING_PAGE_CATALOG_ITEMS_MAX,
  LANDING_PAGE_CATALOG_MAX_QTY_MAX,
  LANDING_PAGE_CONSENT_LINE_VI,
  LANDING_PAGE_CONSENT_VERSION,
  LANDING_PAGE_DEFAULT_FORM_FIELDS,
  LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI,
  LANDING_PAGE_SLUG,
  WEB_CHAT_WIDGET_KEY,
  sanitizeAffiliateCode,
  sanitizeClickIdPair,
  sanitizeReferralCode,
  zPublicVerifiedTestimonial,
  type LandingPageAccent,
  type LandingPageFaq,
  type LandingPageFormFields,
  type PublicVerifiedTestimonial,
} from '@ludy/kernel-contract';
import { DomainError, readVerified, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { ConcurrencySemaphore, PUBLIC_CSS_TOKENS, escapeHtml } from './public-edge.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';

export const LANDING_PAGE_VIEWS_PER_MINUTE = 120;
export const LANDING_PAGE_SUBMITS_PER_MINUTE = 5;
export const LANDING_PAGE_PROMO_CHECKS_PER_MINUTE = 20;
export const LANDING_PAGE_PER_SLUG_PER_MINUTE = 30;
export const LANDING_PAGE_PER_IP_PER_SLUG_PER_HOUR = 10;
export const LANDING_PAGE_SUBMIT_BODY_MAX = 24_576;
export const LANDING_PAGE_IMAGE_MAX_CONCURRENT_READS = 4;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;
const UTM_TOKEN_PATTERN = /^[A-Za-z0-9._:/+-]{1,80}$/;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PROMO_CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;
const GIFT_CARD_CODE_PATTERN = /^[A-Z0-9_-]{4,32}$/;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_IMAGE_SEMAPHORE = new ConcurrencySemaphore({ maxConcurrent: LANDING_PAGE_IMAGE_MAX_CONCURRENT_READS });

function sanitizeUtmToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !UTM_TOKEN_PATTERN.test(trimmed) || /\d{7,}/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeReferrerHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253 || !HOSTNAME_PATTERN.test(host)) return null;
  return host;
}

const noNul = (s: string) => !s.includes('\u0000');
const zOptionalClean = (max: number) =>
  z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().max(max))
    .refine(noNul, 'invalid text')
    .optional();

const zCatalogSelectionItem = z.strictObject({
  itemId: z.string().trim().toLowerCase().regex(UUID),
  quantity: z.coerce.number().int().min(1).max(LANDING_PAGE_CATALOG_MAX_QTY_MAX),
  expectedUnitPrice: z
    .string()
    .trim()
    .regex(/^\d{1,16}(?:\.\d{1,4})?$/)
    .optional(),
});

const zLandingSubmitBody = z.strictObject({
  pageId: z.string().trim().regex(UUID),
  pageUpdatedAt: z.string().trim().min(1).max(64).refine(noNul, 'invalid text'),
  name: zOptionalClean(120),
  email: zOptionalClean(254),
  phone: zOptionalClean(30),
  company: zOptionalClean(160),
  note: zOptionalClean(2000),
  promoCode: zOptionalClean(32),
  referralCode: zOptionalClean(32),
  ref: zOptionalClean(32),
  consent: z.union([z.literal(true), z.literal('on'), z.literal('true'), z.literal('1')]),
  consentVersion: z.literal(LANDING_PAGE_CONSENT_VERSION),
  emailMarketingConsent: z.union([z.boolean(), z.literal('on'), z.literal('true'), z.literal('1'), z.literal('false'), z.literal('0'), z.literal('')]).optional(),
  utm_source: zOptionalClean(120),
  utm_medium: zOptionalClean(120),
  utm_campaign: zOptionalClean(120),
  utm_content: zOptionalClean(120),
  utm_term: zOptionalClean(120),
  utmSource: zOptionalClean(120),
  utmMedium: zOptionalClean(120),
  utmCampaign: zOptionalClean(120),
  utmContent: zOptionalClean(120),
  utmTerm: zOptionalClean(120),
  referrerHost: zOptionalClean(253),
  clickId: zOptionalClean(256),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).optional(),
  click_id: zOptionalClean(256),
  click_id_kind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).optional(),
  fbclid: zOptionalClean(256),
  gclid: zOptionalClean(256),
  ttclid: zOptionalClean(256),
  website: z.string().max(200).optional(),
});

const zLandingPromoPreviewBody = z.strictObject({
  items: z.array(zCatalogSelectionItem).min(1).max(LANDING_PAGE_CATALOG_ITEMS_MAX),
  promoCode: zOptionalClean(32),
  giftCardCode: zOptionalClean(32),
});

const zLandingCheckoutBody = z.strictObject({
  pageId: z.string().trim().regex(UUID),
  pageUpdatedAt: z.string().trim().min(1).max(64).refine(noNul, 'invalid text'),
  items: z.array(zCatalogSelectionItem).min(1).max(LANDING_PAGE_CATALOG_ITEMS_MAX),
  buyerName: zOptionalClean(120),
  name: zOptionalClean(120),
  email: zOptionalClean(254),
  phone: zOptionalClean(30),
  shippingAddress: zOptionalClean(400),
  note: zOptionalClean(500),
  promoCode: zOptionalClean(32),
  giftCardCode: zOptionalClean(32),
  referralCode: zOptionalClean(32),
  ref: zOptionalClean(32),
  affiliateCode: zOptionalClean(32),
  ctv: zOptionalClean(32),
  consent: z.union([z.literal(true), z.literal('on'), z.literal('true'), z.literal('1')]),
  consentVersion: z.literal(LANDING_PAGE_CONSENT_VERSION),
  utm_source: zOptionalClean(120),
  utm_medium: zOptionalClean(120),
  utm_campaign: zOptionalClean(120),
  utm_content: zOptionalClean(120),
  utm_term: zOptionalClean(120),
  utmSource: zOptionalClean(120),
  utmMedium: zOptionalClean(120),
  utmCampaign: zOptionalClean(120),
  utmContent: zOptionalClean(120),
  utmTerm: zOptionalClean(120),
  referrerHost: zOptionalClean(253),
  clickId: zOptionalClean(256),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).optional(),
  click_id: zOptionalClean(256),
  click_id_kind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).optional(),
  fbclid: zOptionalClean(256),
  gclid: zOptionalClean(256),
  ttclid: zOptionalClean(256),
  website: z.string().max(200).optional(),
});

const zLandingRestockWaitlistBody = z.strictObject({
  pageId: z.string().trim().regex(UUID),
  pageUpdatedAt: z.string().trim().min(1).max(64).refine(noNul, 'invalid text'),
  catalogItemId: z.string().trim().toLowerCase().regex(UUID),
  name: zOptionalClean(120),
  email: zOptionalClean(254),
  phone: zOptionalClean(30),
  consent: z.union([z.literal(true), z.literal('on'), z.literal('true'), z.literal('1')]),
  consentVersion: z.literal(LANDING_PAGE_CONSENT_VERSION),
  website: z.string().max(200).optional(),
});

export interface LandingPagePublicCatalogItem {
  id: string;
  sortOrder: number;
  displayTitle: string;
  description: string | null;
  unit: string | null;
  mediaFileId: string | null;
  unitPrice: string;
  flashPriceAmount?: string | null;
  flashStartsAt?: string | null;
  flashEndsAt?: string | null;
  flashActive?: boolean;
  effectivePrice?: string;
  quantityCap?: number | null;
  quantitySold?: number;
  remainingQuantity?: number | null;
  outOfStock?: boolean;
  soldOut?: boolean;
  currency: string;
  vatRate: string;
  maxQty: number;
}

export interface LandingPagePublicView {
  pageId: string;
  pageUpdatedAt: string;
  slug: string;
  orgName: string;
  title: string;
  headline: string;
  subheadline: string | null;
  heroFileId: string | null;
  accent: LandingPageAccent;
  benefits: string[];
  offerTitle: string | null;
  offerHighlight: string | null;
  offerNote: string | null;
  faqs: LandingPageFaq[];
  ctaLabel: string;
  thankYouMessage: string | null;
  formFields: LandingPageFormFields;
  emailOptInEnabled: boolean;
  emailConsentLabel: string | null;
  allowPromoCode?: boolean;
  webChatWidgetKey?: string | null;
  testimonials?: PublicVerifiedTestimonial[];
  catalogEnabled?: boolean;
  checkoutCtaLabel?: string | null;
  catalogItems?: LandingPagePublicCatalogItem[];
}

export interface LandingPagePromoPreviewResult {
  valid: true;
  promoCode: string | null;
  currency: string;
  subtotal: string;
  vatAmount: string;
  discountAmount: string;
  giftCardCode: string | null;
  giftCardAppliedAmount: string;
  total: string;
  amountDue: string;
}

export interface LandingPageCheckoutResult {
  accepted: true;
  orderUrl: string | null;
  orderId: string | null;
  orderNumber: string | null;
  submissionId: string | null;
  status: 'pending_confirmation';
  currency: string | null;
  subtotal: string | null;
  vatAmount: string | null;
  promoCode: string | null;
  promoDiscountAmount: string | null;
  giftCardCode: string | null;
  giftCardAppliedAmount: string | null;
  total: string | null;
  amountDue: string | null;
  paymentCode: string | null;
}

export interface LandingPageUtms {
  readonly utm_source?: string | undefined;
  readonly utm_medium?: string | undefined;
  readonly utm_campaign?: string | undefined;
  readonly utm_content?: string | undefined;
  readonly utm_term?: string | undefined;
  readonly click_id?: string | undefined;
  readonly click_id_kind?: string | undefined;
  readonly fbclid?: string | undefined;
  readonly gclid?: string | undefined;
  readonly ttclid?: string | undefined;
}

export interface LandingPageRenderValues {
  readonly name?: string | undefined;
  readonly buyerName?: string | undefined;
  readonly email?: string | undefined;
  readonly phone?: string | undefined;
  readonly company?: string | undefined;
  readonly shippingAddress?: string | undefined;
  readonly note?: string | undefined;
  readonly promoCode?: string | undefined;
  readonly giftCardCode?: string | undefined;
  readonly consent?: boolean | undefined;
  readonly emailMarketingConsent?: boolean | undefined;
  readonly quantities?: Readonly<Record<string, string>> | undefined;
}

export interface LandingPageRenderState {
  readonly submitted?: boolean | undefined;
  readonly waitlistSubmitted?: boolean | undefined;
  readonly error?: string | undefined;
  readonly waitlistError?: string | undefined;
  readonly values?: LandingPageRenderValues | undefined;
  readonly promoPreview?: LandingPagePromoPreviewResult | null | undefined;
  readonly utms?: LandingPageUtms | undefined;
  readonly referrerHost?: string | null | undefined;
  readonly referralCode?: string | null | undefined;
  readonly affiliateCode?: string | null | undefined;
  readonly turnstileSiteKey?: string | null | undefined;
}

// What a re-rendered form may give back. Values typed into another page (the slug was reassigned, or the
// submission names no page) are all dropped. Consent was given to one page version, so a changed or
// missing version clears both checkboxes.
export function landingValuesForView(
  values: LandingPageRenderValues,
  submitted: { readonly pageId?: unknown; readonly pageUpdatedAt?: unknown },
  view: Pick<LandingPagePublicView, 'pageId' | 'pageUpdatedAt'>,
): LandingPageRenderValues {
  if (typeof submitted.pageId !== 'string' || submitted.pageId.trim() !== view.pageId) return {};
  const version = typeof submitted.pageUpdatedAt === 'string' ? Date.parse(submitted.pageUpdatedAt) : Number.NaN;
  if (version === Date.parse(view.pageUpdatedAt)) return values;
  const { consent: _consent, emailMarketingConsent: _emailMarketingConsent, ...typed } = values;
  return typed;
}

export function isValidLandingSlug(slug: string): boolean {
  return LANDING_PAGE_SLUG.test(slug);
}

export function landingPageCsp(turnstile: boolean, withWebChat = false): string {
  const scriptSources: string[] = [];
  if (withWebChat) scriptSources.push("'self'");
  if (turnstile) scriptSources.push('https://challenges.cloudflare.com');
  return [
    "default-src 'none'",
    "img-src 'self'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(scriptSources.length > 0 ? [`script-src ${scriptSources.join(' ')}`] : []),
    ...(withWebChat ? ["connect-src 'self'"] : []),
    ...(turnstile ? ['frame-src https://challenges.cloudflare.com'] : []),
  ].join('; ');
}

export function extractReferrerHost(referer: string | undefined): string | null {
  if (!referer) return null;
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.trim().toLowerCase();
    return host && host.length <= 253 ? host : null;
  } catch {
    return null;
  }
}

/**
 * Dual-module gate for Mini-Catalog promo preview & checkout (#12504):
 * Requires BOTH `social` and `crm` enabled (`org_app_on`) and billing-entitled (`appEntitled`),
 * returning `false` (mapped to uniform opaque 404) whenever either module is off or unentitled.
 */
export async function landingPageCheckoutAllowed(runtime: Runtime, slug: string): Promise<boolean> {
  if (!isValidLandingSlug(slug)) return false;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'social', kind: 'landing_page' }, slug);
  if (!orgId) return false;
  if (!(await runtime.appOn(orgId, 'crm'))) return false;
  return runtime.appEntitled(orgId, 'crm');
}

/**
 * Extracts `items: [{ itemId, quantity }]` from either a JSON payload or HTML form `qty_<uuid>` fields,
 * returning both the normalized payload (without `qty_*` keys so strict Zod schemas accept it) and
 * the submitted quantity strings for form re-rendering.
 */
export function normalizeLandingCatalogPayload(
  raw: Record<string, unknown> | null,
): { payload: Record<string, unknown>; quantities: Record<string, string> } {
  const payload: Record<string, unknown> = {};
  const quantities: Record<string, string> = {};
  const expectedPrices: Record<string, string> = {};
  const formItems: { itemId: string; quantity: number; expectedUnitPrice?: string }[] = [];
  if (!raw) return { payload, quantities };

  for (const [k, v] of Object.entries(raw)) {
    if (k === 'cf-turnstile-response' || k === 'turnstile') continue;
    if (k.startsWith('price_')) {
      const itemId = k.slice(6).trim().toLowerCase();
      if (UUID.test(itemId) && typeof v === 'string' && v.trim() !== '') {
        expectedPrices[itemId] = v.trim();
      }
      continue;
    }
    if (k.startsWith('qty_')) {
      const itemId = k.slice(4).trim().toLowerCase();
      if (UUID.test(itemId) && typeof v === 'string') {
        const trimmed = v.trim();
        quantities[itemId] = trimmed;
        if (/^[1-9][0-9]{0,2}$/.test(trimmed)) {
          formItems.push({ itemId, quantity: Number.parseInt(trimmed, 10) });
        } else if (trimmed !== '' && trimmed !== '0') {
          // Preserve invalid non-zero quantity so Zod rejects it cleanly instead of silently ignoring.
          formItems.push({ itemId, quantity: Number(trimmed) });
        }
      }
      continue;
    }
    payload[k] = v;
  }
  for (const item of formItems) {
    const p = expectedPrices[item.itemId];
    if (p) item.expectedUnitPrice = p;
  }

  if (!Array.isArray(payload.items) && formItems.length > 0) {
    payload.items = formItems;
  }
  return { payload, quantities };
}

export async function landingPageView(runtime: Runtime, slug: string): Promise<LandingPagePublicView | null> {
  if (!isValidLandingSlug(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'social', kind: 'landing_page' }, slug);
  if (!orgId) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: (LandingPagePublicView & { testimonials?: unknown }) | null }>`SELECT ludy_social.landing_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const hasRawTestimonials = Array.isArray(raw.testimonials) && raw.testimonials.length > 0;
  const needsCrmEntitlement = Boolean(raw.catalogEnabled) || (hasRawTestimonials && runtime.installed('crm'));
  const crmEntitled = needsCrmEntitlement ? await runtime.appEntitled(orgId, 'crm').catch(() => false) : false;
  const testimonials: PublicVerifiedTestimonial[] = [];
  if (hasRawTestimonials && runtime.installed('crm') && crmEntitled) {
    for (const entry of raw.testimonials as unknown[]) {
      const parsed = zPublicVerifiedTestimonial.safeParse(entry);
      if (parsed.success) testimonials.push(parsed.data);
    }
  }
  if (raw.catalogEnabled && !crmEntitled) {
    return { ...raw, catalogEnabled: false, catalogItems: [], testimonials };
  }
  return { ...raw, testimonials };
}

export async function landingPageImage(
  runtime: Runtime,
  store: BlobStore,
  slug: string,
  fileId: string,
  options?: { semaphore?: ConcurrencySemaphore | undefined },
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (!isValidLandingSlug(slug) || !UUID.test(fileId)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'social', kind: 'landing_page' }, slug);
  if (!orgId) return null;
  if (!(await runtime.appEntitled(orgId, 'crm'))) {
    const view = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ page: { heroFileId?: string | null } | null }>`SELECT ludy_social.landing_page_view(${slug}) AS page`.execute(db);
      return rows[0]?.page ?? null;
    });
    if (!view || view.heroFileId !== fileId) return null;
  }
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      storage_key: string;
      generation: string | null;
      sha256: string;
      content_type: string;
      size_bytes: string;
    }>`SELECT storage_key, generation, sha256, content_type, size_bytes FROM ludy_social.landing_page_file(${slug}, ${fileId}::uuid)`.execute(db);
    return rows[0] ?? null;
  });
  const declaredBytes = file ? Number(file.size_bytes) : 0;
  if (!file || !Number.isFinite(declaredBytes) || declaredBytes < 0 || declaredBytes > MAX_IMAGE_BYTES) return null;
  const semaphore = options?.semaphore ?? DEFAULT_IMAGE_SEMAPHORE;
  const bytes = await semaphore.withPermit(() =>
    readVerified(store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 }, Math.min(Math.trunc(declaredBytes), MAX_IMAGE_BYTES)),
  );
  return { bytes, contentType: file.content_type };
}

function normalizeEmailOptIn(raw: unknown): boolean {
  return raw === true || raw === 'on' || raw === 'true' || raw === '1';
}

function cleanSingleLine(val: string | undefined): string | null {
  return val ? val.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim() || null : null;
}

function validateAgainstFields(
  fields: LandingPageFormFields,
  data: { name: string | null; email: string | null; phone: string | null; company: string | null; note: string | null },
  wantsEmailOptIn: boolean,
): void {
  if (fields.name === 'required' && !data.name) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập họ và tên');
  }
  if (fields.phone === 'required' && !data.phone) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập số điện thoại');
  }
  if (fields.email === 'required' && !data.email) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập địa chỉ email');
  }
  if (wantsEmailOptIn && !data.email) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập địa chỉ email để đăng ký nhận email tiếp thị');
  }
  if (fields.company === 'required' && !data.company) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập tên công ty');
  }
  if (fields.note === 'required' && !data.note) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập nội dung cần tư vấn');
  }
  if (!data.phone && !data.email) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng cung cấp ít nhất số điện thoại hoặc email để chúng tôi liên hệ');
  }
  if (data.phone && (!PHONE_PATTERN.test(data.phone) || data.phone.replace(/[^0-9]/g, '').length < 6)) {
    throw new DomainError('VALIDATION', 422, 'Số điện thoại không hợp lệ');
  }
  if (data.email && !z.email().safeParse(data.email).success) {
    throw new DomainError('VALIDATION', 422, 'Địa chỉ email không hợp lệ');
  }
}

export async function landingPageSubmit(
  runtime: Runtime,
  slug: string,
  body: unknown,
): Promise<{ accepted: boolean; submissionId: string | null } | null> {
  if (!isValidLandingSlug(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  // Honeypot trap: silently accept bot submissions without writing to the database.
  if (body && typeof body === 'object' && 'website' in body) {
    const trap = (body as { website?: unknown }).website;
    if (typeof trap === 'string' && trap.trim().length > 0) return { accepted: true, submissionId: null };
  }
  const parsed = zLandingSubmitBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng điền đầy đủ thông tin và đánh dấu đồng ý trước khi gửi');
  }
  const r = parsed.data;
  const view = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: LandingPagePublicView | null }>`SELECT ludy_social.landing_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!view) return null;

  if (r.pageId !== view.pageId) {
    throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng kiểm tra lại thông tin và gửi lại');
  }
  const expectedMs = Date.parse(r.pageUpdatedAt);
  const currentMs = Date.parse(view.pageUpdatedAt);
  if (!Number.isFinite(expectedMs)) {
    throw new DomainError('VALIDATION', 422, 'Thông tin phiên bản trang không hợp lệ');
  }
  if (!Number.isFinite(currentMs) || expectedMs !== currentMs) {
    throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng kiểm tra lại thông tin và gửi lại');
  }

  const fields = view.formFields ?? LANDING_PAGE_DEFAULT_FORM_FIELDS;
  const clean = {
    name: fields.name === 'hidden' ? null : cleanSingleLine(r.name),
    email: fields.email === 'hidden' ? null : cleanSingleLine(r.email)?.toLowerCase() ?? null,
    phone: fields.phone === 'hidden' ? null : cleanSingleLine(r.phone),
    company: fields.company === 'hidden' ? null : cleanSingleLine(r.company),
    note: fields.note === 'hidden' ? null : r.note || null,
  };
  const wantsEmailOptIn = view.emailOptInEnabled && fields.email !== 'hidden' && normalizeEmailOptIn(r.emailMarketingConsent);
  validateAgainstFields(fields, clean, wantsEmailOptIn);

  const rawPromoCode = view.allowPromoCode ? cleanSingleLine(r.promoCode)?.toUpperCase() ?? null : null;
  if (rawPromoCode !== null && !PROMO_CODE_PATTERN.test(rawPromoCode)) {
    throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
  }

  const click = sanitizeClickIdPair(r);
  const payload = {
    pageId: r.pageId,
    pageUpdatedAt: r.pageUpdatedAt,
    name: clean.name,
    email: clean.email,
    phone: clean.phone,
    company: clean.company,
    note: clean.note,
    promoCode: rawPromoCode,
    referralCode: sanitizeReferralCode(r.referralCode ?? r.ref),
    consentVersion: r.consentVersion,
    emailMarketingConsent: wantsEmailOptIn,
    utmSource: sanitizeUtmToken(r.utmSource || r.utm_source),
    utmMedium: sanitizeUtmToken(r.utmMedium || r.utm_medium),
    utmCampaign: sanitizeUtmToken(r.utmCampaign || r.utm_campaign),
    utmContent: sanitizeUtmToken(r.utmContent || r.utm_content),
    utmTerm: sanitizeUtmToken(r.utmTerm || r.utm_term),
    referrerHost: sanitizeReferrerHost(r.referrerHost),
    clickId: click.clickId,
    clickIdKind: click.clickIdKind,
  };

  const id = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        SELECT ludy_social.landing_page_submit(${slug}, ${JSON.stringify(payload)}::jsonb) AS id
      `.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P0001') {
        throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng kiểm tra lại thông tin và gửi lại');
      }
      if (code === 'P0002') {
        throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
      }
      if (code === '22023') throw new DomainError('VALIDATION', 422, 'Thông tin gửi lên không hợp lệ');
      if (code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Trang này đang nhận quá nhiều yêu cầu, hãy thử lại sau');
      throw error;
    }
  });
  return id ? { accepted: true, submissionId: id } : null;
}

export async function landingPagePromoPreview(
  runtime: Runtime,
  slug: string,
  body: unknown,
): Promise<LandingPagePromoPreviewResult | null> {
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  if (!(await landingPageCheckoutAllowed(runtime, slug))) return null;
  const parsed = zLandingPromoPreviewBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng chọn ít nhất 1 sản phẩm với số lượng hợp lệ');
  }
  const seen = new Set<string>();
  for (const item of parsed.data.items) {
    if (seen.has(item.itemId)) {
      throw new DomainError('VALIDATION', 422, 'Danh sách sản phẩm bị trùng lặp');
    }
    seen.add(item.itemId);
  }
  const view = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: LandingPagePublicView | null }>`SELECT ludy_social.landing_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!view || !view.catalogEnabled) return null;
  const rawPromoCode = view.allowPromoCode ? cleanSingleLine(parsed.data.promoCode)?.toUpperCase() ?? null : null;
  if (rawPromoCode !== null && !PROMO_CODE_PATTERN.test(rawPromoCode)) {
    throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
  }
  const rawGiftCardCode = cleanSingleLine(parsed.data.giftCardCode)?.toUpperCase() ?? null;
  if (rawGiftCardCode !== null && !GIFT_CARD_CODE_PATTERN.test(rawGiftCardCode)) {
    throw new DomainError('GIFT_CARD_INVALID', 422, 'Mã thẻ quà tặng không hợp lệ, đã hết hạn hoặc không đủ số dư');
  }
  const payload = {
    items: parsed.data.items,
    promoCode: rawPromoCode,
    giftCardCode: rawGiftCardCode,
  };
  return runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: LandingPagePromoPreviewResult | null }>`
        SELECT ludy_social.landing_page_promo_preview(${slug}, ${JSON.stringify(payload)}::jsonb) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P0001') {
        throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng tải lại và kiểm tra lại');
      }
      if (code === 'P0002') {
        throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
      }
      if (code === 'P0003') {
        throw new DomainError('GIFT_CARD_INVALID', 422, 'Mã thẻ quà tặng không hợp lệ, đã hết hạn hoặc không đủ số dư');
      }
      if (code === 'P0004') {
        throw new DomainError('CATALOG_ITEM_OUT_OF_STOCK', 409, 'Sản phẩm đã hết suất hoặc vượt quá số lượng còn lại');
      }
      if (code === '22023') {
        throw new DomainError('VALIDATION', 422, 'Vui lòng chọn ít nhất 1 sản phẩm hợp lệ');
      }
      throw error;
    }
  });
}

export async function landingPageCheckout(
  runtime: Runtime,
  slug: string,
  body: unknown,
): Promise<LandingPageCheckoutResult | null> {
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  if (!(await landingPageCheckoutAllowed(runtime, slug))) return null;
  // Honeypot trap: silently accept bot submissions without writing to the database.
  if (body && typeof body === 'object' && 'website' in body) {
    const trap = (body as { website?: unknown }).website;
    if (typeof trap === 'string' && trap.trim().length > 0) {
      return {
        accepted: true,
        orderUrl: null,
        orderId: null,
        orderNumber: null,
        submissionId: null,
        status: 'pending_confirmation',
        currency: null,
        subtotal: null,
        vatAmount: null,
        promoCode: null,
        promoDiscountAmount: null,
        giftCardCode: null,
        giftCardAppliedAmount: null,
        total: null,
        amountDue: null,
        paymentCode: null,
      };
    }
  }
  const parsed = zLandingCheckoutBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng chọn sản phẩm, điền thông tin liên hệ và đánh dấu đồng ý trước khi đặt hàng');
  }
  const r = parsed.data;
  const seen = new Set<string>();
  for (const item of r.items) {
    if (seen.has(item.itemId)) {
      throw new DomainError('VALIDATION', 422, 'Danh sách sản phẩm bị trùng lặp');
    }
    seen.add(item.itemId);
  }
  const buyerName = cleanSingleLine(r.buyerName) ?? cleanSingleLine(r.name);
  const email = cleanSingleLine(r.email)?.toLowerCase() ?? null;
  const phone = cleanSingleLine(r.phone);
  const shippingAddress = cleanSingleLine(r.shippingAddress);
  const note = r.note?.trim() || null;

  if (!buyerName) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng nhập họ và tên người nhận');
  }
  if (!phone && !email) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng cung cấp ít nhất số điện thoại hoặc email để xác nhận đơn hàng');
  }
  if (phone && (!PHONE_PATTERN.test(phone) || phone.replace(/[^0-9]/g, '').length < 6)) {
    throw new DomainError('VALIDATION', 422, 'Số điện thoại không hợp lệ');
  }
  if (email && !z.email().safeParse(email).success) {
    throw new DomainError('VALIDATION', 422, 'Địa chỉ email không hợp lệ');
  }
  const view = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: LandingPagePublicView | null }>`SELECT ludy_social.landing_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!view || !view.catalogEnabled) return null;
  if (r.pageId !== view.pageId) {
    throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng tải lại và đặt hàng lại');
  }
  const expectedMs = Date.parse(r.pageUpdatedAt);
  const currentMs = Date.parse(view.pageUpdatedAt);
  if (!Number.isFinite(expectedMs)) {
    throw new DomainError('VALIDATION', 422, 'Thông tin phiên bản trang không hợp lệ');
  }
  if (!Number.isFinite(currentMs) || expectedMs !== currentMs) {
    throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng tải lại và đặt hàng lại');
  }
  const rawPromoCode = view.allowPromoCode ? cleanSingleLine(r.promoCode)?.toUpperCase() ?? null : null;
  if (rawPromoCode !== null && !PROMO_CODE_PATTERN.test(rawPromoCode)) {
    throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
  }
  const rawGiftCardCode = cleanSingleLine(r.giftCardCode)?.toUpperCase() ?? null;
  if (rawGiftCardCode !== null && !GIFT_CARD_CODE_PATTERN.test(rawGiftCardCode)) {
    throw new DomainError('GIFT_CARD_INVALID', 422, 'Mã thẻ quà tặng không hợp lệ, đã hết hạn hoặc không đủ số dư');
  }

  // Generate 256-bit capability token in Node; ONLY its SHA-256 hex digest ever enters Postgres.
  const token = randomBytes(32).toString('base64url');
  const tokenSha256 = createHash('sha256').update(token, 'utf8').digest('hex');

  const click = sanitizeClickIdPair(r);
  const payload = {
    pageId: r.pageId,
    pageUpdatedAt: r.pageUpdatedAt,
    items: r.items,
    buyerName,
    email,
    phone,
    shippingAddress,
    note,
    promoCode: rawPromoCode,
    giftCardCode: rawGiftCardCode,
    referralCode: sanitizeReferralCode(r.referralCode ?? r.ref),
    affiliateCode: sanitizeAffiliateCode(r.affiliateCode ?? r.ctv),
    consentVersion: r.consentVersion,
    utmSource: sanitizeUtmToken(r.utmSource || r.utm_source),
    utmMedium: sanitizeUtmToken(r.utmMedium || r.utm_medium),
    utmCampaign: sanitizeUtmToken(r.utmCampaign || r.utm_campaign),
    utmContent: sanitizeUtmToken(r.utmContent || r.utm_content),
    utmTerm: sanitizeUtmToken(r.utmTerm || r.utm_term),
    referrerHost: sanitizeReferrerHost(r.referrerHost),
    clickId: click.clickId,
    clickIdKind: click.clickIdKind,
  };

  interface CheckoutSqlRow {
    orderId: string;
    orderNumber: string;
    submissionId: string;
    status: 'pending_confirmation';
    currency: string;
    subtotal: string;
    vatAmount: string;
    promoCode: string | null;
    promoDiscountAmount: string;
    giftCardCode: string | null;
    giftCardAppliedAmount: string;
    total: string;
    amountDue: string;
    paymentCode: string | null;
  }

  const row = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: CheckoutSqlRow | null }>`
        SELECT ludy_social.landing_page_checkout(${slug}, ${JSON.stringify(payload)}::jsonb, ${tokenSha256}) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P0001') {
        throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng tải lại và đặt hàng lại');
      }
      if (code === 'P0002') {
        throw new DomainError('PROMO_CODE_INVALID', 422, 'Mã ưu đãi không hợp lệ hoặc đã hết hiệu lực');
      }
      if (code === 'P0003') {
        throw new DomainError('GIFT_CARD_INVALID', 422, 'Mã thẻ quà tặng không hợp lệ, đã hết hạn hoặc không đủ số dư');
      }
      if (code === 'P0004') {
        throw new DomainError('CATALOG_ITEM_OUT_OF_STOCK', 409, 'Sản phẩm đã hết hàng hoặc không đủ số lượng còn lại; vui lòng đăng ký chờ báo có hàng');
      }
      if (code === '22023') {
        throw new DomainError('VALIDATION', 422, 'Thông tin đặt hàng không hợp lệ, vui lòng kiểm tra lại');
      }
      if (code === '54000') {
        throw new DomainError('RATE_LIMITED', 429, 'Trang này đang nhận quá nhiều đơn hàng, hãy thử lại sau');
      }
      if (code === '53000') {
        throw new DomainError('ORDER_PAYMENT_CODE_EXHAUSTED', 503, 'Hệ thống tạm thời quá tải, vui lòng thử lại sau ít phút');
      }
      if (code === '55000') {
        throw new DomainError('ORG_DEFAULT_ENTITY_MISSING', 503, 'Cửa hàng chưa hoàn tất thiết lập đơn vị phát hành để nhận đơn trực tuyến');
      }
      throw error;
    }
  });
  if (!row) return null;
  return {
    accepted: true,
    orderUrl: `/-/order#${token}`,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    submissionId: row.submissionId,
    status: row.status,
    currency: row.currency,
    subtotal: row.subtotal,
    vatAmount: row.vatAmount,
    promoCode: row.promoCode,
    promoDiscountAmount: row.promoDiscountAmount,
    giftCardCode: row.giftCardCode ?? null,
    giftCardAppliedAmount: row.giftCardAppliedAmount ?? '0',
    total: row.total,
    amountDue: row.amountDue ?? row.total,
    paymentCode: row.paymentCode,
  };
}

// Public restock waitlist join for sold-out mini-catalog items (POST /p/:slug/restock-waitlist, #12849, Wave I5).
// Enforces dual-module gate (social + crm) with uniform opaque 404, validates PDPL consent and contact fields,
// delegates to SECURITY DEFINER ludy_social.landing_page_restock_waitlist_join(text, jsonb), and returns
// identical opaque { accepted: true } for both new and already-waiting contacts (zero PII/UUID leak).
export async function landingPageRestockWaitlistJoin(
  runtime: Runtime,
  slug: string,
  body: unknown,
): Promise<{ accepted: true } | null> {
  if (!isValidLandingSlug(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'landing_page' }, slug))) return null;
  if (!(await landingPageCheckoutAllowed(runtime, slug))) return null;
  // Honeypot trap: silently accept bot submissions without writing to the database.
  if (body && typeof body === 'object' && 'website' in body) {
    const trap = (body as { website?: unknown }).website;
    if (typeof trap === 'string' && trap.trim().length > 0) {
      return { accepted: true };
    }
  }
  const parsed = zLandingRestockWaitlistBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError(
      'VALIDATION',
      422,
      'Vui lòng chọn sản phẩm, nhập email hoặc số điện thoại hợp lệ và đánh dấu đồng ý trước khi đăng ký nhận báo có hàng',
    );
  }
  const r = parsed.data;
  const name = cleanSingleLine(r.name);
  const email = cleanSingleLine(r.email)?.toLowerCase() ?? null;
  const phone = cleanSingleLine(r.phone);
  if (!email && !phone) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng cung cấp ít nhất địa chỉ email hoặc số điện thoại để nhận thông báo có hàng');
  }
  if (phone && (!PHONE_PATTERN.test(phone) || phone.replace(/[^0-9]/g, '').length < 6)) {
    throw new DomainError('VALIDATION', 422, 'Số điện thoại không hợp lệ');
  }
  if (email && !z.email().safeParse(email).success) {
    throw new DomainError('VALIDATION', 422, 'Địa chỉ email không hợp lệ');
  }

  const payload = {
    pageId: r.pageId,
    pageUpdatedAt: r.pageUpdatedAt,
    catalogItemId: r.catalogItemId,
    name,
    email,
    phone,
    consentVersion: r.consentVersion,
  };

  return runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: { accepted?: boolean } | null }>`
        SELECT ludy_social.landing_page_restock_waitlist_join(${slug}, ${JSON.stringify(payload)}::jsonb) AS result
      `.execute(db);
      return rows[0]?.result?.accepted === true ? { accepted: true } : null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P0001') {
        throw new DomainError('LANDING_PAGE_STALE', 409, 'Trang vừa được cập nhật, vui lòng tải lại và thử lại');
      }
      if (code === 'P0005') {
        throw new DomainError('CATALOG_ITEM_IN_STOCK', 409, 'Sản phẩm này hiện vẫn còn hàng, bạn có thể đặt mua trực tiếp');
      }
      if (code === '22023') {
        throw new DomainError('VALIDATION', 422, 'Thông tin đăng ký không hợp lệ, vui lòng kiểm tra lại');
      }
      if (code === '54000') {
        throw new DomainError('RATE_LIMITED', 429, 'Trang này đang nhận quá nhiều yêu cầu, hãy thử lại sau');
      }
      throw error;
    }
  });
}

function formatPublicVnDeadline(isoAt: string | null | undefined): string | null {
  if (!isoAt) return null;
  const ms = Date.parse(isoAt);
  if (!Number.isFinite(ms)) return null;
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const min = String(vn.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${min} ${dd}/${mm} (GMT+7)`;
}

function formatPublicPrice(raw: string, currency: string): string {
  const trimmed = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return `${trimmed} ${currency}`;
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart = '0', decPartRaw] = unsigned.split('.');
  const decPart = decPartRaw ? decPartRaw.replace(/0+$/, '') : '';
  const cur = currency.toUpperCase();
  if (cur === 'VND') {
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${negative ? '-' : ''}${grouped}${decPart ? `,${decPart}` : ''} ₫`;
  }
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${decPart ? `.${decPart}` : ''} ${cur}`;
}

const ACCENT_PALETTES: Readonly<
  Record<
    LandingPageAccent,
    {
      bg: string;
      fg: string;
      soft: string;
      softFg: string;
      border: string;
      darkAccent: string;
      darkSoft: string;
      darkSoftFg: string;
      darkBorder: string;
    }
  >
> = {
  brand: {
    bg: '#18181b',
    fg: '#ffffff',
    soft: '#f4f4f5',
    softFg: '#18181b',
    border: '#d4d4d8',
    darkAccent: '#f4f4f5',
    darkSoft: '#27272a',
    darkSoftFg: '#f4f4f5',
    darkBorder: '#3f3f46',
  },
  emerald: {
    bg: '#047857',
    fg: '#ffffff',
    soft: '#ecfdf5',
    softFg: '#064e3b',
    border: '#a7f3d0',
    darkAccent: '#34d399',
    darkSoft: '#064e3b',
    darkSoftFg: '#ecfdf5',
    darkBorder: '#065f46',
  },
  amber: {
    bg: '#b45309',
    fg: '#ffffff',
    soft: '#fffbeb',
    softFg: '#78350f',
    border: '#fde68a',
    darkAccent: '#fbbf24',
    darkSoft: '#451a03',
    darkSoftFg: '#fef3c7',
    darkBorder: '#92400e',
  },
  rose: {
    bg: '#be123c',
    fg: '#ffffff',
    soft: '#fff1f2',
    softFg: '#881337',
    border: '#fecdd3',
    darkAccent: '#fb7185',
    darkSoft: '#4c0519',
    darkSoftFg: '#ffe4e6',
    darkBorder: '#9f1239',
  },
  slate: {
    bg: '#334155',
    fg: '#ffffff',
    soft: '#f8fafc',
    softFg: '#0f172a',
    border: '#cbd5e1',
    darkAccent: '#cbd5e1',
    darkSoft: '#1e293b',
    darkSoftFg: '#f1f5f9',
    darkBorder: '#475569',
  },
};

export function renderLandingPage(
  slug: string,
  view: LandingPagePublicView,
  brand = DEFAULT_BRAND_NAME,
  state: LandingPageRenderState = {},
): string {
  const palette = ACCENT_PALETTES[view.accent] ?? ACCENT_PALETTES.brand;
  const base = `/p/${slug}`;
  const fields = view.formFields ?? LANDING_PAGE_DEFAULT_FORM_FIELDS;
  const values = state.values ?? {};
  const utms = state.utms ?? {};
  const catalogItems = view.catalogEnabled && Array.isArray(view.catalogItems) ? view.catalogItems : [];
  const isCatalogCheckout = catalogItems.length > 0;

  const heroHtml =
    view.heroFileId && UUID.test(view.heroFileId)
      ? `<figure class="hero-media"><img src="${base}/img/${view.heroFileId}" alt="${escapeHtml(view.title)}" loading="eager" decoding="async"></figure>`
      : '';

  const benefitsHtml =
    view.benefits.length > 0
      ? `<section class="card" aria-labelledby="benefits-heading">
<h2 id="benefits-heading">Điểm nổi bật</h2>
<ul class="benefits">${view.benefits.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>
</section>`
      : '';

  const offerHtml =
    view.offerTitle || view.offerHighlight || view.offerNote
      ? `<section class="card offer"${view.offerTitle ? ' aria-labelledby="offer-heading"' : ''}>
${view.offerTitle ? `<h2 id="offer-heading">${escapeHtml(view.offerTitle)}</h2>` : ''}
${view.offerHighlight ? `<p class="offer-highlight">${escapeHtml(view.offerHighlight)}</p>` : ''}
${view.offerNote ? `<p class="offer-note">${escapeHtml(view.offerNote)}</p>` : ''}
</section>`
      : '';

  const faqsHtml =
    view.faqs.length > 0
      ? `<section class="card" aria-labelledby="faq-heading">
<h2 id="faq-heading">Câu hỏi thường gặp</h2>
<div class="faqs">${view.faqs
          .map(
            (faq) =>
              `<details><summary>${escapeHtml(faq.question)}</summary><p>${escapeHtml(faq.answer)}</p></details>`,
          )
          .join('')}</div>
</section>`
      : '';

  const testimonials = Array.isArray(view.testimonials) ? view.testimonials : [];
  const testimonialsHtml =
    testimonials.length > 0
      ? `<section class="card" aria-labelledby="testimonials-heading">
<h2 id="testimonials-heading">Khách hàng đã xác thực nói gì</h2>
<div class="testimonials">${testimonials
          .map((item) => {
            const stars = '★'.repeat(Math.max(4, Math.min(5, item.rating)));
            return `<article class="testimonial-item">
<div class="testimonial-head"><span class="testimonial-stars" aria-label="${item.rating} trên 5 sao">${stars}</span><span class="testimonial-badge">Khách hàng đã xác thực</span></div>
${item.comment ? `<p class="testimonial-quote">${escapeHtml(item.comment)}</p>` : ''}
<p class="testimonial-author">${escapeHtml(item.displayName)}</p>
</article>`;
          })
          .join('')}</div>
</section>`
      : '';

  const renderField = (
    key: keyof LandingPageFormFields,
    label: string,
    type: 'text' | 'email' | 'tel' | 'textarea',
    maxLength: number,
    autocomplete: string,
    val: string | undefined,
  ): string => {
    const mode = fields[key];
    if (mode === 'hidden') return '';
    const req = mode === 'required';
    const safeVal = (val ?? '').slice(0, maxLength);
    const labelHtml = `<label for="lp-${key}">${escapeHtml(label)}${req ? ' <span aria-hidden="true">*</span>' : ''}</label>`;
    if (type === 'textarea') {
      return `<div class="field">${labelHtml}<textarea id="lp-${key}" name="${key}" rows="3" maxlength="${maxLength}"${req ? ' required' : ''}>${escapeHtml(safeVal)}</textarea></div>`;
    }
    return `<div class="field">${labelHtml}<input id="lp-${key}" name="${key}" type="${type}" maxlength="${maxLength}" autocomplete="${autocomplete}"${req ? ' required' : ''} value="${escapeHtml(safeVal)}"></div>`;
  };

  const sanitizedClick = sanitizeClickIdPair(utms);
  const hiddenUtms = [
    ...(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const).map((k) => {
      const v = utms[k];
      return v ? `<input type="hidden" name="${k}" value="${escapeHtml(v.slice(0, 120))}">` : '';
    }),
    sanitizedClick.clickId && sanitizedClick.clickIdKind
      ? `<input type="hidden" name="click_id" value="${escapeHtml(sanitizedClick.clickId)}">\n<input type="hidden" name="click_id_kind" value="${escapeHtml(sanitizedClick.clickIdKind)}">`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const hiddenReferrer = state.referrerHost
    ? `<input type="hidden" name="referrerHost" value="${escapeHtml(state.referrerHost.slice(0, 253))}">`
    : '';
  const sanitizedRef = sanitizeReferralCode(state.referralCode);
  const hiddenReferralCode = sanitizedRef
    ? `<input type="hidden" name="referralCode" value="${escapeHtml(sanitizedRef)}">`
    : '';
  const sanitizedCtv = sanitizeAffiliateCode(state.affiliateCode);
  const hiddenAffiliateCode = sanitizedCtv
    ? `<input type="hidden" name="affiliateCode" value="${escapeHtml(sanitizedCtv)}">`
    : '';

  const promoCodeFieldHtml = view.allowPromoCode
    ? `<div class="field"><label for="lp-promo-code">Mã ưu đãi (tùy chọn)</label><input id="lp-promo-code" name="promoCode" type="text" maxlength="32" autocomplete="off" value="${escapeHtml((values.promoCode ?? '').slice(0, 32))}"></div>`
    : '';

  const emailConsentHtml =
    view.emailOptInEnabled && fields.email !== 'hidden'
      ? `<label class="consent"><input id="lp-email-consent" name="emailMarketingConsent" type="checkbox" value="on"${values.emailMarketingConsent ? ' checked' : ''}><span>${escapeHtml(view.emailConsentLabel || LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI)}</span></label>`
      : '';

  const turnstileWidget = state.turnstileSiteKey
    ? `<div class="turnstile-wrap"><div class="cf-turnstile" data-sitekey="${escapeHtml(state.turnstileSiteKey)}"></div></div>`
    : '';

  const turnstileScript = state.turnstileSiteKey
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';

  const thankYouText = view.thankYouMessage || 'Cảm ơn bạn đã đăng ký. Đội ngũ của chúng tôi sẽ liên hệ lại sớm nhất.';
  const webChatScript =
    view.webChatWidgetKey && WEB_CHAT_WIDGET_KEY.test(view.webChatWidgetKey)
      ? `<script src="/api/web-chat/widget.js" data-widget="${escapeHtml(view.webChatWidgetKey)}" data-source="landing_page" data-slug="${escapeHtml(slug)}" defer></script>`
      : '';

  const checkoutCta = view.checkoutCtaLabel || 'Đặt hàng & Thanh toán VietQR';
  const availableCatalogItems = catalogItems.filter((item) => !item.soldOut);
  const soldOutCatalogItems = catalogItems.filter((item) => item.soldOut === true);
  const defaultSingleQty = availableCatalogItems.length === 1 && catalogItems.length === 1 ? '1' : '0';
  const catalogListHtml = isCatalogCheckout
    ? `<div class="catalog-list" role="group" aria-label="Danh sách sản phẩm đặt hàng">${catalogItems
        .map((item) => {
          const soldOut = item.soldOut === true;
          const flashActive = item.flashActive === true && Boolean(item.flashPriceAmount);
          const effectivePrice = item.effectivePrice ?? (flashActive && item.flashPriceAmount ? item.flashPriceAmount : item.unitPrice);
          const maxQtyAllowed =
            soldOut
              ? 0
              : item.remainingQuantity != null
                ? Math.min(item.maxQty, item.remainingQuantity)
                : item.maxQty;
          const selectedQty = soldOut ? '0' : (values.quantities?.[item.id] ?? defaultSingleQty);
          const imgHtml =
            item.mediaFileId && UUID.test(item.mediaFileId)
              ? `<img class="catalog-thumb" src="${base}/img/${item.mediaFileId}" alt="${escapeHtml(item.displayTitle)}" loading="lazy" decoding="async">`
              : '';
          const vatLabel =
            item.vatRate && item.vatRate !== 'KCT' && item.vatRate !== 'exempt' && item.vatRate !== '0%'
              ? ` (chưa gồm VAT ${item.vatRate})`
              : '';
          const unitSuffix = item.unit ? ` / ${item.unit}` : '';
          const badges: string[] = [];
          if (flashActive) {
            const deadline = formatPublicVnDeadline(item.flashEndsAt);
            badges.push(`<span class="badge-flash">Flash Sale${deadline ? ` · đến ${escapeHtml(deadline)}` : ''}</span>`);
          }
          if (soldOut) {
            badges.push('<span class="badge-soldout">Hết hàng</span>');
          } else if (item.quantityCap != null && item.remainingQuantity != null) {
            badges.push(`<span class="badge-drop">Còn ${item.remainingQuantity}/${item.quantityCap} suất</span>`);
          }
          const badgesHtml = badges.length > 0 ? `<div class="catalog-badges">${badges.join('')}</div>` : '';
          const priceHtml = flashActive
            ? `<div class="catalog-price"><span class="price-flash">${escapeHtml(formatPublicPrice(effectivePrice, item.currency))}</span> <del class="price-old">${escapeHtml(formatPublicPrice(item.unitPrice, item.currency))}</del>${escapeHtml(unitSuffix)}${escapeHtml(vatLabel)}</div>`
            : `<div class="catalog-price">${escapeHtml(formatPublicPrice(effectivePrice, item.currency))}${escapeHtml(unitSuffix)}${escapeHtml(vatLabel)}</div>`;
          return `<div class="catalog-item${imgHtml ? ' has-thumb' : ''}${soldOut ? ' is-sold-out' : ''}">
${imgHtml}
<div class="catalog-meta">
<div class="catalog-title">${escapeHtml(item.displayTitle)}</div>
${badgesHtml}
${item.description ? `<p class="catalog-desc">${escapeHtml(item.description)}</p>` : ''}
${priceHtml}
</div>
<div class="catalog-qty">
<label for="qty-${item.id}">${soldOut ? 'Tạm hết' : 'Số lượng'}</label>
<input id="qty-${item.id}" name="qty_${item.id}" type="number" inputmode="numeric" min="0" max="${maxQtyAllowed}" step="1" value="${escapeHtml(selectedQty)}"${soldOut ? ' disabled' : ''}>${soldOut ? '' : `<input type="hidden" name="price_${item.id}" value="${escapeHtml(effectivePrice)}">`}
</div>
</div>`;
        })
        .join('')}</div>`
    : '';

  const waitlistFormHtml =
    isCatalogCheckout && soldOutCatalogItems.length > 0
      ? `<section class="card waitlist-card" aria-labelledby="waitlist-heading">
<h2 id="waitlist-heading">Báo tôi khi có hàng</h2>
<p class="waitlist-desc">Để lại email hoặc số điện thoại để nhận thông báo sớm nhất khi sản phẩm về thêm suất.</p>
${state.waitlistSubmitted ? '<p class="notice" role="status">Đã ghi nhận đăng ký. Chúng tôi sẽ gửi thông báo ngay khi sản phẩm có hàng trở lại.</p>' : ''}
${state.waitlistError ? `<p class="error" role="alert">${escapeHtml(state.waitlistError)}</p>` : ''}
<form method="post" action="${base}/restock-waitlist">
<div class="hp" aria-hidden="true"><label for="wl-website">Website</label><input id="wl-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="pageId" value="${escapeHtml(view.pageId)}">
<input type="hidden" name="pageUpdatedAt" value="${escapeHtml(view.pageUpdatedAt)}">
<input type="hidden" name="consentVersion" value="${escapeHtml(LANDING_PAGE_CONSENT_VERSION)}">
${
  soldOutCatalogItems.length === 1
    ? `<input type="hidden" name="catalogItemId" value="${escapeHtml(soldOutCatalogItems[0]!.id)}"><p class="waitlist-item-name">Sản phẩm: <strong>${escapeHtml(soldOutCatalogItems[0]!.displayTitle)}</strong></p>`
    : `<div class="field"><label for="wl-item">Sản phẩm quan tâm <span aria-hidden="true">*</span></label><select id="wl-item" name="catalogItemId" required>${soldOutCatalogItems
        .map((it) => `<option value="${escapeHtml(it.id)}">${escapeHtml(it.displayTitle)}</option>`)
        .join('')}</select></div>`
}
<div class="field"><label for="wl-name">Họ và tên (tùy chọn)</label><input id="wl-name" name="name" type="text" maxlength="120" autocomplete="name"></div>
<div class="field"><label for="wl-email">Email nhận thông báo <span aria-hidden="true">*</span></label><input id="wl-email" name="email" type="email" maxlength="254" autocomplete="email" required></div>
<div class="field"><label for="wl-phone">Số điện thoại (tùy chọn)</label><input id="wl-phone" name="phone" type="tel" maxlength="30" autocomplete="tel"></div>
<label class="consent"><input id="wl-consent" name="consent" type="checkbox" value="on" required><span>${escapeHtml(LANDING_PAGE_CONSENT_LINE_VI)}</span></label>
${turnstileWidget}
<button class="promo-btn waitlist-submit" type="submit">Đăng ký nhận báo khi có hàng</button>
</form>
</section>`
      : '';

  const promoPreviewHtml =
    isCatalogCheckout && state.promoPreview
      ? `<div class="summary-box" role="status">
<div class="summary-row"><span>Tạm tính</span><strong>${escapeHtml(formatPublicPrice(state.promoPreview.subtotal, state.promoPreview.currency))}</strong></div>
${state.promoPreview.vatAmount !== '0' ? `<div class="summary-row"><span>Thuế GTGT</span><strong>${escapeHtml(formatPublicPrice(state.promoPreview.vatAmount, state.promoPreview.currency))}</strong></div>` : ''}
${state.promoPreview.discountAmount !== '0' ? `<div class="summary-row summary-discount"><span>Giảm giá${state.promoPreview.promoCode ? ` (${escapeHtml(state.promoPreview.promoCode)})` : ''}</span><strong>-${escapeHtml(formatPublicPrice(state.promoPreview.discountAmount, state.promoPreview.currency))}</strong></div>` : ''}
${state.promoPreview.giftCardAppliedAmount && state.promoPreview.giftCardAppliedAmount !== '0' ? `<div class="summary-row summary-discount"><span>Thẻ quà tặng${state.promoPreview.giftCardCode ? ` (${escapeHtml(state.promoPreview.giftCardCode)})` : ''}</span><strong>-${escapeHtml(formatPublicPrice(state.promoPreview.giftCardAppliedAmount, state.promoPreview.currency))}</strong></div>` : ''}
<div class="summary-row summary-total"><span>Tổng cần thanh toán</span><strong>${escapeHtml(formatPublicPrice(state.promoPreview.amountDue || state.promoPreview.total, state.promoPreview.currency))}</strong></div>
</div>`
      : '';

  const buyerNameVal = (values.buyerName ?? values.name ?? '').slice(0, 120);
  const rightColumnHtml = isCatalogCheckout
    ? `<section class="card form-card" aria-labelledby="form-heading">
<h2 id="form-heading">${escapeHtml(checkoutCta)}</h2>
${state.submitted ? `<p class="notice" role="status">${escapeHtml(thankYouText)}</p>` : ''}
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}
<form method="post" action="${base}/checkout">
<div class="hp" aria-hidden="true"><label for="lp-website">Website</label><input id="lp-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="pageId" value="${escapeHtml(view.pageId)}">
<input type="hidden" name="pageUpdatedAt" value="${escapeHtml(view.pageUpdatedAt)}">
<input type="hidden" name="consentVersion" value="${escapeHtml(LANDING_PAGE_CONSENT_VERSION)}">
${hiddenUtms}
${hiddenReferrer}
${hiddenReferralCode}
${hiddenAffiliateCode}
${catalogListHtml}
${
  view.allowPromoCode
    ? `<div class="field promo-row">
<label for="lp-promo-code">Mã ưu đãi (tùy chọn)</label>
<div class="promo-input-group">
<input id="lp-promo-code" name="promoCode" type="text" maxlength="32" autocomplete="off" value="${escapeHtml((values.promoCode ?? '').slice(0, 32))}">
<button class="promo-btn" type="submit" formaction="${base}/promo-check" formnovalidate>Kiểm tra mã</button>
</div>
</div>`
    : ''
}
<div class="field promo-row">
<label for="lp-gift-card-code">Mã thẻ quà tặng (tùy chọn)</label>
<div class="promo-input-group">
<input id="lp-gift-card-code" name="giftCardCode" type="text" maxlength="32" autocomplete="off" value="${escapeHtml((values.giftCardCode ?? '').slice(0, 32))}">
<button class="promo-btn" type="submit" formaction="${base}/promo-check" formnovalidate>Kiểm tra thẻ</button>
</div>
</div>
${promoPreviewHtml}
<div class="field"><label for="lp-buyer-name">Họ và tên <span aria-hidden="true">*</span></label><input id="lp-buyer-name" name="buyerName" type="text" maxlength="120" autocomplete="name" required value="${escapeHtml(buyerNameVal)}"></div>
<div class="field"><label for="lp-phone">Số điện thoại</label><input id="lp-phone" name="phone" type="tel" maxlength="30" autocomplete="tel" value="${escapeHtml((values.phone ?? '').slice(0, 30))}"></div>
<div class="field"><label for="lp-email">Email</label><input id="lp-email" name="email" type="email" maxlength="254" autocomplete="email" value="${escapeHtml((values.email ?? '').slice(0, 254))}"></div>
<div class="field"><label for="lp-shipping">Địa chỉ giao hàng (tùy chọn)</label><input id="lp-shipping" name="shippingAddress" type="text" maxlength="400" autocomplete="street-address" value="${escapeHtml((values.shippingAddress ?? '').slice(0, 400))}"></div>
<div class="field"><label for="lp-note">Ghi chú đơn hàng (tùy chọn)</label><textarea id="lp-note" name="note" rows="2" maxlength="500">${escapeHtml((values.note ?? '').slice(0, 500))}</textarea></div>
<label class="consent"><input id="lp-consent" name="consent" type="checkbox" value="on" required${values.consent ? ' checked' : ''}><span>${escapeHtml(LANDING_PAGE_CONSENT_LINE_VI)}</span></label>
${turnstileWidget}
<button class="submit" type="submit">${escapeHtml(checkoutCta)}</button>
<p class="checkout-footnote">Đơn hàng sẽ ở trạng thái chờ xác nhận và mở ngay trang mã VietQR để bạn theo dõi.</p>
</form>
</section>${waitlistFormHtml}`
    : `<section class="card form-card" aria-labelledby="form-heading">
<h2 id="form-heading">${escapeHtml(view.ctaLabel)}</h2>
${state.submitted ? `<p class="notice" role="status">${escapeHtml(thankYouText)}</p>` : ''}
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}
<form method="post" action="${base}/submit">
<div class="hp" aria-hidden="true"><label for="lp-website">Website</label><input id="lp-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="pageId" value="${escapeHtml(view.pageId)}">
<input type="hidden" name="pageUpdatedAt" value="${escapeHtml(view.pageUpdatedAt)}">
<input type="hidden" name="consentVersion" value="${escapeHtml(LANDING_PAGE_CONSENT_VERSION)}">
${hiddenUtms}
${hiddenReferrer}
${hiddenReferralCode}
${renderField('name', 'Họ và tên', 'text', 120, 'name', values.name)}
${renderField('phone', 'Số điện thoại', 'tel', 30, 'tel', values.phone)}
${renderField('email', 'Email', 'email', 254, 'email', values.email)}
${renderField('company', 'Công ty / Cửa hàng', 'text', 160, 'organization', values.company)}
${renderField('note', 'Nhu cầu cần tư vấn', 'textarea', 2000, 'off', values.note)}
${promoCodeFieldHtml}
<label class="consent"><input id="lp-consent" name="consent" type="checkbox" value="on" required${values.consent ? ' checked' : ''}><span>${escapeHtml(LANDING_PAGE_CONSENT_LINE_VI)}</span></label>
${emailConsentHtml}
${turnstileWidget}
<button class="submit" type="submit">${escapeHtml(view.ctaLabel)}</button>
</form>
</section>`;

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(view.title)}</title>
<style>
${PUBLIC_CSS_TOKENS}
:root { --lp-accent: ${palette.bg}; --lp-accent-fg: ${palette.fg}; --lp-soft: ${palette.soft}; --lp-soft-fg: ${palette.softFg}; --lp-soft-border: ${palette.border}; --lp-eyebrow-fg: ${palette.bg}; }
@media (prefers-color-scheme: dark) {
  :root { --lp-soft: ${palette.darkSoft}; --lp-soft-fg: ${palette.darkSoftFg}; --lp-soft-border: ${palette.darkBorder}; --lp-eyebrow-fg: ${palette.darkAccent}; }
}
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
main { max-width: 64rem; margin: 0 auto; padding: 2rem 1rem 3rem; }
.layout { display: grid; grid-template-columns: 1fr; gap: 1.5rem; align-items: start; }
@media (min-width: 820px) { .layout { grid-template-columns: 1.25fr 0.95fr; gap: 2rem; } }
.hero { margin-bottom: 1.25rem; }
.eyebrow { display: inline-block; font-size: 0.8125rem; font-weight: 600; padding: 0.25rem 0.625rem; border-radius: 999px; background: var(--lp-soft); border: 1px solid var(--lp-soft-border); color: var(--lp-eyebrow-fg); margin-bottom: 0.75rem; }
h1 { font-size: clamp(1.625rem, 3vw, 2.25rem); line-height: 1.2; margin: 0 0 0.75rem; letter-spacing: -0.02em; }
.subheadline { font-size: 1.0625rem; color: var(--muted); margin: 0 0 1.25rem; white-space: pre-line; }
.hero-media { margin: 0 0 1.25rem; border-radius: 0.875rem; overflow: hidden; border: 1px solid var(--line); background: var(--card); }
.hero-media img { display: block; width: 100%; height: auto; max-height: 24rem; object-fit: cover; }
.card { padding: 1.25rem; border: 1px solid var(--line); border-radius: 0.875rem; background: var(--card); margin-bottom: 1rem; }
.card h2 { font-size: 1.0625rem; margin: 0 0 0.75rem; }
.benefits { margin: 0; padding-left: 1.25rem; display: grid; gap: 0.5rem; }
.offer { background: var(--lp-soft); color: var(--lp-soft-fg); border-color: var(--lp-soft-border); }
.offer-highlight { font-size: 1.25rem; font-weight: 700; color: var(--lp-eyebrow-fg); margin: 0 0 0.375rem; }
.offer-note { margin: 0; font-size: 0.9375rem; color: var(--lp-soft-fg); opacity: 0.88; }
.faqs { display: grid; gap: 0.5rem; }
.faqs details { border: 1px solid var(--line); border-radius: 0.5rem; padding: 0.625rem 0.75rem; background: var(--bg); }
.faqs summary { font-weight: 600; cursor: pointer; min-height: 44px; display: flex; align-items: center; }
.faqs details p { margin: 0.5rem 0 0; color: var(--muted); font-size: 0.9375rem; }
.testimonials { display: grid; gap: 0.75rem; }
.testimonial-item { border: 1px solid var(--line); border-radius: 0.625rem; padding: 0.875rem; background: var(--bg); }
.testimonial-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.375rem; }
.testimonial-stars { color: #d97706; font-size: 0.9375rem; letter-spacing: 0.05em; }
.testimonial-badge { font-size: 0.75rem; font-weight: 600; color: var(--lp-eyebrow-fg); background: var(--lp-soft); border: 1px solid var(--lp-soft-border); padding: 0.125rem 0.5rem; border-radius: 999px; }
.testimonial-quote { margin: 0 0 0.5rem; font-size: 0.9375rem; white-space: pre-line; }
.testimonial-author { margin: 0; font-size: 0.8125rem; font-weight: 600; color: var(--muted); }
.form-card { position: sticky; top: 1.5rem; }
.catalog-list { display: grid; gap: 0.75rem; margin-bottom: 1rem; }
.catalog-item { display: grid; grid-template-columns: 1fr auto; gap: 0.75rem; align-items: center; padding: 0.75rem; border: 1px solid var(--line); border-radius: 0.625rem; background: var(--bg); }
.catalog-item.has-thumb { grid-template-columns: auto 1fr auto; }
.catalog-thumb { width: 56px; height: 56px; border-radius: 0.5rem; object-fit: cover; border: 1px solid var(--line); }
.catalog-meta { min-width: 0; }
.catalog-title { font-weight: 600; font-size: 0.9375rem; }
.catalog-badges { display: flex; flex-wrap: wrap; gap: 0.375rem; margin: 0.25rem 0; }
.badge-flash { font-size: 0.75rem; font-weight: 600; padding: 0.125rem 0.5rem; border-radius: 999px; background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
.badge-drop { font-size: 0.75rem; font-weight: 600; padding: 0.125rem 0.5rem; border-radius: 999px; background: var(--lp-soft); color: var(--lp-soft-fg); border: 1px solid var(--lp-soft-border); }
.badge-soldout { font-size: 0.75rem; font-weight: 600; padding: 0.125rem 0.5rem; border-radius: 999px; background: var(--error-bg); color: var(--error-fg); border: 1px solid var(--error-border); }
.catalog-item.is-sold-out { opacity: 0.78; }
.price-flash { color: #b91c1c; font-weight: 700; }
.price-old { color: var(--muted); font-weight: 400; font-size: 0.8125rem; }
.waitlist-card { margin-top: 1rem; }
.waitlist-desc { margin: 0 0 0.75rem; font-size: 0.875rem; color: var(--muted); }
.waitlist-item-name { margin: 0 0 0.75rem; font-size: 0.875rem; }
.waitlist-submit { width: 100%; }
.field select { width: 100%; min-height: 44px; padding: 0.625rem 0.75rem; border: 1px solid var(--field-border); border-radius: 0.5rem; background: var(--bg); color: var(--fg); font: inherit; }
.catalog-desc { margin: 0.125rem 0 0.25rem; font-size: 0.8125rem; color: var(--muted); }
.catalog-price { font-size: 0.875rem; font-weight: 600; color: var(--lp-eyebrow-fg); }
.catalog-qty { display: flex; flex-direction: column; align-items: flex-end; gap: 0.25rem; }
.catalog-qty label { font-size: 0.75rem; color: var(--muted); }
.catalog-qty input { width: 4.5rem; min-height: 44px; padding: 0.375rem 0.5rem; border: 1px solid var(--field-border); border-radius: 0.5rem; background: var(--card); color: var(--fg); font: inherit; text-align: center; }
.promo-input-group { display: flex; gap: 0.5rem; }
.promo-input-group input { flex: 1; }
.promo-btn { min-height: 44px; padding: 0 0.875rem; border: 1px solid var(--lp-soft-border); border-radius: 0.5rem; background: var(--lp-soft); color: var(--lp-soft-fg); font: inherit; font-size: 0.875rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
.summary-box { padding: 0.875rem; border: 1px solid var(--lp-soft-border); border-radius: 0.625rem; background: var(--lp-soft); color: var(--lp-soft-fg); margin-bottom: 0.875rem; display: grid; gap: 0.375rem; font-size: 0.9375rem; }
.summary-row { display: flex; justify-content: space-between; gap: 0.75rem; }
.summary-total { border-top: 1px solid var(--lp-soft-border); padding-top: 0.375rem; margin-top: 0.125rem; font-size: 1rem; }
.checkout-footnote { margin: 0.625rem 0 0; font-size: 0.8125rem; color: var(--muted); text-align: center; }
.notice { padding: 0.875rem; border: 1px solid var(--lp-soft-border); background: var(--lp-soft); color: var(--lp-soft-fg); border-radius: 0.5rem; margin: 0 0 1rem; font-size: 0.9375rem; }
.error { padding: 0.875rem; border: 1px solid var(--error-border); background: var(--error-bg); color: var(--error-fg); border-radius: 0.5rem; margin: 0 0 1rem; font-size: 0.9375rem; }
.field { margin-bottom: 0.75rem; }
.field label { display: block; font-size: 0.875rem; font-weight: 600; margin-bottom: 0.25rem; }
.field input, .field textarea { width: 100%; min-height: 44px; padding: 0.625rem 0.75rem; border: 1px solid var(--field-border); border-radius: 0.5rem; background: var(--bg); color: var(--fg); font: inherit; }
.field input:focus-visible, .field textarea:focus-visible, .submit:focus-visible, .promo-btn:focus-visible, .catalog-qty input:focus-visible, .faqs summary:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.consent { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.875rem; color: var(--muted); margin: 0.75rem 0; cursor: pointer; min-height: 44px; }
.consent input { width: 20px; height: 20px; margin-top: 0.125rem; flex-shrink: 0; }
.turnstile-wrap { margin: 0.75rem 0; }
.submit { width: 100%; min-height: 48px; padding: 0.75rem 1rem; border: 0; border-radius: 0.625rem; background: var(--lp-accent); color: var(--lp-accent-fg); font: inherit; font-weight: 600; cursor: pointer; }
.hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
footer { margin-top: 2rem; text-align: center; font-size: 0.75rem; color: var(--muted); }
</style>
${turnstileScript}
</head>
<body>
<main>
<div class="layout">
<div>
<header class="hero">
<span class="eyebrow">${escapeHtml(view.title)}</span>
<h1>${escapeHtml(view.headline)}</h1>
${view.subheadline ? `<p class="subheadline">${escapeHtml(view.subheadline)}</p>` : ''}
</header>
${heroHtml}
${benefitsHtml}
${offerHtml}
${testimonialsHtml}
${faqsHtml}
</div>
${rightColumnHtml}
</div>
<footer>${escapeHtml(brand)}</footer>
</main>
${webChatScript}
</body>
</html>`;
}
