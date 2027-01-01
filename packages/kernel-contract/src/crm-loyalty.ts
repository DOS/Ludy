// SPDX-License-Identifier: AGPL-3.0-only
// Customer Loyalty Tiers and Repeat-Buyer LTV Recognition contracts (#12391, Wave F5):
// Zero-setup defaults for Vietnam (VND) and Global orgs, owner/admin customizable thresholds,
// deterministic per-canonical-party LTV & order-count rollups, manual VIP override, and
// Dy/Uy loyalty suggestion contracts with 100% AI-off deterministic parity.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const LOYALTY_WINDOW_MODES = ['rolling_12m', 'lifetime'] as const;
export type LoyaltyWindowMode = (typeof LOYALTY_WINDOW_MODES)[number];
export const zLoyaltyWindowMode = z.enum(LOYALTY_WINDOW_MODES);

export const LOYALTY_ACCENT_COLORS = ['slate', 'sky', 'amber', 'violet', 'emerald', 'rose'] as const;
export type LoyaltyAccentColor = (typeof LOYALTY_ACCENT_COLORS)[number];
export const zLoyaltyAccentColor = z.enum(LOYALTY_ACCENT_COLORS);

export const LOYALTY_TIER_CODE_PATTERN = /^[a-z0-9_]{1,32}$/;
export const zLoyaltyTierCode = z.string().trim().regex(LOYALTY_TIER_CODE_PATTERN, 'invalid loyalty tier code');

export const LOYALTY_AMOUNT_PATTERN = /^\d{1,24}(?:\.\d{1,4})?$/;
export const zLoyaltyAmount = z.string().trim().regex(LOYALTY_AMOUNT_PATTERN, 'non-negative decimal string');

export const LOYALTY_TIER_MIN_SPEND_PATTERN = /^\d{1,16}(?:\.\d{1,4})?$/;
export const zLoyaltyTierMinSpend = z.string().trim().regex(LOYALTY_TIER_MIN_SPEND_PATTERN, 'non-negative decimal string up to 16 integer digits');

export const LOYALTY_CURRENCY_PATTERN = /^[A-Z]{3}$/;
const zLoyaltyCurrency = z.string().regex(LOYALTY_CURRENCY_PATTERN, 'ISO 4217 currency code');

export const LOYALTY_TIERS_MIN = 2;
export const LOYALTY_TIERS_MAX = 10;
export const LOYALTY_TIER_NAME_MAX = 80;
export const LOYALTY_OVERRIDE_REASON_MAX = 300;
export const LOYALTY_NEAR_TIER_RATIO = '0.85';
export const LOYALTY_REPEAT_BUYER_MIN_ORDERS = 2;
export const LOYALTY_SEGMENT_MAX_PARTIES = 10_000;

export const LOYALTY_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type LoyaltyAiState = (typeof LOYALTY_AI_STATES)[number];

export const LOYALTY_MESSAGE_KINDS = ['tier_upgrade', 'near_tier', 'vip_thanks'] as const;
export type LoyaltyMessageKind = (typeof LOYALTY_MESSAGE_KINDS)[number];
export const zLoyaltyMessageKind = z.enum(LOYALTY_MESSAGE_KINDS);

export interface DefaultLoyaltyTierSeed {
  readonly code: string;
  readonly name: string;
  readonly minSpend: string;
  readonly accentColor: LoyaltyAccentColor;
  readonly position: number;
}

export const DEFAULT_VN_LOYALTY_TIERS: readonly DefaultLoyaltyTierSeed[] = Object.freeze([
  { code: 'member', name: 'Thành viên', minSpend: '0', accentColor: 'slate', position: 0 },
  { code: 'silver', name: 'Bạc', minSpend: '5000000', accentColor: 'sky', position: 1 },
  { code: 'gold', name: 'Vàng', minSpend: '20000000', accentColor: 'amber', position: 2 },
  { code: 'vip', name: 'VIP', minSpend: '50000000', accentColor: 'violet', position: 3 },
]);

export const DEFAULT_GLOBAL_LOYALTY_TIERS: readonly DefaultLoyaltyTierSeed[] = Object.freeze([
  { code: 'member', name: 'Member', minSpend: '0', accentColor: 'slate', position: 0 },
  { code: 'silver', name: 'Silver', minSpend: '200', accentColor: 'sky', position: 1 },
  { code: 'gold', name: 'Gold', minSpend: '800', accentColor: 'amber', position: 2 },
  { code: 'vip', name: 'VIP', minSpend: '2000', accentColor: 'violet', position: 3 },
]);

export function defaultLoyaltyTiersForCurrency(currency: string): readonly DefaultLoyaltyTierSeed[] {
  return currency.toUpperCase() === 'VND' ? DEFAULT_VN_LOYALTY_TIERS : DEFAULT_GLOBAL_LOYALTY_TIERS;
}

export const zLoyaltyTierView = z.strictObject({
  id: zId.nullable(),
  code: zLoyaltyTierCode,
  name: z.string().min(1).max(LOYALTY_TIER_NAME_MAX),
  minSpend: zLoyaltyTierMinSpend,
  currency: zLoyaltyCurrency,
  windowMode: zLoyaltyWindowMode,
  accentColor: zLoyaltyAccentColor,
  position: z.number().int().min(0),
  priceListId: zId.nullable().optional(),
  priceListName: z.string().nullable().optional(),
});
export type LoyaltyTierView = z.infer<typeof zLoyaltyTierView>;

export const zLoyaltyTierListResult = z.strictObject({
  currency: zLoyaltyCurrency,
  windowMode: zLoyaltyWindowMode,
  isDefault: z.boolean(),
  tiers: z.array(zLoyaltyTierView).min(1).max(LOYALTY_TIERS_MAX),
});
export type LoyaltyTierListResult = z.infer<typeof zLoyaltyTierListResult>;

export const zLoyaltyTierSaveItem = z.strictObject({
  code: zLoyaltyTierCode,
  name: z.string().trim().min(1).max(LOYALTY_TIER_NAME_MAX),
  minSpend: zLoyaltyTierMinSpend,
  accentColor: zLoyaltyAccentColor,
  priceListId: zId.nullable().optional(),
});
export type LoyaltyTierSaveItem = z.infer<typeof zLoyaltyTierSaveItem>;

function isZeroDecimalString(value: string): boolean {
  return /^0+(?:\.0+)?$/.test(value);
}

export const zLoyaltyTierSaveInput = z
  .strictObject({
    windowMode: zLoyaltyWindowMode,
    tiers: z.array(zLoyaltyTierSaveItem).min(LOYALTY_TIERS_MIN).max(LOYALTY_TIERS_MAX),
  })
  .superRefine((input, ctx) => {
    const seen = new Set<string>();
    let hasZeroBase = false;
    input.tiers.forEach((tier, idx) => {
      if (seen.has(tier.code)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tiers', idx, 'code'],
          message: 'duplicate tier code',
        });
      }
      seen.add(tier.code);
      if (isZeroDecimalString(tier.minSpend)) {
        hasZeroBase = true;
      }
    });
    if (!hasZeroBase) {
      ctx.addIssue({
        code: 'custom',
        path: ['tiers', 0, 'minSpend'],
        message: 'at least one base tier must start at 0',
      });
    }
  });
export type LoyaltyTierSaveInput = z.infer<typeof zLoyaltyTierSaveInput>;

// Compact loyalty summary embedded directly on Contacts list rows and Inbox sidebar (zero N+1).
export const zPartyLoyaltyCompact = z.strictObject({
  tierCode: zLoyaltyTierCode,
  tierName: z.string().min(1).max(LOYALTY_TIER_NAME_MAX),
  accentColor: zLoyaltyAccentColor,
  ltvTotal: zLoyaltyAmount,
  windowSpend: zLoyaltyAmount,
  orderCount: z.number().int().min(0),
  windowOrderCount: z.number().int().min(0),
  currency: zLoyaltyCurrency,
  isManualOverride: z.boolean(),
  isRepeatBuyer: z.boolean(),
  nextTierCode: zLoyaltyTierCode.nullable(),
  nextTierName: z.string().min(1).max(LOYALTY_TIER_NAME_MAX).nullable(),
  amountToNextTier: zLoyaltyAmount.nullable(),
  progressPct: z.number().int().min(0).max(100),
});
export type PartyLoyaltyCompact = z.infer<typeof zPartyLoyaltyCompact>;

export const zPartyLoyaltySummary = zPartyLoyaltyCompact.extend({
  partyId: zId,
  computedTierCode: zLoyaltyTierCode,
  computedTierName: z.string().min(1).max(LOYALTY_TIER_NAME_MAX),
  manualTierCode: zLoyaltyTierCode.nullable(),
  manualOverrideReason: z.string().max(LOYALTY_OVERRIDE_REASON_MAX).nullable(),
  lastOrderAt: z.string().nullable(),
  previousTierCode: zLoyaltyTierCode.nullable(),
  tierUpgradedAt: z.string().nullable(),
  windowMode: zLoyaltyWindowMode,
  computedAt: z.string().nullable(),
});
export type PartyLoyaltySummary = z.infer<typeof zPartyLoyaltySummary>;

export const zPartyLoyaltyGetInput = z.strictObject({
  partyId: zId,
});
export type PartyLoyaltyGetInput = z.infer<typeof zPartyLoyaltyGetInput>;

export const zPartyLoyaltyOverrideInput = z.strictObject({
  partyId: zId,
  tierCode: zLoyaltyTierCode.nullable(),
  reason: z.string().trim().max(LOYALTY_OVERRIDE_REASON_MAX).nullable().optional(),
});
export type PartyLoyaltyOverrideInput = z.infer<typeof zPartyLoyaltyOverrideInput>;

export const zLoyaltyRecomputeInput = z.strictObject({
  partyId: zId.optional(),
  adoptDuplicatePartyId: zId.optional(),
});
export type LoyaltyRecomputeInput = z.infer<typeof zLoyaltyRecomputeInput>;

export const zLoyaltyRecomputeResult = z.strictObject({
  recomputedCount: z.number().int().min(0),
});
export type LoyaltyRecomputeResult = z.infer<typeof zLoyaltyRecomputeResult>;

export const zLoyaltyMessageSuggestInput = z.strictObject({
  partyId: zId,
  conversationId: zId.optional(),
  kind: zLoyaltyMessageKind.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LoyaltyMessageSuggestInput = z.infer<typeof zLoyaltyMessageSuggestInput>;

export const zLoyaltyMessageSuggestOutput = z.strictObject({
  ai: z.enum(LOYALTY_AI_STATES),
  tainted: z.boolean(),
  kind: zLoyaltyMessageKind,
  message: z.string(),
  tierCode: zLoyaltyTierCode,
  tierName: z.string(),
  nextTierName: z.string().nullable(),
  amountToNextTier: zLoyaltyAmount.nullable(),
  currency: zLoyaltyCurrency,
});
export type LoyaltyMessageSuggestOutput = z.infer<typeof zLoyaltyMessageSuggestOutput>;

export const zLoyaltyCampaignSuggestInput = z.strictObject({
  loyaltyTiers: z.array(zLoyaltyTierCode).min(1).max(LOYALTY_TIERS_MAX).optional(),
  minLtv: zLoyaltyAmount.optional(),
  repeatBuyer: z.boolean().optional(),
  matchMode: z.enum(['all', 'any']).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LoyaltyCampaignSuggestInput = z.infer<typeof zLoyaltyCampaignSuggestInput>;

export const zLoyaltyCampaignSuggestOutput = z.strictObject({
  ai: z.enum(LOYALTY_AI_STATES),
  tainted: z.boolean(),
  subject: z.string(),
  preheader: z.string(),
  body: z.string(),
  matchedCount: z.number().int().min(0),
  tierLabels: z.array(z.string()),
  currency: zLoyaltyCurrency,
});
export type LoyaltyCampaignSuggestOutput = z.infer<typeof zLoyaltyCampaignSuggestOutput>;

// Internal CRM -> Email segment query contract (zero cross-module schema reads).
export const zCrmSegmentLoyaltyPartiesInput = z
  .strictObject({
    loyaltyTiers: z.array(zLoyaltyTierCode).min(1).max(LOYALTY_TIERS_MAX).optional(),
    minLtv: zLoyaltyAmount.optional(),
    repeatBuyer: z.boolean().optional(),
    afterPartyId: zId.optional(),
  })
  .refine(
    (v) => v.loyaltyTiers !== undefined || v.minLtv !== undefined || v.repeatBuyer !== undefined,
    { message: 'at least one loyalty filter is required' },
  );
export type CrmSegmentLoyaltyPartiesInput = z.infer<typeof zCrmSegmentLoyaltyPartiesInput>;

export const zCrmSegmentLoyaltyPartiesResult = z.strictObject({
  partyIds: z.array(zId),
  nextAfterPartyId: zId.nullable().optional(),
});
export type CrmSegmentLoyaltyPartiesResult = z.infer<typeof zCrmSegmentLoyaltyPartiesResult>;

// Zero-PII read-only MCP tool output for Dy (`crm.mcp.loyalty_status`, tool `ludy_crm_loyalty_status`).
export const zMcpLoyaltyStatusInput = z.strictObject({
  partyId: zId,
});
export type McpLoyaltyStatusInput = z.infer<typeof zMcpLoyaltyStatusInput>;

export const zMcpLoyaltyStatusOutput = z.strictObject({
  partyId: zId,
  effectiveTierCode: zLoyaltyTierCode,
  computedTierCode: zLoyaltyTierCode,
  isManualOverride: z.boolean(),
  isRepeatBuyer: z.boolean(),
  ltvTotal: zLoyaltyAmount,
  windowSpend: zLoyaltyAmount,
  orderCount: z.number().int().min(0),
  windowOrderCount: z.number().int().min(0),
  currency: zLoyaltyCurrency,
  windowMode: zLoyaltyWindowMode,
  nextTierCode: zLoyaltyTierCode.nullable(),
  amountToNextTier: zLoyaltyAmount.nullable(),
  progressPct: z.number().int().min(0).max(100),
  tierUpgradedAt: z.string().nullable(),
  lastOrderAt: z.string().nullable(),
  tainted: z.literal(true),
});
export type McpLoyaltyStatusOutput = z.infer<typeof zMcpLoyaltyStatusOutput>;
