// SPDX-License-Identifier: AGPL-3.0-only
// Promo and voucher codes for CRM Quotes, Sales Orders, and Campaign Landing Pages (#12387, Wave F1).
// All monetary amounts are decimal strings (numeric(20,4) in SQL, decimal.js in TS); never JS floats.
import { z } from 'zod';
import { zBaseCurrency, zId } from './schemas.ts';

export const CRM_PROMO_CODE_RE = /^[A-Z0-9_-]{3,32}$/;
export const CRM_PROMO_DISCOUNT_KINDS = ['percent', 'fixed'] as const;
export type CrmPromoDiscountKind = (typeof CRM_PROMO_DISCOUNT_KINDS)[number];

export const CRM_PROMO_STATUSES = ['active', 'paused', 'archived'] as const;
export type CrmPromoStatus = (typeof CRM_PROMO_STATUSES)[number];

export const CRM_PROMO_REDEMPTION_TARGET_KINDS = ['quote', 'sales_order'] as const;
export type CrmPromoRedemptionTargetKind = (typeof CRM_PROMO_REDEMPTION_TARGET_KINDS)[number];

export const CRM_PROMO_REDEMPTION_STATUSES = ['applied', 'released'] as const;
export type CrmPromoRedemptionStatus = (typeof CRM_PROMO_REDEMPTION_STATUSES)[number];

export const CRM_PROMO_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'refused', 'failed'] as const;
export type CrmPromoAiState = (typeof CRM_PROMO_AI_STATES)[number];

export const CRM_PROMO_COPY_CHANNELS = ['social', 'zalo', 'email', 'landing_page'] as const;
export type CrmPromoCopyChannel = (typeof CRM_PROMO_COPY_CHANNELS)[number];

export const CRM_PROMO_PAGE_SIZE = 50;

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) => z.string().trim().min(min).max(max).refine(noNul, 'NUL character');

export const zPromoCodeValue = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(CRM_PROMO_CODE_RE, 'promo code must be 3 to 32 uppercase letters, digits, underscores, or hyphens'));

const zPromoDecimal = z.string().regex(/^\d{1,16}(?:\.\d{1,4})?$/, 'decimal string, at most four decimals');
const zPromoPositiveDecimal = zPromoDecimal.refine(
  (v) => /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/.test(v),
  'must be greater than 0',
);
const zPromoIsoDatetime = z.iso.datetime({ offset: true });

const isPercentAtMost100 = (value: string): boolean => {
  const [rawInt = '0', rawFrac = ''] = value.split('.');
  const intPart = rawInt.replace(/^0+/, '') || '0';
  if (intPart.length < 3) return true;
  return intPart === '100' && /^0*$/.test(rawFrac);
};

export const zPromoCodeCreate = z
  .strictObject({
    code: zPromoCodeValue,
    name: zSafeText(1, 120),
    description: zSafeText(0, 500).nullable().optional(),
    discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
    discountValue: zPromoPositiveDecimal,
    currency: zBaseCurrency.nullable().optional(),
    minOrderAmount: zPromoDecimal.nullable().optional(),
    maxDiscountAmount: zPromoPositiveDecimal.nullable().optional(),
    startsAt: zPromoIsoDatetime.nullable().optional(),
    expiresAt: zPromoIsoDatetime.nullable().optional(),
    maxTotalUses: z.number().int().min(1).max(1_000_000).nullable().optional(),
    maxUsesPerParty: z.number().int().min(1).max(10_000).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.discountKind === 'percent' && !isPercentAtMost100(v.discountValue)) {
      ctx.addIssue({ code: 'custom', message: 'percent discount must be <= 100', path: ['discountValue'] });
    }
    if (v.discountKind === 'fixed' && !v.currency) {
      ctx.addIssue({ code: 'custom', message: 'fixed discount requires currency', path: ['currency'] });
    }
    if ((v.minOrderAmount != null || v.maxDiscountAmount != null) && !v.currency) {
      ctx.addIssue({
        code: 'custom',
        message: 'currency is required when minOrderAmount or maxDiscountAmount is set',
        path: ['currency'],
      });
    }
    if (v.startsAt && v.expiresAt && new Date(v.expiresAt).getTime() <= new Date(v.startsAt).getTime()) {
      ctx.addIssue({ code: 'custom', message: 'expiresAt must be after startsAt', path: ['expiresAt'] });
    }
  });
export type PromoCodeCreateInput = z.infer<typeof zPromoCodeCreate>;

export const zPromoCodeUpdate = z
  .strictObject({
    promoCodeId: zId,
    version: z.number().int().min(1),
    name: zSafeText(1, 120).optional(),
    description: zSafeText(0, 500).nullable().optional(),
    discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS).optional(),
    discountValue: zPromoPositiveDecimal.optional(),
    currency: zBaseCurrency.nullable().optional(),
    minOrderAmount: zPromoDecimal.nullable().optional(),
    maxDiscountAmount: zPromoPositiveDecimal.nullable().optional(),
    startsAt: zPromoIsoDatetime.nullable().optional(),
    expiresAt: zPromoIsoDatetime.nullable().optional(),
    maxTotalUses: z.number().int().min(1).max(1_000_000).nullable().optional(),
    maxUsesPerParty: z.number().int().min(1).max(10_000).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.startsAt && v.expiresAt && new Date(v.expiresAt).getTime() <= new Date(v.startsAt).getTime()) {
      ctx.addIssue({ code: 'custom', message: 'expiresAt must be after startsAt', path: ['expiresAt'] });
    }
  });
export type PromoCodeUpdateInput = z.infer<typeof zPromoCodeUpdate>;

export const zPromoCodeSetStatus = z.strictObject({
  promoCodeId: zId,
  version: z.number().int().min(1),
  status: z.enum(CRM_PROMO_STATUSES),
});
export type PromoCodeSetStatusInput = z.infer<typeof zPromoCodeSetStatus>;

export const zPromoCodeRef = z.strictObject({
  promoCodeId: zId,
});

export const zPromoCodeListQuery = z.strictObject({
  status: z.enum(CRM_PROMO_STATUSES).optional(),
  search: zSafeText(0, 64).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.strictObject({ createdAt: z.iso.datetime(), id: zId }).optional(),
});
export type PromoCodeListQuery = z.infer<typeof zPromoCodeListQuery>;

export const zPromoCodeSummary = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  discountValue: z.string(),
  currency: z.string().nullable(),
  minOrderAmount: z.string().nullable(),
  maxDiscountAmount: z.string().nullable(),
  startsAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  maxTotalUses: z.number().int().nullable(),
  maxUsesPerParty: z.number().int().nullable(),
  redemptionCount: z.number().int(),
  status: z.enum(CRM_PROMO_STATUSES),
  version: z.number().int(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PromoCodeSummary = z.infer<typeof zPromoCodeSummary>;

export const zPromoRedemptionItem = z.strictObject({
  id: zId,
  promoCodeId: zId,
  targetKind: z.enum(CRM_PROMO_REDEMPTION_TARGET_KINDS),
  quoteId: zId.nullable(),
  salesOrderId: zId.nullable(),
  partyId: zId,
  partyName: z.string().nullable(),
  currency: z.string(),
  orderSubtotal: z.string(),
  discountAmount: z.string(),
  status: z.enum(CRM_PROMO_REDEMPTION_STATUSES),
  appliedAt: z.string(),
  releasedAt: z.string().nullable(),
  releaseReason: z.string().nullable(),
});
export type PromoRedemptionItem = z.infer<typeof zPromoRedemptionItem>;

export const zPromoCodeDetail = zPromoCodeSummary.extend({
  recentRedemptions: z.array(zPromoRedemptionItem),
});
export type PromoCodeDetail = z.infer<typeof zPromoCodeDetail>;

export const zPromoCodePage = z.strictObject({
  items: z.array(zPromoCodeSummary),
  next: z.strictObject({ createdAt: z.string(), id: z.string() }).nullable(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type PromoCodePage = z.infer<typeof zPromoCodePage>;

export const zPromoCodePreviewInput = z.strictObject({
  code: zPromoCodeValue,
  subtotal: zPromoDecimal,
  vatAmount: zPromoDecimal.optional(),
  currency: zBaseCurrency,
  partyId: zId.optional(),
});
export type PromoCodePreviewInput = z.infer<typeof zPromoCodePreviewInput>;

export const zPromoCodePreviewResult = z.strictObject({
  valid: z.boolean(),
  reason: z.string().nullable(),
  promoCodeId: zId.nullable(),
  code: z.string().nullable(),
  name: z.string().nullable(),
  discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS).nullable(),
  discountValue: z.string().nullable(),
  discountAmount: z.string(),
  netSubtotal: z.string(),
});
export type PromoCodePreviewResult = z.infer<typeof zPromoCodePreviewResult>;

export const zQuoteApplyPromo = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  code: zPromoCodeValue,
});
export type QuoteApplyPromoInput = z.infer<typeof zQuoteApplyPromo>;

export const zQuoteRemovePromo = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
});
export type QuoteRemovePromoInput = z.infer<typeof zQuoteRemovePromo>;

export const zChatOrderSuggestedPromo = z.strictObject({
  promoCodeId: zId,
  code: z.string(),
  name: z.string(),
  discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  discountValue: z.string(),
  currency: z.string().nullable(),
  valid: z.boolean(),
  reason: z.string().nullable(),
});
export type ChatOrderSuggestedPromo = z.infer<typeof zChatOrderSuggestedPromo>;

export const zPromoCopyDraftInput = z.strictObject({
  promoCodeId: zId.optional(),
  goal: zSafeText(3, 400),
  audience: zSafeText(0, 300).optional(),
  channel: z.enum(CRM_PROMO_COPY_CHANNELS).default('social'),
  marginNote: zSafeText(0, 200).optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type PromoCopyDraftInput = z.infer<typeof zPromoCopyDraftInput>;

export const zPromoCopyDraftContent = z.strictObject({
  suggestedCode: z.string().regex(CRM_PROMO_CODE_RE),
  headline: zSafeText(1, 160),
  shortPost: zSafeText(1, 1000),
  chatMessage: zSafeText(1, 600),
  ctaLabel: zSafeText(1, 60),
  marginGuardNote: zSafeText(1, 300),
  tainted: z.literal(true),
});
export type PromoCopyDraftContent = z.infer<typeof zPromoCopyDraftContent>;

export const zPromoCopyDraftOutput = z.strictObject({
  state: z.enum(CRM_PROMO_AI_STATES),
  draft: zPromoCopyDraftContent.nullable(),
});
export type PromoCopyDraftOutput = z.infer<typeof zPromoCopyDraftOutput>;
