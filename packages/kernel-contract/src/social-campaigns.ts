// SPDX-License-Identifier: AGPL-3.0-only
// Unified Multi-Channel Campaign Workspace and Combined ROI Board (#12848, Wave I4).
// Links Social posts, Email campaigns, Ads drafts/flights, Landing Pages, Campaign QR codes,
// and Promo codes under one canonical sanitized utm_campaign with a deterministic pre-launch
// readiness checklist, currency-safe combined ROI board (NUMERIC / decimal.js), and metered
// Uy operational coworker helpers (draft-only starter kit + zero-PII ROI brief, 100% AI-off parity).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { zId } from './schemas.ts';

export const MARKETING_CAMPAIGN_STATUSES = [
  'draft',
  'ready',
  'active',
  'completed',
  'archived',
] as const;
export type MarketingCampaignStatus = (typeof MARKETING_CAMPAIGN_STATUSES)[number];

export const MARKETING_CAMPAIGN_PRESETS = [
  'tet',
  'valentine',
  'women_day',
  'reunification',
  'mid_autumn',
  'sale_9_9',
  'sale_10_10',
  'vietnam_women_day',
  'sale_11_11',
  'black_friday',
  'sale_12_12',
  'product_launch',
  'custom',
] as const;
export type MarketingCampaignPreset = (typeof MARKETING_CAMPAIGN_PRESETS)[number];

export const MARKETING_CAMPAIGN_ASSET_KINDS = [
  'social_post',
  'email_campaign',
  'ads_campaign',
  'landing_page',
  'campaign_qr',
  'promo_code',
] as const;
export type MarketingCampaignAssetKind = (typeof MARKETING_CAMPAIGN_ASSET_KINDS)[number];

export const MARKETING_CAMPAIGN_AI_STATES = [
  'ok',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type MarketingCampaignAiState = (typeof MARKETING_CAMPAIGN_AI_STATES)[number];

export const MARKETING_CAMPAIGN_UTM_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const MARKETING_CAMPAIGN_LONG_DIGIT_RUN_RE = /\d{7,}/;
export const MARKETING_CAMPAIGN_MAX_ACTIVE = 100;
export const MARKETING_CAMPAIGN_MAX_ITEMS = 100;
export const MARKETING_CAMPAIGN_CURRENCY_RE = /^[A-Z]{3}$/;
export const MARKETING_CAMPAIGN_MONEY_RE = /^\d{1,16}(?:\.\d{1,4})?$/;

export interface MarketingCampaignPresetMeta {
  id: MarketingCampaignPreset;
  labelVi: string;
  labelEn: string;
  utmPrefix: string;
  defaultGoalVi: string;
  defaultGoalEn: string;
  promoPrefix: string;
}

export const MARKETING_CAMPAIGN_OCCASION_PRESETS: readonly MarketingCampaignPresetMeta[] = [
  {
    id: 'tet',
    labelVi: 'Chiến dịch Tết Nguyên Đán',
    labelEn: 'Tet Lunar New Year',
    utmPrefix: 'tet',
    defaultGoalVi: 'Tăng đơn quà Tết và lịch đặt trước kỳ nghỉ lễ',
    defaultGoalEn: 'Drive Lunar New Year gift orders and early bookings',
    promoPrefix: 'TET',
  },
  {
    id: 'valentine',
    labelVi: 'Khuyến mãi 14/2 Valentine',
    labelEn: 'Valentine 14/2 Promo',
    utmPrefix: 'valentine-14-2',
    defaultGoalVi: 'Đẩy đơn combo quà tặng và đặt lịch đôi dịp 14/2',
    defaultGoalEn: 'Grow gift bundle orders and couple bookings for 14/2',
    promoPrefix: 'VAL14',
  },
  {
    id: 'women_day',
    labelVi: 'Ưu đãi Quốc tế Phụ nữ 8/3',
    labelEn: 'Women Day 8/3 Offer',
    utmPrefix: 'sale-8-3',
    defaultGoalVi: 'Thu hút khách hàng nữ và đơn quà tặng doanh nghiệp dịp 8/3',
    defaultGoalEn: 'Capture gift orders and special 8/3 bookings',
    promoPrefix: 'MUNG83',
  },
  {
    id: 'reunification',
    labelVi: 'Kỳ nghỉ lễ 30/4 - 1/5',
    labelEn: '30/4 - 1/5 Holiday Promo',
    utmPrefix: 'le-30-4',
    defaultGoalVi: 'Tăng chuyển đổi đặt trước và doanh số dịp nghỉ lễ 30/4 - 1/5',
    defaultGoalEn: 'Boost holiday bookings and seasonal promotions for 30/4 - 1/5',
    promoPrefix: 'LE304',
  },
  {
    id: 'mid_autumn',
    labelVi: 'Chiến dịch Trung Thu',
    labelEn: 'Mid-Autumn Campaign',
    utmPrefix: 'trung-thu',
    defaultGoalVi: 'Tăng đơn hộp quà và khách hàng quay lại mùa Trung Thu',
    defaultGoalEn: 'Drive Mid-Autumn gift boxes and repeat orders',
    promoPrefix: 'TRUNGTHU',
  },
  {
    id: 'sale_9_9',
    labelVi: 'Siêu hội 9/9',
    labelEn: '9/9 Double-Day Sale',
    utmPrefix: 'sale-9-9',
    defaultGoalVi: 'Bứt phá đơn hàng và khách mới trong tuần lễ 9/9',
    defaultGoalEn: 'Capture peak orders and new leads during 9/9 sale week',
    promoPrefix: 'SALE99',
  },
  {
    id: 'sale_10_10',
    labelVi: 'Siêu hội 10/10',
    labelEn: '10/10 Double-Day Sale',
    utmPrefix: 'sale-10-10',
    defaultGoalVi: 'Tăng lượt đăng ký trang đích và đơn xác nhận dịp 10/10',
    defaultGoalEn: 'Grow landing page signups and confirmed orders for 10/10',
    promoPrefix: 'SALE1010',
  },
  {
    id: 'vietnam_women_day',
    labelVi: 'Tri ân Phụ nữ Việt Nam 20/10',
    labelEn: 'Vietnamese Women Day 20/10',
    utmPrefix: 'sale-20-10',
    defaultGoalVi: 'Đẩy doanh số quà tặng và ưu đãi tri ân khách hàng dịp 20/10',
    defaultGoalEn: 'Grow 20/10 appreciation gifts and customer offers',
    promoPrefix: 'MUNG2010',
  },
  {
    id: 'sale_11_11',
    labelVi: 'Siêu hội 11/11',
    labelEn: '11/11 Mega Sale',
    utmPrefix: 'sale-11-11',
    defaultGoalVi: 'Tối ưu doanh thu đa kênh trong đợt cao điểm 11/11',
    defaultGoalEn: 'Maximize multi-channel revenue during 11/11 peak',
    promoPrefix: 'SALE1111',
  },
  {
    id: 'black_friday',
    labelVi: 'Black Friday',
    labelEn: 'Black Friday Sale',
    utmPrefix: 'black-friday',
    defaultGoalVi: 'Xả hàng tồn trọng điểm và tăng đơn giá trị cao dịp Black Friday',
    defaultGoalEn: 'Drive high-value orders and seasonal bundles for Black Friday',
    promoPrefix: 'BFDEAL',
  },
  {
    id: 'sale_12_12',
    labelVi: 'Siêu hội cuối năm 12/12',
    labelEn: '12/12 Year-End Sale',
    utmPrefix: 'sale-12-12',
    defaultGoalVi: 'Chốt doanh số cuối năm qua mạng xã hội, email, quảng cáo và mã ưu đãi',
    defaultGoalEn: 'Close year-end revenue across social, email, ads, and promo codes',
    promoPrefix: 'SALE1212',
  },
  {
    id: 'product_launch',
    labelVi: 'Ra mắt sản phẩm / dịch vụ mới',
    labelEn: 'New Product / Service Launch',
    utmPrefix: 'ra-mat-moi',
    defaultGoalVi: 'Giới thiệu sản phẩm mới, thu thập khách quan tâm và đơn mở bán đầu tiên',
    defaultGoalEn: 'Introduce new offering, collect leads, and capture launch orders',
    promoPrefix: 'LAUNCH',
  },
  {
    id: 'custom',
    labelVi: 'Chiến dịch tùy chỉnh',
    labelEn: 'Custom Campaign',
    utmPrefix: 'chien-dich',
    defaultGoalVi: 'Kết nối nội dung đa kênh và theo dõi hiệu quả doanh thu tập trung',
    defaultGoalEn: 'Coordinate multi-channel assets and track unified campaign ROI',
    promoPrefix: 'UUDAI',
  },
] as const;

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(noNul, 'NUL character');

export const zMarketingCampaignUtm = z
  .string()
  .trim()
  .toLowerCase()
  .regex(MARKETING_CAMPAIGN_UTM_RE, 'invalid utm_campaign slug')
  .refine(
    (value) => !MARKETING_CAMPAIGN_LONG_DIGIT_RUN_RE.test(value),
    'utm_campaign cannot contain 7 or more consecutive digits',
  );

/**
 * Normalizes any campaign label into a safe lowercase ASCII utm_campaign slug matching
 * `^[a-z0-9][a-z0-9_-]{0,79}$` with no 7+ consecutive digit runs (anti-PII guard).
 */
export function resolveScopedCampaignOutput<T extends { campaignId: string }>(
  activeCampaignId: string | null | undefined,
  output: T | null,
): T | null {
  if (!activeCampaignId || !output) return null;
  return output.campaignId === activeCampaignId ? output : null;
}

export function normalizeMarketingCampaignUtm(raw: string): string | null {
  const ascii = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\d{7,}/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80)
    .replace(/-+$/g, '');
  if (
    !ascii ||
    !MARKETING_CAMPAIGN_UTM_RE.test(ascii) ||
    MARKETING_CAMPAIGN_LONG_DIGIT_RUN_RE.test(ascii)
  ) {
    return null;
  }
  return ascii;
}

export function getMarketingCampaignPresetMeta(
  preset: MarketingCampaignPreset | null | undefined,
): MarketingCampaignPresetMeta {
  return (
    MARKETING_CAMPAIGN_OCCASION_PRESETS.find((item) => item.id === preset) ??
    MARKETING_CAMPAIGN_OCCASION_PRESETS[MARKETING_CAMPAIGN_OCCASION_PRESETS.length - 1]!
  );
}

export const zMarketingCampaignCurrencyAmount = z.strictObject({
  currency: z.string().min(1).max(16),
  amount: z.string(),
  count: z.number().int().nonnegative(),
});
export type MarketingCampaignCurrencyAmount = z.infer<typeof zMarketingCampaignCurrencyAmount>;

export const zMarketingCampaignCurrencyRoas = z.strictObject({
  currency: z.string().min(1).max(16),
  spend: z.string(),
  revenue: z.string(),
  roas: z.string().nullable(),
});
export type MarketingCampaignCurrencyRoas = z.infer<typeof zMarketingCampaignCurrencyRoas>;

export const zMarketingCampaignChecklistItem = z.strictObject({
  key: z.enum([
    'unapproved_social_posts',
    'unapproved_email_campaigns',
    'unapproved_ads_drafts',
    'missing_landing_page',
    'unpublished_landing_page',
    'missing_promo_code',
    'inactive_promo_code',
    'inactive_campaign_qr',
    'unavailable_assets',
    'schedule_mismatch',
    'utm_mismatch',
    'no_assets_linked',
  ]),
  severity: z.enum(['warning', 'info', 'ok']),
  count: z.number().int().nonnegative(),
  label: z.string(),
  detail: z.string(),
});
export type MarketingCampaignChecklistItem = z.infer<typeof zMarketingCampaignChecklistItem>;

export const zMarketingCampaignLinkedItem = z.strictObject({
  id: zId,
  assetKind: z.enum(MARKETING_CAMPAIGN_ASSET_KINDS),
  assetId: zId,
  assetLabel: z.string().nullable(),
  title: z.string(),
  status: z.string(),
  scheduledAt: z.string().nullable(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmMatches: z.boolean(),
  needsApproval: z.boolean(),
  scheduleMismatch: z.boolean(),
  missing: z.boolean(),
  slugOrCode: z.string().nullable(),
  metricSummary: z.string().nullable(),
  createdAt: z.string(),
});
export type MarketingCampaignLinkedItem = z.infer<typeof zMarketingCampaignLinkedItem>;

export const zMarketingCampaignRoi = z.strictObject({
  fromDay: z.string(),
  toDay: z.string(),
  crmAvailable: z.boolean(),
  adsAvailable: z.boolean(),
  emailAvailable: z.boolean(),
  hasConnectedAds: z.boolean(),
  qrScans: z.number().int().nonnegative(),
  leads: z.number().int().nonnegative(),
  bookings: z.number().int().nonnegative(),
  deals: z.number().int().nonnegative(),
  wonDeals: z.number().int().nonnegative(),
  confirmedOrders: z.number().int().nonnegative(),
  promoRedemptions: z.number().int().nonnegative(),
  emailRecipients: z.number().int().nonnegative(),
  emailOpens: z.number().int().nonnegative(),
  revenueByCurrency: z.array(zMarketingCampaignCurrencyAmount),
  adSpendByCurrency: z.array(zMarketingCampaignCurrencyAmount),
  roasByCurrency: z.array(zMarketingCampaignCurrencyRoas),
});
export type MarketingCampaignRoi = z.infer<typeof zMarketingCampaignRoi>;

export const zMarketingCampaignSummary = z.strictObject({
  id: zId,
  name: z.string(),
  status: z.enum(MARKETING_CAMPAIGN_STATUSES),
  occasionPreset: z.enum(MARKETING_CAMPAIGN_PRESETS).nullable(),
  utmCampaign: z.string(),
  goalSummary: z.string().nullable(),
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  budgetAmount: z.string().nullable(),
  currency: z.string(),
  archivedAt: z.string().nullable(),
  assetCounts: z.strictObject({
    socialPost: z.number().int().nonnegative(),
    emailCampaign: z.number().int().nonnegative(),
    adsCampaign: z.number().int().nonnegative(),
    landingPage: z.number().int().nonnegative(),
    campaignQr: z.number().int().nonnegative(),
    promoCode: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MarketingCampaignSummary = z.infer<typeof zMarketingCampaignSummary>;

export const zMarketingCampaignDetail = zMarketingCampaignSummary.extend({
  items: z.array(zMarketingCampaignLinkedItem),
  checklist: z.array(zMarketingCampaignChecklistItem),
  warningCount: z.number().int().nonnegative(),
  unapprovedCount: z.number().int().nonnegative(),
  roi: zMarketingCampaignRoi,
});
export type MarketingCampaignDetail = z.infer<typeof zMarketingCampaignDetail>;

export const zMarketingCampaignListInput = z.strictObject({
  status: z.enum(MARKETING_CAMPAIGN_STATUSES).optional(),
  includeArchived: z.boolean().optional(),
  search: zSafeText(1, 120).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type MarketingCampaignListInput = z.infer<typeof zMarketingCampaignListInput>;

export const zMarketingCampaignListOutput = z.strictObject({
  items: z.array(zMarketingCampaignSummary),
  activeCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
export type MarketingCampaignListOutput = z.infer<typeof zMarketingCampaignListOutput>;

export const zMarketingCampaignCreateInput = z.strictObject({
  name: zSafeText(1, 160),
  occasionPreset: z.enum(MARKETING_CAMPAIGN_PRESETS).nullable().optional(),
  utmCampaign: zMarketingCampaignUtm.optional(),
  goalSummary: zSafeText(0, 500).nullable().optional(),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  budgetAmount: z.string().trim().regex(MARKETING_CAMPAIGN_MONEY_RE, 'invalid budget amount').nullable().optional(),
  currency: z.string().trim().toUpperCase().regex(MARKETING_CAMPAIGN_CURRENCY_RE, 'invalid currency').optional(),
  status: z.enum(['draft', 'ready', 'active', 'completed']).optional(),
});
export type MarketingCampaignCreateInput = z.infer<typeof zMarketingCampaignCreateInput>;

export const zMarketingCampaignUpdateInput = z.strictObject({
  id: zId,
  name: zSafeText(1, 160).optional(),
  occasionPreset: z.enum(MARKETING_CAMPAIGN_PRESETS).nullable().optional(),
  utmCampaign: zMarketingCampaignUtm.optional(),
  goalSummary: zSafeText(0, 500).nullable().optional(),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  budgetAmount: z.string().trim().regex(MARKETING_CAMPAIGN_MONEY_RE, 'invalid budget amount').nullable().optional(),
  currency: z.string().trim().toUpperCase().regex(MARKETING_CAMPAIGN_CURRENCY_RE, 'invalid currency').optional(),
  status: z.enum(['draft', 'ready', 'active', 'completed']).optional(),
});
export type MarketingCampaignUpdateInput = z.infer<typeof zMarketingCampaignUpdateInput>;

export const zMarketingCampaignArchiveInput = z.strictObject({
  id: zId,
  archived: z.boolean().default(true),
});
export type MarketingCampaignArchiveInput = z.infer<typeof zMarketingCampaignArchiveInput>;

export const zMarketingCampaignLinkItemInput = z.strictObject({
  campaignId: zId,
  assetKind: z.enum(MARKETING_CAMPAIGN_ASSET_KINDS),
  assetId: zId,
  assetLabel: zSafeText(0, 160).nullable().optional(),
});
export type MarketingCampaignLinkItemInput = z.infer<typeof zMarketingCampaignLinkItemInput>;

export const zMarketingCampaignUnlinkItemInput = z.strictObject({
  campaignId: zId,
  itemId: zId,
});
export type MarketingCampaignUnlinkItemInput = z.infer<typeof zMarketingCampaignUnlinkItemInput>;

export const zMarketingCampaignAssetOption = z.strictObject({
  assetKind: z.enum(MARKETING_CAMPAIGN_ASSET_KINDS),
  assetId: zId,
  title: z.string(),
  status: z.string(),
  detail: z.string().nullable(),
});
export type MarketingCampaignAssetOption = z.infer<typeof zMarketingCampaignAssetOption>;

export const zMarketingCampaignAssetOptionsOutput = z.strictObject({
  socialPosts: z.array(zMarketingCampaignAssetOption),
  emailCampaigns: z.array(zMarketingCampaignAssetOption),
  adsCampaigns: z.array(zMarketingCampaignAssetOption),
  landingPages: z.array(zMarketingCampaignAssetOption),
  campaignQrs: z.array(zMarketingCampaignAssetOption),
  promoCodes: z.array(zMarketingCampaignAssetOption),
  socialChannels: z.array(z.strictObject({ id: zId, provider: z.string(), displayName: z.string() })),
  emailTopics: z.array(z.strictObject({ id: zId, name: z.string() })),
  emailAudiences: z.array(z.strictObject({ id: zId, name: z.string() })),
  crmAvailable: z.boolean(),
  emailAvailable: z.boolean(),
  adsAvailable: z.boolean(),
});
export type MarketingCampaignAssetOptionsOutput = z.infer<typeof zMarketingCampaignAssetOptionsOutput>;

export const zMarketingCampaignKitLandingDraft = z.strictObject({
  title: zSafeText(1, 140),
  headline: zSafeText(1, 180),
  subheadline: zSafeText(1, 280),
  offerTitle: zSafeText(1, 140),
  offerHighlight: zSafeText(1, 120),
  ctaLabel: zSafeText(1, 60),
});
export type MarketingCampaignKitLandingDraft = z.infer<typeof zMarketingCampaignKitLandingDraft>;

export const zMarketingCampaignKitSocialDraft = z.strictObject({
  angle: zSafeText(1, 80),
  title: zSafeText(1, 140),
  body: zSafeText(1, 2000),
});
export type MarketingCampaignKitSocialDraft = z.infer<typeof zMarketingCampaignKitSocialDraft>;

export const zMarketingCampaignKitEmailDraft = z.strictObject({
  name: zSafeText(1, 140),
  subject: zSafeText(1, 160),
  preheader: zSafeText(1, 180),
  bodyParagraph: zSafeText(1, 2000),
  ctaLabel: zSafeText(1, 60),
});
export type MarketingCampaignKitEmailDraft = z.infer<typeof zMarketingCampaignKitEmailDraft>;

export const zMarketingCampaignKitPromoSuggestion = z.strictObject({
  suggestedCode: zSafeText(3, 32),
  discountSummary: zSafeText(1, 160),
  note: zSafeText(1, 240),
});
export type MarketingCampaignKitPromoSuggestion = z.infer<typeof zMarketingCampaignKitPromoSuggestion>;

export const zMarketingCampaignKitDraftContent = z.strictObject({
  landingPage: zMarketingCampaignKitLandingDraft,
  socialPosts: z.array(zMarketingCampaignKitSocialDraft).min(1).max(3),
  email: zMarketingCampaignKitEmailDraft,
  promoSuggestion: zMarketingCampaignKitPromoSuggestion,
  tainted: z.literal(true),
});
export type MarketingCampaignKitDraftContent = z.infer<typeof zMarketingCampaignKitDraftContent>;

export const zMarketingCampaignKitDraftInput = z.strictObject({
  campaignId: zId,
  offerHint: zSafeText(0, 300).nullable().optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type MarketingCampaignKitDraftInput = z.infer<typeof zMarketingCampaignKitDraftInput>;

export const zMarketingCampaignKitDraftOutput = z.strictObject({
  state: z.enum(MARKETING_CAMPAIGN_AI_STATES),
  draft: zMarketingCampaignKitDraftContent.nullable(),
  fallback: zMarketingCampaignKitDraftContent.omit({ tainted: true }),
});
export type MarketingCampaignKitDraftOutput = z.infer<typeof zMarketingCampaignKitDraftOutput>;

export const zMarketingCampaignSaveKitInput = z.strictObject({
  campaignId: zId,
  requestId: z.string().trim().min(8).max(80).optional(),
  kit: zMarketingCampaignKitDraftContent.omit({ tainted: true }),
  createLandingPage: z.boolean().default(true),
  socialChannelIds: z.array(zId).max(10).optional(),
  emailTopicId: zId.optional(),
  emailAudienceId: zId.optional(),
  offerHint: zSafeText(0, 300).nullable().optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  originAi: z.boolean().default(true),
});
export type MarketingCampaignSaveKitInput = z.infer<typeof zMarketingCampaignSaveKitInput>;

export const zMarketingCampaignSaveKitOutput = z.strictObject({
  createdLandingPageId: zId.nullable(),
  createdSocialPostIds: z.array(zId),
  createdEmailCampaignId: zId.nullable(),
  skippedReasons: z.array(z.string()),
  promoSuggestion: zMarketingCampaignKitPromoSuggestion,
});
export type MarketingCampaignSaveKitOutput = z.infer<typeof zMarketingCampaignSaveKitOutput>;

export const zMarketingCampaignRoiBriefInput = z.strictObject({
  campaignId: zId,
  language: z.enum(['vi', 'en']).default('vi'),
});
export type MarketingCampaignRoiBriefInput = z.infer<typeof zMarketingCampaignRoiBriefInput>;

export const zMarketingCampaignRoiBriefOutput = z.strictObject({
  state: z.enum(MARKETING_CAMPAIGN_AI_STATES),
  summary: z.string(),
  takeaways: z.array(z.string()).max(4),
  tainted: z.boolean(),
});
export type MarketingCampaignRoiBriefOutput = z.infer<typeof zMarketingCampaignRoiBriefOutput>;

function clampKitText(value: string, max: number, fallback: string): string {
  const trimmed = value.replaceAll('\0', '').trim();
  const clamped = trimmed.length > max ? trimmed.slice(0, max).trim() : trimmed;
  return clamped.length > 0 ? clamped : fallback.slice(0, max);
}

/**
 * Deterministic multi-channel starter campaign kit for 100% AI-off parity.
 */
export function buildDeterministicCampaignKit(params: {
  campaignName: string;
  utmCampaign: string;
  occasionPreset?: MarketingCampaignPreset | null;
  goalSummary?: string | null;
  offerHint?: string | null;
  language?: 'vi' | 'en';
}): Omit<MarketingCampaignKitDraftContent, 'tainted'> {
  const meta = getMarketingCampaignPresetMeta(params.occasionPreset);
  const isEn = params.language === 'en';
  const name = clampKitText(params.campaignName, 110, isEn ? meta.labelEn : meta.labelVi);
  const goal = clampKitText(params.goalSummary ?? '', 260, isEn ? meta.defaultGoalEn : meta.defaultGoalVi);
  const offer = clampKitText(params.offerHint ?? '', 120, '');
  const codeSuffix = params.utmCampaign.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 6) || '10';
  const suggestedCode = `${meta.promoPrefix}${codeSuffix}`.slice(0, 16);

  if (isEn) {
    return {
      landingPage: {
        title: clampKitText(`${name} - Official Offer Page`, 140, meta.labelEn),
        headline: clampKitText(name, 180, meta.labelEn),
        subheadline: clampKitText(offer || goal, 280, meta.defaultGoalEn),
        offerTitle: clampKitText(`Featured offer for ${name}`, 140, meta.labelEn),
        offerHighlight: clampKitText(offer || 'Limited-time campaign perks', 120, 'Limited-time campaign perks'),
        ctaLabel: 'Claim offer now',
      },
      socialPosts: [
        {
          angle: 'Teaser',
          title: clampKitText(`Coming soon: ${name}`, 140, 'Coming soon'),
          body: clampKitText(
            `${name} is about to begin. ${goal}. Leave a comment or visit our offer page to reserve early perks.`,
            2000,
            meta.defaultGoalEn,
          ),
        },
        {
          angle: 'Launch',
          title: clampKitText(`${name} is live`, 140, 'Campaign live'),
          body: clampKitText(
            `${name} is officially open! ${offer || goal}. Visit our campaign page to book or place your order today.`,
            2000,
            meta.defaultGoalEn,
          ),
        },
        {
          angle: 'Last call',
          title: clampKitText(`Final hours for ${name}`, 140, 'Final hours'),
          body: clampKitText(
            `Final reminder for ${name}. Use the campaign offer before the window closes and secure your spot today.`,
            2000,
            meta.defaultGoalEn,
          ),
        },
      ],
      email: {
        name: clampKitText(`${name} - Launch Email`, 140, 'Launch Email'),
        subject: clampKitText(`${name}: your seasonal offer is ready`, 160, meta.labelEn),
        preheader: clampKitText(offer || goal, 180, meta.defaultGoalEn),
        bodyParagraph: clampKitText(
          `Hello,\n\nWe are launching ${name}. ${offer || goal}.\n\nView full details, book an appointment, or apply your campaign offer before the campaign ends.`,
          2000,
          meta.defaultGoalEn,
        ),
        ctaLabel: 'View campaign offer',
      },
      promoSuggestion: {
        suggestedCode,
        discountSummary: clampKitText(
          offer || 'Suggested 10% off or fixed seasonal discount',
          160,
          'Suggested 10% off or fixed seasonal discount',
        ),
        note: 'Create and activate this promo code manually in CRM Promo Codes after owner review.',
      },
    };
  }

  return {
    landingPage: {
      title: clampKitText(`${name} - Trang ưu đãi chính thức`, 140, meta.labelVi),
      headline: clampKitText(name, 180, meta.labelVi),
      subheadline: clampKitText(offer || goal, 280, meta.defaultGoalVi),
      offerTitle: clampKitText(`Ưu đãi nổi bật dịp ${name}`, 140, meta.labelVi),
      offerHighlight: clampKitText(
        offer || 'Ưu đãi giới hạn trong thời gian chiến dịch',
        120,
        'Ưu đãi giới hạn trong thời gian chiến dịch',
      ),
      ctaLabel: 'Nhận ưu đãi ngay',
    },
    socialPosts: [
      {
        angle: 'Khởi động (Teaser)',
        title: clampKitText(`Sắp diễn ra: ${name}`, 140, 'Sắp diễn ra'),
        body: clampKitText(
          `${name} sắp chính thức mở ưu đãi. ${goal}. Theo dõi trang và đăng ký sớm tại trang đích để không bỏ lỡ quyền lợi đợt này.`,
          2000,
          meta.defaultGoalVi,
        ),
      },
      {
        angle: 'Mở bán chính thức',
        title: clampKitText(`${name} đã bắt đầu`, 140, 'Đã mở bán'),
        body: clampKitText(
          `${name} đã chính thức mở bán! ${offer || goal}. Nhấn vào đường dẫn trang đích để đặt lịch hoặc đặt đơn nhanh với ưu đãi chiến dịch.`,
          2000,
          meta.defaultGoalVi,
        ),
      },
      {
        angle: 'Nhắc hạn cuối',
        title: clampKitText(`Sắp kết thúc: ${name}`, 140, 'Sắp kết thúc'),
        body: clampKitText(
          `Chỉ còn thời gian ngắn cho ${name}. Hoàn tất đơn hàng hoặc đặt lịch ngay hôm nay để giữ trọn ưu đãi trước khi đóng chương trình.`,
          2000,
          meta.defaultGoalVi,
        ),
      },
    ],
    email: {
      name: clampKitText(`${name} - Email mở chiến dịch`, 140, 'Email mở chiến dịch'),
      subject: clampKitText(`${name}: ưu đãi đặc biệt dành cho bạn`, 160, meta.labelVi),
      preheader: clampKitText(offer || goal, 180, meta.defaultGoalVi),
      bodyParagraph: clampKitText(
        `Xin chào,\n\nChúng tôi chính thức khởi động chiến dịch ${name}. ${offer || goal}.\n\nMời bạn xem chi tiết ưu đãi, đặt lịch hoặc đặt hàng trực tiếp trong thời gian diễn ra chương trình.`,
        2000,
        meta.defaultGoalVi,
      ),
      ctaLabel: 'Xem ưu đãi ngay',
    },
    promoSuggestion: {
      suggestedCode,
      discountSummary: clampKitText(
        offer || 'Gợi ý giảm 10% hoặc giảm trực tiếp theo giá trị đơn tối thiểu',
        160,
        'Gợi ý giảm 10% hoặc giảm trực tiếp theo giá trị đơn tối thiểu',
      ),
      note: 'Tạo và kích hoạt mã ưu đãi thủ công trong mục Mã giảm giá CRM sau khi chủ doanh nghiệp duyệt.',
    },
  };
}

/**
 * Deterministic post-campaign ROI summary for 100% AI-off parity and fallback.
 * Never mixes distinct currencies; every figure comes directly from the ROI aggregate.
 */
export function buildDeterministicCampaignRoiBrief(params: {
  campaignName: string;
  utmCampaign: string;
  roi: MarketingCampaignRoi;
  warningCount: number;
  language?: 'vi' | 'en';
}): { summary: string; takeaways: string[] } {
  const { campaignName, utmCampaign, roi, warningCount } = params;
  const isEn = params.language === 'en';
  const revText =
    roi.revenueByCurrency.length > 0
      ? roi.revenueByCurrency.map((r) => `${r.amount} ${r.currency}`).join(', ')
      : isEn
        ? '0'
        : '0';
  const spendText =
    roi.adSpendByCurrency.length > 0
      ? roi.adSpendByCurrency.map((s) => `${s.amount} ${s.currency}`).join(', ')
      : null;
  const roasText = roi.roasByCurrency
    .filter((r) => r.roas !== null)
    .map((r) => `${r.roas}x (${r.currency})`)
    .join(', ');

  if (isEn) {
    const summary = `Campaign "${campaignName}" (${utmCampaign}, ${roi.fromDay} to ${roi.toDay}) recorded ${roi.leads} leads, ${roi.bookings} bookings, and ${roi.confirmedOrders} confirmed orders totaling ${revText}.`;
    const takeaways: string[] = [];
    if (spendText) {
      takeaways.push(
        roasText
          ? `Recorded ad spend: ${spendText}; ROAS by currency: ${roasText}.`
          : `Recorded ad spend: ${spendText}.`,
      );
    } else {
      takeaways.push(`Offline QR scans: ${roi.qrScans}; promo redemptions: ${roi.promoRedemptions}.`);
    }
    if (roi.emailRecipients > 0) {
      takeaways.push(`Email campaigns reached ${roi.emailRecipients} recipients with ${roi.emailOpens} opens.`);
    }
    if (warningCount > 0) {
      takeaways.push(`There are ${warningCount} checklist items to review before or during launch.`);
    }
    return { summary, takeaways: takeaways.slice(0, 4) };
  }

  const summary = `Chiến dịch "${campaignName}" (${utmCampaign}, từ ${roi.fromDay} đến ${roi.toDay}) ghi nhận ${roi.leads} khách quan tâm, ${roi.bookings} lịch hẹn và ${roi.confirmedOrders} đơn hàng xác nhận với tổng doanh thu ${revText}.`;
  const takeaways: string[] = [];
  if (spendText) {
    takeaways.push(
      roasText
        ? `Chi phí quảng cáo ghi nhận: ${spendText}; ROAS theo từng loại tiền: ${roasText}.`
        : `Chi phí quảng cáo ghi nhận: ${spendText}.`,
    );
  } else {
    takeaways.push(`Lượt quét QR ngoại tuyến: ${roi.qrScans}; lượt dùng mã ưu đãi: ${roi.promoRedemptions}.`);
  }
  if (roi.emailRecipients > 0) {
    takeaways.push(`Email chiến dịch đã gửi tới ${roi.emailRecipients} người nhận với ${roi.emailOpens} lượt mở.`);
  }
  if (warningCount > 0) {
    takeaways.push(`Còn ${warningCount} mục kiểm tra trước khi chạy cần rà soát để đồng bộ đa kênh.`);
  }
  return { summary, takeaways: takeaways.slice(0, 4) };
}

export const socialCampaignsContract = {
  list: oc.input(zMarketingCampaignListInput).output(zMarketingCampaignListOutput),
  get: oc.input(z.strictObject({ id: zId })).output(z.strictObject({ item: zMarketingCampaignDetail })),
  assetOptions: oc.input(z.strictObject({})).output(zMarketingCampaignAssetOptionsOutput),
  create: oc.input(zMarketingCampaignCreateInput).output(z.strictObject({ item: zMarketingCampaignSummary })),
  update: oc.input(zMarketingCampaignUpdateInput).output(z.strictObject({ item: zMarketingCampaignSummary })),
  archive: oc.input(zMarketingCampaignArchiveInput).output(z.strictObject({ item: zMarketingCampaignSummary })),
  linkItem: oc
    .input(zMarketingCampaignLinkItemInput)
    .output(z.strictObject({ item: zMarketingCampaignLinkedItem })),
  unlinkItem: oc
    .input(zMarketingCampaignUnlinkItemInput)
    .output(z.strictObject({ removed: z.boolean(), itemId: zId })),
  draftKit: oc.input(zMarketingCampaignKitDraftInput).output(zMarketingCampaignKitDraftOutput),
  saveKitDrafts: oc.input(zMarketingCampaignSaveKitInput).output(zMarketingCampaignSaveKitOutput),
  roiBrief: oc.input(zMarketingCampaignRoiBriefInput).output(zMarketingCampaignRoiBriefOutput),
};
