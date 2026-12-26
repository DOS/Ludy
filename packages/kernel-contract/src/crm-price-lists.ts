// SPDX-License-Identifier: AGPL-3.0-only
// Customer-Group & Loyalty-Tier Price Lists and Multi-Line Combo Bundles contracts (#12509, Wave G5):
// - Org-scoped price lists with optional default % discount, per-item fixed unit price or % discount overrides,
//   optional min_quantity tier breaks, and optional floor_unit_price for non-blocking margin warnings.
// - Multi-line combo bundles with sum_lines, fixed_bundle_price (deterministic remainder allocation), or percent_discount.
// - Deterministic price resolution precedence: explicit contact/company price_list_id -> Wave F5 loyalty_tier.price_list_id -> default.
// - All amounts, quantities, and percentages are strict decimal strings (never JS numbers).
import { z } from 'zod';
import { zBaseCurrency, zId } from './schemas.ts';

export const CRM_PRICE_LIST_STATUSES = ['active', 'archived'] as const;
export type CrmPriceListStatus = (typeof CRM_PRICE_LIST_STATUSES)[number];
export const zCrmPriceListStatus = z.enum(CRM_PRICE_LIST_STATUSES);

export const CRM_PRICE_LIST_ITEM_TARGET_KINDS = ['stock_item', 'quote_preset', 'description'] as const;
export type CrmPriceListItemTargetKind = (typeof CRM_PRICE_LIST_ITEM_TARGET_KINDS)[number];
export const zCrmPriceListItemTargetKind = z.enum(CRM_PRICE_LIST_ITEM_TARGET_KINDS);

export const CRM_PRICE_LIST_ITEM_PRICING_MODES = ['fixed', 'percent_discount'] as const;
export type CrmPriceListItemPricingMode = (typeof CRM_PRICE_LIST_ITEM_PRICING_MODES)[number];
export const zCrmPriceListItemPricingMode = z.enum(CRM_PRICE_LIST_ITEM_PRICING_MODES);

export const CRM_ITEM_BUNDLE_PRICING_MODES = ['sum_lines', 'fixed_bundle_price', 'percent_discount'] as const;
export type CrmItemBundlePricingMode = (typeof CRM_ITEM_BUNDLE_PRICING_MODES)[number];
export const zCrmItemBundlePricingMode = z.enum(CRM_ITEM_BUNDLE_PRICING_MODES);

export const CRM_ITEM_BUNDLE_STATUSES = ['active', 'archived'] as const;
export type CrmItemBundleStatus = (typeof CRM_ITEM_BUNDLE_STATUSES)[number];
export const zCrmItemBundleStatus = z.enum(CRM_ITEM_BUNDLE_STATUSES);

export const CRM_PRICE_SOURCE_KINDS = ['contact_price_list', 'loyalty_tier_price_list', 'default'] as const;
export type CrmPriceSourceKind = (typeof CRM_PRICE_SOURCE_KINDS)[number];

export const CRM_PRICE_APPLIED_RULES = [
  'item_fixed',
  'item_percent_discount',
  'list_default_discount',
  'base_default',
  'none',
] as const;
export type CrmPriceAppliedRule = (typeof CRM_PRICE_APPLIED_RULES)[number];

export const CRM_BUNDLE_LINE_PRICE_SOURCES = [
  'bundle_fixed',
  'bundle_percent_discount',
  'price_list',
  'bundle_line',
] as const;
export type CrmBundleLinePriceSource = (typeof CRM_BUNDLE_LINE_PRICE_SOURCES)[number];

export const CRM_PRICE_LIST_CODE_RE = /^[A-Z0-9_-]{2,32}$/;
export const CRM_PRICE_LIST_NAME_MAX = 120;
export const CRM_PRICE_LIST_DESC_MAX = 500;
export const CRM_PRICE_LIST_ITEM_LABEL_MAX = 240;
export const CRM_PRICE_LIST_UNIT_MAX = 30;
export const CRM_PRICE_LIST_ITEMS_MAX = 200;
export const CRM_ITEM_BUNDLE_LINES_MAX = 50;
export const CRM_PRICE_RESOLVE_ITEMS_MAX = 100;
export const CRM_PRICE_LIST_PAGE_MAX = 100;

export const zPriceListCode = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(CRM_PRICE_LIST_CODE_RE, '2-32 uppercase letters, digits, _ or -'));

// Strict [0, 100) decimal string with up to 4 fractional digits (matching numeric(7,4), zero JS float parsing).
// Strictly < 100 ensures discounted unit prices stay > 0 everywhere (quotes, direct orders, and sum_lines bundles).
export const zPriceListDiscountPercent = z
  .string()
  .trim()
  .regex(/^0*\d{1,2}(?:\.\d{1,4})?$/, 'percent >= 0 and < 100 with up to 4 decimals');

// Positive decimal string matching numeric(24,8) > 0.
const POSITIVE_DECIMAL_RE = /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/;
export const zPriceListPositivePrice = z
  .string()
  .trim()
  .regex(/^\d{1,16}(?:\.\d{1,8})?$/, 'decimal string up to 8 decimals')
  .refine((v) => POSITIVE_DECIMAL_RE.test(v), 'price must be greater than 0');

// Non-negative decimal string matching numeric(24,8) >= 0.
export const zPriceListNonNegativePrice = z
  .string()
  .trim()
  .regex(/^\d{1,16}(?:\.\d{1,8})?$/, 'non-negative decimal string up to 8 decimals');

// Positive quantity matching numeric(20,6) > 0.
export const zPriceListMinQuantity = z
  .string()
  .trim()
  .regex(/^\d{1,14}(?:\.\d{1,6})?$/, 'quantity decimal string up to 6 decimals')
  .refine((v) => POSITIVE_DECIMAL_RE.test(v), 'quantity must be greater than 0');

// ============================================================================
// Price Lists & Price List Items
// ============================================================================

export const zPriceListSummary = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  currency: zBaseCurrency,
  defaultDiscountPercent: z.string(),
  status: zCrmPriceListStatus,
  itemCount: z.number().int().min(0),
  assignedPartyCount: z.number().int().min(0),
  linkedTierCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PriceListSummary = z.infer<typeof zPriceListSummary>;

export const zPriceListItem = z.strictObject({
  id: zId,
  priceListId: zId,
  targetKind: zCrmPriceListItemTargetKind,
  stockItemId: zId.nullable(),
  quotePresetId: zId.nullable(),
  itemKey: z.string(),
  itemLabel: z.string(),
  unit: z.string().nullable(),
  minQuantity: z.string(),
  pricingMode: zCrmPriceListItemPricingMode,
  fixedUnitPrice: z.string().nullable(),
  discountPercent: z.string().nullable(),
  floorUnitPrice: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PriceListItem = z.infer<typeof zPriceListItem>;

export const zPriceListDetail = zPriceListSummary.extend({
  items: z.array(zPriceListItem),
});
export type PriceListDetail = z.infer<typeof zPriceListDetail>;

export const zPriceListListQuery = z.strictObject({
  status: zCrmPriceListStatus.optional(),
  currency: zBaseCurrency.optional(),
  search: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(CRM_PRICE_LIST_PAGE_MAX).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type PriceListListQuery = z.infer<typeof zPriceListListQuery>;

export const zPriceListListResult = z.strictObject({
  items: z.array(zPriceListSummary),
  total: z.number().int().min(0),
});
export type PriceListListResult = z.infer<typeof zPriceListListResult>;

export const zPriceListRef = z.strictObject({
  priceListId: zId,
});
export type PriceListRef = z.infer<typeof zPriceListRef>;

export const zPriceListCreate = z.strictObject({
  code: zPriceListCode,
  name: z.string().trim().min(1).max(CRM_PRICE_LIST_NAME_MAX),
  description: z.string().trim().max(CRM_PRICE_LIST_DESC_MAX).nullable().optional(),
  currency: zBaseCurrency.optional(),
  defaultDiscountPercent: zPriceListDiscountPercent.optional(),
});
export type PriceListCreate = z.infer<typeof zPriceListCreate>;

export const zPriceListUpdate = z.strictObject({
  priceListId: zId,
  code: zPriceListCode.optional(),
  name: z.string().trim().min(1).max(CRM_PRICE_LIST_NAME_MAX),
  description: z.string().trim().max(CRM_PRICE_LIST_DESC_MAX).nullable().optional(),
  currency: zBaseCurrency.optional(),
  defaultDiscountPercent: zPriceListDiscountPercent.optional(),
});
export type PriceListUpdate = z.infer<typeof zPriceListUpdate>;

export const zPriceListSetStatus = z.strictObject({
  priceListId: zId,
  status: zCrmPriceListStatus,
});
export type PriceListSetStatus = z.infer<typeof zPriceListSetStatus>;

export const zPriceListItemUpsert = z
  .strictObject({
    priceListId: zId,
    itemId: zId.optional(),
    targetKind: zCrmPriceListItemTargetKind,
    stockItemId: zId.nullable().optional(),
    quotePresetId: zId.nullable().optional(),
    itemLabel: z.string().trim().min(1).max(CRM_PRICE_LIST_ITEM_LABEL_MAX),
    unit: z.string().trim().min(1).max(CRM_PRICE_LIST_UNIT_MAX).nullable().optional(),
    minQuantity: zPriceListMinQuantity.optional(),
    pricingMode: zCrmPriceListItemPricingMode,
    fixedUnitPrice: zPriceListPositivePrice.nullable().optional(),
    discountPercent: zPriceListDiscountPercent.nullable().optional(),
    floorUnitPrice: zPriceListNonNegativePrice.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.targetKind === 'stock_item') {
      if (!v.stockItemId) {
        ctx.addIssue({ code: 'custom', path: ['stockItemId'], message: 'stockItemId required for stock_item target' });
      }
      if (v.quotePresetId) {
        ctx.addIssue({ code: 'custom', path: ['quotePresetId'], message: 'quotePresetId must be null for stock_item target' });
      }
    } else if (v.targetKind === 'quote_preset') {
      if (!v.quotePresetId) {
        ctx.addIssue({ code: 'custom', path: ['quotePresetId'], message: 'quotePresetId required for quote_preset target' });
      }
      if (v.stockItemId) {
        ctx.addIssue({ code: 'custom', path: ['stockItemId'], message: 'stockItemId must be null for quote_preset target' });
      }
    } else {
      if (v.stockItemId) {
        ctx.addIssue({ code: 'custom', path: ['stockItemId'], message: 'stockItemId must be null for description target' });
      }
      if (v.quotePresetId) {
        ctx.addIssue({ code: 'custom', path: ['quotePresetId'], message: 'quotePresetId must be null for description target' });
      }
    }
    if (v.pricingMode === 'fixed') {
      if (!v.fixedUnitPrice) {
        ctx.addIssue({ code: 'custom', path: ['fixedUnitPrice'], message: 'fixedUnitPrice required for fixed pricing' });
      }
      if (v.discountPercent !== undefined && v.discountPercent !== null) {
        ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'discountPercent must be null for fixed pricing' });
      }
    } else {
      if (v.discountPercent === undefined || v.discountPercent === null) {
        ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'discountPercent required for percent_discount pricing' });
      }
      if (v.fixedUnitPrice !== undefined && v.fixedUnitPrice !== null) {
        ctx.addIssue({ code: 'custom', path: ['fixedUnitPrice'], message: 'fixedUnitPrice must be null for percent_discount pricing' });
      }
    }
  });
export type PriceListItemUpsert = z.infer<typeof zPriceListItemUpsert>;

export const zPriceListItemDelete = z.strictObject({
  priceListId: zId,
  itemId: zId,
});
export type PriceListItemDelete = z.infer<typeof zPriceListItemDelete>;

export const zPartyPriceListSet = z.strictObject({
  partyId: zId,
  priceListId: zId.nullable(),
});
export type PartyPriceListSet = z.infer<typeof zPartyPriceListSet>;

export const zPartyPriceListSetResult = z.strictObject({
  partyId: zId,
  priceListId: zId.nullable(),
  priceListName: z.string().nullable(),
});
export type PartyPriceListSetResult = z.infer<typeof zPartyPriceListSetResult>;

// ============================================================================
// Multi-Line Combo Bundles
// ============================================================================

export const zItemBundleLineInput = z.strictObject({
  stockItemId: zId.nullable().optional(),
  quotePresetId: zId.nullable().optional(),
  description: z.string().trim().min(1).max(500),
  unit: z.string().trim().min(1).max(CRM_PRICE_LIST_UNIT_MAX).nullable().optional(),
  quantity: zPriceListMinQuantity,
  unitPrice: zPriceListPositivePrice,
  vatRate: z.string().trim().min(1).max(19).optional(),
});
export type ItemBundleLineInput = z.infer<typeof zItemBundleLineInput>;

export const zItemBundleLine = z.strictObject({
  id: zId,
  lineNo: z.number().int().min(1).max(100),
  stockItemId: zId.nullable(),
  quotePresetId: zId.nullable(),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string(),
  unitPrice: z.string(),
  vatRate: z.string(),
});
export type ItemBundleLine = z.infer<typeof zItemBundleLine>;

export const zItemBundleSummary = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  currency: zBaseCurrency,
  pricingMode: zCrmItemBundlePricingMode,
  bundlePrice: z.string().nullable(),
  discountPercent: z.string().nullable(),
  status: zCrmItemBundleStatus,
  lineCount: z.number().int().min(0),
  computedTotal: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ItemBundleSummary = z.infer<typeof zItemBundleSummary>;

export const zItemBundleDetail = zItemBundleSummary.extend({
  lines: z.array(zItemBundleLine),
});
export type ItemBundleDetail = z.infer<typeof zItemBundleDetail>;

export const zItemBundleListQuery = z.strictObject({
  status: zCrmItemBundleStatus.optional(),
  currency: zBaseCurrency.optional(),
  search: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(CRM_PRICE_LIST_PAGE_MAX).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type ItemBundleListQuery = z.infer<typeof zItemBundleListQuery>;

export const zItemBundleListResult = z.strictObject({
  items: z.array(zItemBundleSummary),
  total: z.number().int().min(0),
});
export type ItemBundleListResult = z.infer<typeof zItemBundleListResult>;

export const zItemBundleRef = z.strictObject({
  bundleId: zId,
});
export type ItemBundleRef = z.infer<typeof zItemBundleRef>;

function validateBundlePricing(
  v: {
    pricingMode: CrmItemBundlePricingMode;
    bundlePrice?: string | null | undefined;
    discountPercent?: string | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (v.pricingMode === 'sum_lines') {
    if (v.bundlePrice !== undefined && v.bundlePrice !== null) {
      ctx.addIssue({ code: 'custom', path: ['bundlePrice'], message: 'bundlePrice must be null for sum_lines' });
    }
    if (v.discountPercent !== undefined && v.discountPercent !== null) {
      ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'discountPercent must be null for sum_lines' });
    }
  } else if (v.pricingMode === 'fixed_bundle_price') {
    if (!v.bundlePrice) {
      ctx.addIssue({ code: 'custom', path: ['bundlePrice'], message: 'bundlePrice required for fixed_bundle_price' });
    }
    if (v.discountPercent !== undefined && v.discountPercent !== null) {
      ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'discountPercent must be null for fixed_bundle_price' });
    }
  } else {
    if (v.discountPercent === undefined || v.discountPercent === null) {
      ctx.addIssue({ code: 'custom', path: ['discountPercent'], message: 'discountPercent required for percent_discount' });
    } else if (/^0+(?:\.0+)?$/.test(v.discountPercent) || /^100(?:\.0+)?$/.test(v.discountPercent)) {
      ctx.addIssue({
        code: 'custom',
        path: ['discountPercent'],
        message: 'discountPercent must be strictly between 0 and 100 for percent_discount bundles',
      });
    }
    if (v.bundlePrice !== undefined && v.bundlePrice !== null) {
      ctx.addIssue({ code: 'custom', path: ['bundlePrice'], message: 'bundlePrice must be null for percent_discount' });
    }
  }
}

export const zItemBundleCreate = z
  .strictObject({
    code: zPriceListCode,
    name: z.string().trim().min(1).max(CRM_PRICE_LIST_NAME_MAX),
    description: z.string().trim().max(CRM_PRICE_LIST_DESC_MAX).nullable().optional(),
    currency: zBaseCurrency.optional(),
    pricingMode: zCrmItemBundlePricingMode,
    bundlePrice: zPriceListPositivePrice.nullable().optional(),
    discountPercent: zPriceListDiscountPercent.nullable().optional(),
    lines: z.array(zItemBundleLineInput).min(1).max(CRM_ITEM_BUNDLE_LINES_MAX),
  })
  .superRefine(validateBundlePricing);
export type ItemBundleCreate = z.infer<typeof zItemBundleCreate>;

export const zItemBundleUpdate = z
  .strictObject({
    bundleId: zId,
    code: zPriceListCode.optional(),
    name: z.string().trim().min(1).max(CRM_PRICE_LIST_NAME_MAX),
    description: z.string().trim().max(CRM_PRICE_LIST_DESC_MAX).nullable().optional(),
    currency: zBaseCurrency.optional(),
    pricingMode: zCrmItemBundlePricingMode,
    bundlePrice: zPriceListPositivePrice.nullable().optional(),
    discountPercent: zPriceListDiscountPercent.nullable().optional(),
    lines: z.array(zItemBundleLineInput).min(1).max(CRM_ITEM_BUNDLE_LINES_MAX),
  })
  .superRefine(validateBundlePricing);
export type ItemBundleUpdate = z.infer<typeof zItemBundleUpdate>;

export const zItemBundleSetStatus = z.strictObject({
  bundleId: zId,
  status: zCrmItemBundleStatus,
});
export type ItemBundleSetStatus = z.infer<typeof zItemBundleSetStatus>;

// ============================================================================
// Deterministic Customer Price Resolution & Bundle Expansion
// ============================================================================

export const zResolvedPartyPriceListInfo = z.strictObject({
  source: z.enum(CRM_PRICE_SOURCE_KINDS),
  priceListId: zId.nullable(),
  priceListCode: z.string().nullable(),
  priceListName: z.string().nullable(),
  currency: zBaseCurrency.nullable(),
  defaultDiscountPercent: z.string().nullable(),
  loyaltyTierCode: z.string().nullable(),
  loyaltyTierName: z.string().nullable(),
});
export type ResolvedPartyPriceListInfo = z.infer<typeof zResolvedPartyPriceListInfo>;

export const zPriceResolveLineRequest = z.strictObject({
  lineKey: z.string().max(80).optional(),
  stockItemId: zId.nullable().optional(),
  quotePresetId: zId.nullable().optional(),
  description: z.string().trim().max(500).nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
  quantity: zPriceListMinQuantity,
  baseUnitPrice: zPriceListPositivePrice.nullable().optional(),
  manualUnitPrice: zPriceListNonNegativePrice.nullable().optional(),
});
export type PriceResolveLineRequest = z.infer<typeof zPriceResolveLineRequest>;

export const zPriceResolveLineResult = z.strictObject({
  lineKey: z.string().nullable(),
  resolvedUnitPrice: z.string().nullable(),
  floorUnitPrice: z.string().nullable(),
  appliedRule: z.enum(CRM_PRICE_APPLIED_RULES),
  matchedMinQuantity: z.string().nullable(),
  discountPercent: z.string().nullable(),
  belowFloor: z.boolean(),
});
export type PriceResolveLineResult = z.infer<typeof zPriceResolveLineResult>;

export const zPriceListResolveForPartyInput = z.strictObject({
  partyId: zId,
  currency: zBaseCurrency.optional(),
  lines: z.array(zPriceResolveLineRequest).max(CRM_PRICE_RESOLVE_ITEMS_MAX).optional(),
});
export type PriceListResolveForPartyInput = z.infer<typeof zPriceListResolveForPartyInput>;

export const zPriceListResolveForPartyResult = z.strictObject({
  partyId: zId,
  currency: zBaseCurrency,
  activePriceList: zResolvedPartyPriceListInfo,
  resolvedLines: z.array(zPriceResolveLineResult),
});
export type PriceListResolveForPartyResult = z.infer<typeof zPriceListResolveForPartyResult>;

export const zItemBundleExpandInput = z.strictObject({
  bundleId: zId,
  partyId: zId.nullable().optional(),
  multiplier: zPriceListMinQuantity.optional(),
  currency: zBaseCurrency.optional(),
});
export type ItemBundleExpandInput = z.infer<typeof zItemBundleExpandInput>;

export const zItemBundleExpandedLine = z.strictObject({
  lineNo: z.number().int().min(1).max(100),
  stockItemId: zId.nullable(),
  quotePresetId: zId.nullable(),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string(),
  unitPrice: z.string(),
  floorUnitPrice: z.string().nullable(),
  vatRate: z.string(),
  amount: z.string(),
  vatAmount: z.string(),
  appliedPriceSource: z.enum(CRM_BUNDLE_LINE_PRICE_SOURCES),
});
export type ItemBundleExpandedLine = z.infer<typeof zItemBundleExpandedLine>;

export const zItemBundleExpandResult = z.strictObject({
  bundleId: zId,
  bundleCode: z.string(),
  bundleName: z.string(),
  currency: zBaseCurrency,
  pricingMode: zCrmItemBundlePricingMode,
  activePriceList: zResolvedPartyPriceListInfo.nullable(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  lines: z.array(zItemBundleExpandedLine),
});
export type ItemBundleExpandResult = z.infer<typeof zItemBundleExpandResult>;

// Deterministic Combo Bundle match surfaced on Dy Quote & Chat Order proposals (100% AI-off parity).
export const zSuggestedBundle = z.strictObject({
  bundleId: zId,
  code: z.string(),
  name: z.string(),
  currency: zBaseCurrency,
  pricingMode: zCrmItemBundlePricingMode,
  lineCount: z.number().int().min(1),
  estimatedTotal: z.string(),
});
export type SuggestedBundle = z.infer<typeof zSuggestedBundle>;
