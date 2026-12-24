// SPDX-License-Identifier: AGPL-3.0-only
// Customer Referral Codes, Shareable Links, and Automated Reward Vouchers (#12507, Wave G3):
// shared defaults (VN & Global), code sanitizers, program settings, conversion ledger,
// Referral ROI, zero-PII MCP read (`crm.mcp.referral_status`), and Dy/Uy draft schemas.
import { z } from 'zod';
import { CRM_PROMO_DISCOUNT_KINDS } from './crm-promo-codes.ts';
import { zId } from './schemas.ts';

export const REFERRAL_CODE_PATTERN = /^[A-Z0-9_-]{4,32}$/;
export const REFERRAL_SHARE_TARGET_KINDS = ['auto', 'landing_page', 'bio_page'] as const;
export type ReferralShareTargetKind = (typeof REFERRAL_SHARE_TARGET_KINDS)[number];

export const REFERRAL_CODE_STATUSES = ['active', 'paused', 'revoked'] as const;
export type ReferralCodeStatus = (typeof REFERRAL_CODE_STATUSES)[number];

export const REFERRAL_CONVERSION_SOURCE_KINDS = [
  'sales_order',
  'deal',
  'landing_page',
  'bio_page',
  'quote',
  'manual',
] as const;
export type ReferralConversionSourceKind = (typeof REFERRAL_CONVERSION_SOURCE_KINDS)[number];

export const REFERRAL_CONVERSION_STATUSES = [
  'pending',
  'rewarded',
  'capped',
  'rejected',
  'revoked',
] as const;
export type ReferralConversionStatus = (typeof REFERRAL_CONVERSION_STATUSES)[number];

export const REFERRAL_REJECTION_REASONS = [
  'program_disabled',
  'code_inactive',
  'self_referral',
  'contact_collision',
  'already_referred',
  'below_minimum',
  'currency_mismatch',
  'monthly_cap_reached',
  'party_erased',
  'order_cancelled',
] as const;
export type ReferralRejectionReason = (typeof REFERRAL_REJECTION_REASONS)[number];

export const REFERRAL_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type ReferralAiState = (typeof REFERRAL_AI_STATES)[number];

export const REFERRAL_VOUCHER_STATUSES = ['available', 'redeemed', 'expired', 'revoked'] as const;
export type ReferralVoucherStatus = (typeof REFERRAL_VOUCHER_STATUSES)[number];

export const REFERRAL_MONTHLY_CAP_MIN = 1;
export const REFERRAL_MONTHLY_CAP_MAX = 500;
export const REFERRAL_VOUCHER_VALIDITY_MIN_DAYS = 7;
export const REFERRAL_VOUCHER_VALIDITY_MAX_DAYS = 365;
export const REFERRAL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;

const zDecimal = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,4})?$/);
const zCurrency = z.string().regex(/^[A-Z]{3}$/);

export interface ReferralProgramDefaults {
  readonly currency: string;
  readonly refereeDiscountKind: (typeof CRM_PROMO_DISCOUNT_KINDS)[number];
  readonly refereeDiscountValue: string;
  readonly refereeMaxDiscountAmount: string | null;
  readonly referrerRewardKind: (typeof CRM_PROMO_DISCOUNT_KINDS)[number];
  readonly referrerRewardValue: string;
  readonly referrerMaxDiscountAmount: string | null;
  readonly minOrderAmount: string;
  readonly monthlyRewardCapPerReferrer: number;
  readonly voucherValidityDays: number;
  readonly shareTargetKind: ReferralShareTargetKind;
  readonly shareTargetSlug: string | null;
}

export function defaultReferralProgramForPack(
  pack: string | null | undefined,
  baseCurrency?: string | null,
): ReferralProgramDefaults {
  const normalizedCurrency =
    typeof baseCurrency === 'string' && /^[A-Z]{3}$/.test(baseCurrency.trim().toUpperCase())
      ? baseCurrency.trim().toUpperCase()
      : pack === 'global'
        ? 'USD'
        : 'VND';
  if (pack === 'global' || normalizedCurrency !== 'VND') {
    return {
      currency: normalizedCurrency,
      refereeDiscountKind: 'percent',
      refereeDiscountValue: '10',
      refereeMaxDiscountAmount: null,
      referrerRewardKind: 'fixed',
      referrerRewardValue: '10',
      referrerMaxDiscountAmount: null,
      minOrderAmount: '50',
      monthlyRewardCapPerReferrer: 5,
      voucherValidityDays: 60,
      shareTargetKind: 'auto',
      shareTargetSlug: null,
    };
  }
  return {
    currency: 'VND',
    refereeDiscountKind: 'percent',
    refereeDiscountValue: '10',
    refereeMaxDiscountAmount: null,
    referrerRewardKind: 'fixed',
    referrerRewardValue: '50000',
    referrerMaxDiscountAmount: null,
    minOrderAmount: '200000',
    monthlyRewardCapPerReferrer: 5,
    voucherValidityDays: 60,
    shareTargetKind: 'auto',
    shareTargetSlug: null,
  };
}

/**
 * Normalizes and validates a customer referral code token (`?ref=<code>` or form input).
 * Returns uppercase code matching `^[A-Z0-9_-]{4,32}$` or `null` when malformed (non-enumerating).
 */
export function sanitizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  if (!REFERRAL_CODE_PATTERN.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extracts and validates the optional `?ref=<code>` query parameter from a URL.
 */
export function extractReferralCodeFromUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    const isAbsolute = url.startsWith('http://') || url.startsWith('https://');
    const parsed = isAbsolute ? new URL(url) : new URL(url, 'https://ludy.invalid');
    return sanitizeReferralCode(parsed.searchParams.get('ref'));
  } catch {
    return null;
  }
}

export const zReferralProgramView = z.strictObject({
  id: z.string().nullable(),
  enabled: z.boolean(),
  isDefault: z.boolean(),
  currency: zCurrency,
  refereeDiscountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  refereeDiscountValue: z.string(),
  refereeMaxDiscountAmount: z.string().nullable(),
  referrerRewardKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  referrerRewardValue: z.string(),
  referrerMaxDiscountAmount: z.string().nullable(),
  minOrderAmount: z.string(),
  monthlyRewardCapPerReferrer: z.number().int(),
  voucherValidityDays: z.number().int(),
  shareTargetKind: z.enum(REFERRAL_SHARE_TARGET_KINDS),
  shareTargetSlug: z.string().nullable(),
  resolvedShareBasePath: z.string().nullable(),
  version: z.number().int(),
  updatedAt: z.string().nullable(),
});
export type ReferralProgramView = z.infer<typeof zReferralProgramView>;

export const zReferralProgramSaveInput = z
  .strictObject({
    enabled: z.boolean(),
    currency: zCurrency.optional(),
    refereeDiscountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS).optional(),
    refereeDiscountValue: zDecimal.optional(),
    refereeMaxDiscountAmount: zDecimal.nullable().optional(),
    referrerRewardKind: z.enum(CRM_PROMO_DISCOUNT_KINDS).optional(),
    referrerRewardValue: zDecimal.optional(),
    referrerMaxDiscountAmount: zDecimal.nullable().optional(),
    minOrderAmount: zDecimal.optional(),
    monthlyRewardCapPerReferrer: z
      .number()
      .int()
      .min(REFERRAL_MONTHLY_CAP_MIN)
      .max(REFERRAL_MONTHLY_CAP_MAX)
      .optional(),
    voucherValidityDays: z
      .number()
      .int()
      .min(REFERRAL_VOUCHER_VALIDITY_MIN_DAYS)
      .max(REFERRAL_VOUCHER_VALIDITY_MAX_DAYS)
      .optional(),
    shareTargetKind: z.enum(REFERRAL_SHARE_TARGET_KINDS).optional(),
    shareTargetSlug: z.string().regex(REFERRAL_SLUG_PATTERN).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const compareDecimal = (a: string, b: string): number => {
      const [ai = '0', af = ''] = a.split('.');
      const [bi = '0', bf = ''] = b.split('.');
      const aInt = BigInt(ai);
      const bInt = BigInt(bi);
      if (aInt !== bInt) return aInt < bInt ? -1 : 1;
      const len = Math.max(af.length, bf.length);
      const aFrac = af.padEnd(len, '0');
      const bFrac = bf.padEnd(len, '0');
      return aFrac < bFrac ? -1 : aFrac > bFrac ? 1 : 0;
    };
    if (v.refereeDiscountKind === 'percent' && v.refereeDiscountValue !== undefined && compareDecimal(v.refereeDiscountValue, '100') > 0) {
      ctx.addIssue({ code: 'custom', path: ['refereeDiscountValue'], message: 'Percent discount cannot exceed 100' });
    }
    if (v.referrerRewardKind === 'percent' && v.referrerRewardValue !== undefined && compareDecimal(v.referrerRewardValue, '100') > 0) {
      ctx.addIssue({ code: 'custom', path: ['referrerRewardValue'], message: 'Percent reward cannot exceed 100' });
    }
    if (v.referrerRewardValue !== undefined && compareDecimal(v.referrerRewardValue, '0') <= 0) {
      ctx.addIssue({ code: 'custom', path: ['referrerRewardValue'], message: 'Referrer reward value must be greater than zero' });
    }
    if (v.shareTargetKind && v.shareTargetKind !== 'auto' && !v.shareTargetSlug) {
      ctx.addIssue({ code: 'custom', path: ['shareTargetSlug'], message: 'Share target slug is required when target kind is not auto' });
    }
  });
export type ReferralProgramSaveInput = z.infer<typeof zReferralProgramSaveInput>;

export const zReferralCodeEnsureInput = z.strictObject({
  partyId: zId,
  customCode: z.string().min(4).max(32).optional(),
});
export type ReferralCodeEnsureInput = z.infer<typeof zReferralCodeEnsureInput>;

export const zReferralCodeSetStatusInput = z.strictObject({
  codeId: zId,
  status: z.enum(REFERRAL_CODE_STATUSES),
});
export type ReferralCodeSetStatusInput = z.infer<typeof zReferralCodeSetStatusInput>;

export const zReferralAttributePartyInput = z.strictObject({
  refereePartyId: zId,
  referralCode: z.string().min(4).max(32),
  sourceKind: z.enum(REFERRAL_CONVERSION_SOURCE_KINDS).default('manual'),
  sourceRefId: z.string().max(120).nullable().optional(),
  dealId: zId.nullable().optional(),
  salesOrderId: zId.nullable().optional(),
});
export type ReferralAttributePartyInput = z.infer<typeof zReferralAttributePartyInput>;

export const zReferralAttributePartyResult = z.strictObject({
  attributed: z.boolean(),
  conversionId: z.string().nullable(),
  referrerPartyId: z.string().nullable(),
  refereePartyId: z.string(),
  status: z.enum(REFERRAL_CONVERSION_STATUSES).nullable(),
  rejectionReason: z.enum(REFERRAL_REJECTION_REASONS).nullable(),
});
export type ReferralAttributePartyResult = z.infer<typeof zReferralAttributePartyResult>;

export const zReferralRewardVoucherView = z.strictObject({
  promoCodeId: z.string(),
  code: z.string(),
  discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  discountValue: z.string(),
  maxDiscountAmount: z.string().nullable(),
  currency: z.string().nullable(),
  expiresAt: z.string().nullable(),
  issuedAt: z.string(),
  status: z.enum(REFERRAL_VOUCHER_STATUSES),
});
export type ReferralRewardVoucherView = z.infer<typeof zReferralRewardVoucherView>;

export const zReferralPartySummaryInput = z.strictObject({
  partyId: zId,
});
export type ReferralPartySummaryInput = z.infer<typeof zReferralPartySummaryInput>;

export const zReferralPartySummary = z.strictObject({
  partyId: z.string(),
  canonicalPartyId: z.string(),
  programEnabled: z.boolean(),
  codeId: z.string().nullable(),
  code: z.string().nullable(),
  codeStatus: z.enum(REFERRAL_CODE_STATUSES).nullable(),
  sharePath: z.string().nullable(),
  totalSuccessfulReferrals: z.number().int(),
  pendingReferrals: z.number().int(),
  rewardsEarnedThisMonth: z.number().int(),
  monthlyRewardCap: z.number().int(),
  referredRevenueTotal: z.string(),
  currency: zCurrency,
  isAdvocate: z.boolean(),
  earnedVouchers: z.array(zReferralRewardVoucherView),
  referredBy: z
    .strictObject({
      conversionId: z.string(),
      referrerPartyId: z.string(),
      referrerName: z.string(),
      code: z.string(),
      status: z.enum(REFERRAL_CONVERSION_STATUSES),
      createdAt: z.string(),
    })
    .nullable(),
});
export type ReferralPartySummary = z.infer<typeof zReferralPartySummary>;

export const zReferralConversionsListInput = z.strictObject({
  status: z.enum(REFERRAL_CONVERSION_STATUSES).optional(),
  referrerPartyId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ReferralConversionsListInput = z.infer<typeof zReferralConversionsListInput>;

export const zReferralConversionItem = z.strictObject({
  id: z.string(),
  referralCodeId: z.string(),
  referralCode: z.string(),
  referrerPartyId: z.string(),
  referrerName: z.string(),
  refereePartyId: z.string(),
  refereeName: z.string(),
  sourceKind: z.enum(REFERRAL_CONVERSION_SOURCE_KINDS),
  dealId: z.string().nullable(),
  salesOrderId: z.string().nullable(),
  salesOrderNumber: z.string().nullable(),
  qualifyingAmount: z.string(),
  currency: z.string(),
  status: z.enum(REFERRAL_CONVERSION_STATUSES),
  rejectionReason: z.enum(REFERRAL_REJECTION_REASONS).nullable(),
  rewardPromoCodeId: z.string().nullable(),
  rewardPromoCode: z.string().nullable(),
  rewardIssuedAt: z.string().nullable(),
  rewardMonth: z.string().nullable(),
  createdAt: z.string(),
});
export type ReferralConversionItem = z.infer<typeof zReferralConversionItem>;

export const zReferralConversionsListResult = z.strictObject({
  items: z.array(zReferralConversionItem),
  total: z.number().int(),
});
export type ReferralConversionsListResult = z.infer<typeof zReferralConversionsListResult>;

export const zReferralRoiCurrencyRow = z.strictObject({
  currency: zCurrency,
  referredRevenue: z.string(),
  rewardCost: z.string(),
  roiMultiple: z.string().nullable(),
  rewardedConversions: z.number().int(),
});
export type ReferralRoiCurrencyRow = z.infer<typeof zReferralRoiCurrencyRow>;

export const zReferralRoiSummary = z.strictObject({
  days: z.number().int(),
  activeCodes: z.number().int(),
  totalReferrals: z.number().int(),
  pendingConversions: z.number().int(),
  rewardedConversions: z.number().int(),
  cappedConversions: z.number().int(),
  revokedConversions: z.number().int(),
  vouchersIssued: z.number().int(),
  vouchersRedeemed: z.number().int(),
  byCurrency: z.array(zReferralRoiCurrencyRow),
});
export type ReferralRoiSummary = z.infer<typeof zReferralRoiSummary>;

export const zReferralRoiInput = z.strictObject({
  days: z.union([z.literal(30), z.literal(90), z.literal(365)]).default(90),
});
export type ReferralRoiInput = z.infer<typeof zReferralRoiInput>;

// Zero-PII read-only MCP tool output for Dy (`crm.mcp.referral_status`, tool `ludy_crm_referral_status`).
// Strictly returns IDs, referral code, status enums, decimal figures, and single-use voucher codes; never customer names/emails/phones.
export const zMcpReferralStatusInput = z.strictObject({
  partyId: zId,
});
export type McpReferralStatusInput = z.infer<typeof zMcpReferralStatusInput>;

export const zMcpReferralStatusOutput = z.strictObject({
  partyId: zId,
  canonicalPartyId: zId,
  programEnabled: z.boolean(),
  code: z.string().nullable(),
  codeStatus: z.enum(REFERRAL_CODE_STATUSES).nullable(),
  sharePath: z.string().nullable(),
  totalSuccessfulReferrals: z.number().int(),
  pendingReferrals: z.number().int(),
  rewardsEarnedThisMonth: z.number().int(),
  monthlyRewardCap: z.number().int(),
  currency: zCurrency,
  earnedVouchers: z.array(zReferralRewardVoucherView).max(10),
  tainted: z.literal(true),
});
export type McpReferralStatusOutput = z.infer<typeof zMcpReferralStatusOutput>;

// Dy thank-you & reward voucher delivery message draft (CRM / Inbox, 100% AI-off fallback).
export const zReferralMessageSuggestInput = z.strictObject({
  partyId: zId,
  conversionId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ReferralMessageSuggestInput = z.infer<typeof zReferralMessageSuggestInput>;

export const zReferralMessageSuggestOutput = z.strictObject({
  ai: z.enum(REFERRAL_AI_STATES),
  tainted: z.boolean(),
  partyId: z.string(),
  voucherCode: z.string().nullable(),
  referralCode: z.string().nullable(),
  sharePath: z.string().nullable(),
  message: z.string(),
});
export type ReferralMessageSuggestOutput = z.infer<typeof zReferralMessageSuggestOutput>;

// Uy VIP referral-invite campaign copy draft (targets Wave F5 Gold/VIP repeat buyers; 100% AI-off fallback).
export const zReferralCampaignSuggestInput = z.strictObject({
  loyaltyTiers: z.array(z.string().min(1).max(32)).min(1).max(8).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ReferralCampaignSuggestInput = z.infer<typeof zReferralCampaignSuggestInput>;

export const zReferralCampaignSuggestOutput = z.strictObject({
  ai: z.enum(REFERRAL_AI_STATES),
  tainted: z.boolean(),
  audienceCount: z.number().int(),
  loyaltyTiers: z.array(z.string()),
  subject: z.string(),
  bodyText: z.string(),
});
export type ReferralCampaignSuggestOutput = z.infer<typeof zReferralCampaignSuggestOutput>;
