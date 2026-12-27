// SPDX-License-Identifier: AGPL-3.0-only
// Offline-to-Online Campaign QR Studio & Printable Counter/Packaging QR Cards (#12630, Wave H4).
// Zero external URLs: every campaign QR resolves strictly to an org-owned internal Ludy route
// (/p/<slug>, /b/<slug>, /-/b/<org>/<slug>, or verified feedback route) with sanitized UTM parameters
// (utm_source=qr&utm_medium=offline&utm_campaign=<slug>) that feed Wave F4 Attribution Reports.
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { zId } from './schemas.ts';

export const CAMPAIGN_QR_PLACEMENTS = [
  'counter_standee',
  'packaging_card',
  'flyer',
  'menu',
  'event_booth',
  'other',
] as const;
export type CampaignQrPlacement = (typeof CAMPAIGN_QR_PLACEMENTS)[number];

export const CAMPAIGN_QR_TARGET_KINDS = [
  'landing_page',
  'bio_page',
  'booking_page',
  'feedback',
] as const;
export type CampaignQrTargetKind = (typeof CAMPAIGN_QR_TARGET_KINDS)[number];

export const CAMPAIGN_QR_STATUSES = ['active', 'archived'] as const;
export type CampaignQrStatus = (typeof CAMPAIGN_QR_STATUSES)[number];

export const CAMPAIGN_QR_AI_STATES = [
  'ok',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type CampaignQrAiState = (typeof CAMPAIGN_QR_AI_STATES)[number];

export const CAMPAIGN_QR_CODE_RE = /^[A-Za-z0-9]{8,16}$/;
export const CAMPAIGN_QR_TARGET_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
export const CAMPAIGN_QR_UTM_CAMPAIGN_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const CAMPAIGN_QR_LONG_DIGIT_RUN_RE = /\d{7,}/;
export const CAMPAIGN_QR_MAX_ACTIVE = 100;

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) => z.string().trim().min(min).max(max).refine(noNul, 'NUL character');
const zCampaignQrUtmCampaign = z
  .string()
  .trim()
  .toLowerCase()
  .regex(CAMPAIGN_QR_UTM_CAMPAIGN_RE, 'invalid utm_campaign slug')
  .refine((value) => !CAMPAIGN_QR_LONG_DIGIT_RUN_RE.test(value), 'utm_campaign cannot contain 7 or more consecutive digits');

/**
 * Normalizes a user-supplied campaign label or name into a safe lowercase UTM campaign slug
 * matching `^[a-z0-9][a-z0-9_-]{0,79}$` with no 7+ consecutive digit runs (which landing-page
 * UTM sanitization drops as potential phone numbers). Returns `null` when no ASCII alphanumeric
 * characters remain.
 */
export function normalizeCampaignQrUtm(raw: string): string | null {
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/\d{7,}/g, (run) => run.replace(/(\d{4})(?=\d)/g, '$1-'))
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80)
    .replace(/-+$/g, '');
  if (!ascii || !CAMPAIGN_QR_UTM_CAMPAIGN_RE.test(ascii) || CAMPAIGN_QR_LONG_DIGIT_RUN_RE.test(ascii)) return null;
  return ascii;
}

/**
 * Builds deterministic, placement-matched print-card headline and CTA copy for 100% AI-off parity.
 */
export function buildDeterministicCampaignQrCopy(params: {
  placement: CampaignQrPlacement;
  targetKind: CampaignQrTargetKind;
  name?: string | null;
  language?: 'vi' | 'en';
}): { headline: string; ctaText: string } {
  const isEn = params.language === 'en';
  if (isEn) {
    switch (params.placement) {
      case 'counter_standee':
        return params.targetKind === 'booking_page'
          ? { headline: 'Book your next visit in seconds', ctaText: 'Scan to book now' }
          : params.targetKind === 'feedback'
            ? { headline: 'Tell us how your visit went', ctaText: 'Scan to share feedback' }
            : { headline: 'Scan at the counter for offers', ctaText: 'Scan QR to view details' };
      case 'packaging_card':
        return params.targetKind === 'feedback'
          ? { headline: 'Thank you for your order!', ctaText: 'Scan to leave feedback' }
          : { headline: 'Thank you for choosing us!', ctaText: 'Scan to reorder or claim perks' };
      case 'flyer':
        return { headline: 'Explore our latest campaign', ctaText: 'Scan to learn more' };
      case 'menu':
        return { headline: 'See full menu and offers', ctaText: 'Scan to order or book' };
      case 'event_booth':
        return { headline: 'Connect with our team today', ctaText: 'Scan to get details' };
      case 'other':
      default:
        return { headline: 'Scan to connect online', ctaText: 'Open on your phone' };
    }
  }

  switch (params.placement) {
    case 'counter_standee':
      return params.targetKind === 'booking_page'
        ? { headline: 'Đặt lịch hẹn nhanh tại quầy', ctaText: 'Quét mã để chọn giờ ngay' }
        : params.targetKind === 'feedback'
          ? { headline: 'Chia sẻ trải nghiệm của bạn', ctaText: 'Quét mã để góp ý nhanh' }
          : { headline: 'Quét mã tại quầy xem ưu đãi', ctaText: 'Quét QR xem chi tiết' };
    case 'packaging_card':
      return params.targetKind === 'feedback'
        ? { headline: 'Cảm ơn bạn đã ủng hộ!', ctaText: 'Quét mã đánh giá đơn hàng' }
        : { headline: 'Cảm ơn bạn đã đặt hàng!', ctaText: 'Quét mã đặt lại và nhận ưu đãi' };
    case 'flyer':
      return { headline: 'Khám phá ưu đãi mới nhất', ctaText: 'Quét mã xem ngay' };
    case 'menu':
      return { headline: 'Xem thêm sản phẩm và ưu đãi', ctaText: 'Quét mã để xem chi tiết' };
    case 'event_booth':
      return { headline: 'Kết nối nhanh tại sự kiện', ctaText: 'Quét mã nhận thông tin' };
    case 'other':
    default:
      return { headline: 'Quét mã để xem nhanh', ctaText: 'Mở trên điện thoại' };
  }
}

export const zCampaignQrCurrencyRevenue = z.strictObject({
  currency: z.string().min(1).max(16),
  revenue: z.string(),
  wonDeals: z.number().int().nonnegative(),
});
export type CampaignQrCurrencyRevenue = z.infer<typeof zCampaignQrCurrencyRevenue>;

export const zCampaignQrOfflineAttributionCampaign = z.strictObject({
  utmCampaign: z.string(),
  name: z.string(),
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS),
  scans: z.number().int().nonnegative(),
  leads: z.number().int().nonnegative(),
  wonDeals: z.number().int().nonnegative(),
  revenueByCurrency: z.array(zCampaignQrCurrencyRevenue),
});
export type CampaignQrOfflineAttributionCampaign = z.infer<typeof zCampaignQrOfflineAttributionCampaign>;

export const zCampaignQrOfflineAttribution = z.strictObject({
  activeCodes: z.number().int().nonnegative(),
  totalScans: z.number().int().nonnegative(),
  leads: z.number().int().nonnegative(),
  deals: z.number().int().nonnegative(),
  wonDeals: z.number().int().nonnegative(),
  scanToLeadPct: z.string(),
  revenueByCurrency: z.array(zCampaignQrCurrencyRevenue),
  topCampaigns: z.array(zCampaignQrOfflineAttributionCampaign).max(5),
});
export type CampaignQrOfflineAttribution = z.infer<typeof zCampaignQrOfflineAttribution>;

export const zCampaignQrDailyScan = z.strictObject({
  scanDate: z.string(),
  scanCount: z.number().int().nonnegative(),
});
export type CampaignQrDailyScan = z.infer<typeof zCampaignQrDailyScan>;

export const zCampaignQrSummary = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS),
  targetKind: z.enum(CAMPAIGN_QR_TARGET_KINDS),
  targetSlug: z.string(),
  targetPath: z.string(),
  publicPath: z.string(),
  utmCampaign: z.string(),
  affiliateCode: z.string().nullable().optional(),
  headline: z.string(),
  ctaText: z.string(),
  status: z.enum(CAMPAIGN_QR_STATUSES),
  archivedAt: z.string().nullable(),
  totalScans: z.number().int().nonnegative(),
  scans30d: z.number().int().nonnegative(),
  leadsCount: z.number().int().nonnegative(),
  wonDealsCount: z.number().int().nonnegative(),
  revenueByCurrency: z.array(zCampaignQrCurrencyRevenue),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CampaignQrSummary = z.infer<typeof zCampaignQrSummary>;

export const zCampaignQrDetail = zCampaignQrSummary.extend({
  dailyScans: z.array(zCampaignQrDailyScan),
});
export type CampaignQrDetail = z.infer<typeof zCampaignQrDetail>;

export const zCampaignQrTargetOption = z.strictObject({
  targetKind: z.enum(CAMPAIGN_QR_TARGET_KINDS),
  slug: z.string(),
  title: z.string(),
  path: z.string(),
});
export type CampaignQrTargetOption = z.infer<typeof zCampaignQrTargetOption>;

export const zCampaignQrTargetsOutput = z.strictObject({
  orgSlug: z.string(),
  crmEnabled: z.boolean(),
  targets: z.array(zCampaignQrTargetOption),
});
export type CampaignQrTargetsOutput = z.infer<typeof zCampaignQrTargetsOutput>;

export const zCampaignQrListInput = z.strictObject({
  status: z.enum(CAMPAIGN_QR_STATUSES).optional(),
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type CampaignQrListInput = z.infer<typeof zCampaignQrListInput>;

export const zCampaignQrListTotals = z.strictObject({
  totalScans: z.number().int().nonnegative(),
  scans30d: z.number().int().nonnegative(),
  leads: z.number().int().nonnegative(),
  wonDeals: z.number().int().nonnegative(),
  revenueByCurrency: z.array(zCampaignQrCurrencyRevenue),
});
export type CampaignQrListTotals = z.infer<typeof zCampaignQrListTotals>;

export const zCampaignQrListOutput = z.strictObject({
  items: z.array(zCampaignQrSummary),
  activeCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  totals: zCampaignQrListTotals,
});
export type CampaignQrListOutput = z.infer<typeof zCampaignQrListOutput>;

export const zCampaignQrCreateInput = z.strictObject({
  name: zSafeText(1, 120),
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS),
  targetKind: z.enum(CAMPAIGN_QR_TARGET_KINDS),
  targetSlug: z.string().trim().toLowerCase().regex(CAMPAIGN_QR_TARGET_SLUG_RE, 'invalid target slug'),
  utmCampaign: zCampaignQrUtmCampaign.optional(),
  affiliateCode: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .refine((s) => /^[A-Z0-9_-]{3,32}$/.test(s), 'invalid affiliate code')
    .nullable()
    .optional(),
  headline: zSafeText(0, 120).optional(),
  ctaText: zSafeText(0, 80).optional(),
});
export type CampaignQrCreateInput = z.infer<typeof zCampaignQrCreateInput>;

export const zCampaignQrUpdateInput = z.strictObject({
  id: zId,
  name: zSafeText(1, 120).optional(),
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS).optional(),
  targetKind: z.enum(CAMPAIGN_QR_TARGET_KINDS).optional(),
  targetSlug: z.string().trim().toLowerCase().regex(CAMPAIGN_QR_TARGET_SLUG_RE, 'invalid target slug').optional(),
  utmCampaign: zCampaignQrUtmCampaign.optional(),
  affiliateCode: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .refine((s) => /^[A-Z0-9_-]{3,32}$/.test(s), 'invalid affiliate code')
    .nullable()
    .optional(),
  headline: zSafeText(0, 120).optional(),
  ctaText: zSafeText(0, 80).optional(),
});
export type CampaignQrUpdateInput = z.infer<typeof zCampaignQrUpdateInput>;

export const zCampaignQrArchiveInput = z.strictObject({
  id: zId,
  archived: z.boolean().default(true),
});
export type CampaignQrArchiveInput = z.infer<typeof zCampaignQrArchiveInput>;

export const zCampaignQrCopyDraftInput = z.strictObject({
  placement: z.enum(CAMPAIGN_QR_PLACEMENTS),
  targetKind: z.enum(CAMPAIGN_QR_TARGET_KINDS),
  name: zSafeText(1, 120),
  offerHint: zSafeText(0, 200).nullable().optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type CampaignQrCopyDraftInput = z.infer<typeof zCampaignQrCopyDraftInput>;

export const zCampaignQrCopyDraftContent = z.strictObject({
  headline: zSafeText(1, 120),
  ctaText: zSafeText(1, 80),
  tainted: z.literal(true),
});
export type CampaignQrCopyDraftContent = z.infer<typeof zCampaignQrCopyDraftContent>;

export const zCampaignQrCopyDraftOutput = z.strictObject({
  state: z.enum(CAMPAIGN_QR_AI_STATES),
  draft: zCampaignQrCopyDraftContent.nullable(),
  fallback: z.strictObject({
    headline: z.string(),
    ctaText: z.string(),
  }),
});
export type CampaignQrCopyDraftOutput = z.infer<typeof zCampaignQrCopyDraftOutput>;

export const socialCampaignQrContract = {
  list: oc.input(zCampaignQrListInput).output(zCampaignQrListOutput),
  get: oc.input(z.strictObject({ id: zId })).output(z.strictObject({ item: zCampaignQrDetail })),
  targets: oc.input(z.strictObject({})).output(zCampaignQrTargetsOutput),
  create: oc.input(zCampaignQrCreateInput).output(z.strictObject({ item: zCampaignQrSummary })),
  update: oc.input(zCampaignQrUpdateInput).output(z.strictObject({ item: zCampaignQrSummary })),
  archive: oc.input(zCampaignQrArchiveInput).output(z.strictObject({ item: zCampaignQrSummary })),
  draftCopy: oc.input(zCampaignQrCopyDraftInput).output(zCampaignQrCopyDraftOutput),
};
